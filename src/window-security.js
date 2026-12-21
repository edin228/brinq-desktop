const { openAsTab } = require('./tabs')

// Native authority belongs to a registered page's current top document while
// the window that owns it is alive. Tab pages share the main window as owner.
const APP_ROLES = ['main', 'app']
const POPOUT_BOUNDS = { width: 1100, height: 700 }
const POPOUT_MIN_SIZE = { width: 320, height: 240 }
const RECT_KEYS = ['x', 'y', 'width', 'height']

// Parses window.open features: optional width/height (plain base-10
// integers, at least POPOUT_MIN_SIZE) and left/top (plain base-10 integers
// with an optional sign, negative for a display left of or above the primary
// one, within the 32-bit range Electron's screen API converts points to).
// Anything else is ignored, so popoutWindowBounds falls back to POPOUT_BOUNDS
// per missing dimension and centres a window without both left and top.
function parsePopoutFeatures(features) {
  if (typeof features !== 'string' || !features) return undefined
  const request = {}
  for (const rawToken of features.split(',')) {
    const token = rawToken.trim()
    const eq = token.indexOf('=')
    if (eq === -1) continue
    const key = token.slice(0, eq).trim().toLowerCase()
    const rawValue = token.slice(eq + 1).trim()
    if (key === 'width' || key === 'height') {
      if (!/^[0-9]+$/.test(rawValue)) continue
      const value = Number(rawValue)
      if (Number.isSafeInteger(value) && value >= POPOUT_MIN_SIZE[key]) request[key] = value
    } else if (key === 'left' || key === 'top') {
      if (!/^[+-]?[0-9]+$/.test(rawValue)) continue
      const value = Number(rawValue)
      if (isPosition(value)) request[key] = value
    }
  }
  return Object.keys(request).length ? request : undefined
}

const MAX_POSITION = 2 ** 31 - 1
const isPosition = (value) => Number.isSafeInteger(value) && Math.abs(value) <= MAX_POSITION

function isFiniteRect(rect) {
  return !!rect && RECT_KEYS.every((key) => Number.isFinite(rect[key]))
}

const usableArea = (rect) => isFiniteRect(rect) && Math.floor(rect.width) > 0 && Math.floor(rect.height) > 0

const containsPoint = (rect, { x, y }) =>
  isFiniteRect(rect) && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height

// The first lookup that yields a usable work area; one that throws or finds
// none (a stale opener, an empty work area) leaves the next to try.
function firstArea(lookups) {
  for (const lookup of lookups) {
    try {
      const area = lookup()
      if (usableArea(area)) return area
    } catch {}
  }
  return null
}

// Places a pop-out window on the display holding its opener window, shrinking
// width/height if that display's workArea is smaller, and centres it there.
// With left/top (both), the window opens at that point instead (the web's
// cascade, brinq-mono #4088), on the display holding it, clamped so the whole
// window (Desktop's header strip included) sits inside that workArea. A point
// no display holds uses the opener's display, else the nearest one. Electron
// would otherwise apply the raw left/top itself, so a position that finds no
// display is cleared (x/y undefined) rather than left out. Without a position
// and no display, the size only.
function popoutWindowBounds(opener, screen, request = POPOUT_BOUNDS) {
  const width = Number.isFinite(request?.width) && request.width > 0 ? Math.round(request.width) : POPOUT_BOUNDS.width
  const height = Number.isFinite(request?.height) && request.height > 0 ? Math.round(request.height) : POPOUT_BOUNDS.height
  const point = isPosition(request?.left) && isPosition(request?.top) ? { x: request.left, y: request.top } : null
  const openerArea = () => {
    if (!opener || opener.isDestroyed?.()) return null
    const bounds = opener.getBounds()
    return isFiniteRect(bounds) ? screen.getDisplayMatching(bounds)?.workArea : null
  }
  const area = firstArea(point ? [
    () => screen.getAllDisplays().find((display) => containsPoint(display?.bounds, point))?.workArea,
    openerArea,
    () => screen.getDisplayNearestPoint(point)?.workArea,
  ] : [openerArea])
  if (!area) return point ? { width, height, x: undefined, y: undefined } : { width, height }
  const areaWidth = Math.floor(area.width)
  const areaHeight = Math.floor(area.height)
  const fitWidth = Math.min(width, areaWidth)
  const fitHeight = Math.min(height, areaHeight)
  const areaX = Math.round(area.x)
  const areaY = Math.round(area.y)
  const clamp = (value, low, span) => Math.max(low, Math.min(value, low + span))
  return {
    x: point ? clamp(point.x, areaX, areaWidth - fitWidth) : areaX + Math.floor((areaWidth - fitWidth) / 2),
    y: point ? clamp(point.y, areaY, areaHeight - fitHeight) : areaY + Math.floor((areaHeight - fitHeight) / 2),
    width: fitWidth,
    height: fitHeight,
  }
}

function parseUrl(value) {
  try { return new URL(value) } catch { return null }
}

function resolveBaseUrl({ isPackaged, env = process.env }) {
  if (isPackaged || env.NODE_ENV !== 'development') return 'https://brinq.io'
  const url = parseUrl(env.BRINQ_DEV_URL || 'http://localhost:3000')
  if (!url || url.protocol !== 'http:' ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('BRINQ_DEV_URL must be an HTTP loopback origin, including the development port.')
  }
  return url.origin
}

function createWindowSecurity({ baseUrl, preloadPath, openExternal, BrowserWindow, screen }) {
  const origin = new URL(baseUrl).origin
  const entries = new Map()
  // One 'closed' listener per owner, however many tab pages it holds.
  const ownedBy = new WeakMap()
  const sessions = new WeakSet()
  // Set by the main window once it exists; null keeps plain pop-up windows.
  let tabHost = null
  // Builds app pop-out windows with Desktop's frame (popout-window.js);
  // null keeps them plain windows.
  let popoutHost = null
  const isAppUrl = (value) => {
    const url = parseUrl(value)
    return !!url && ['http:', 'https:'].includes(url.protocol) &&
      url.origin === origin && !url.username && !url.password
  }
  const isExternalUrl = (value) => {
    const url = parseUrl(value)
    return !!url && ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) &&
      !url.username && !url.password
  }
  const presentationUrl = (value) => {
    const url = parseUrl(value)
    return value === 'about:blank' || (url?.protocol === 'blob:' && url.origin === origin)
  }
  const allowedDocument = (entry, url) =>
    entry.role === 'viewer' ? url === entry.url :
      APP_ROLES.includes(entry.role) ? isAppUrl(url) : presentationUrl(url)
  const appPreferences = (privileged, target) => ({
    preload: privileged ? preloadPath : '',
    contextIsolation: true, nodeIntegration: false, sandbox: true,
    webviewTag: false,
    // Blob previews can contain active content; they only display bytes.
    javascript: !target.startsWith('blob:'),
  })

  function openerWindow(wc) {
    if (!wc) return null
    // Tab and framed pop-out pages live in WebContentsViews, which
    // BrowserWindow.fromWebContents cannot see; registered entries already
    // track their owning BrowserWindow (and reassign updates it on tab move).
    const owner = entries.get(wc)?.owner
    if (owner && !owner.isDestroyed?.() && typeof owner.getBounds === 'function') return owner
    if (wc.isDestroyed?.()) return null
    try {
      const window = BrowserWindow?.fromWebContents?.(wc)
      return window && !window.isDestroyed?.() ? window : null
    } catch {
      return null
    }
  }

  function popoutBounds(wc, request) {
    return popoutWindowBounds(openerWindow(wc), screen, request)
  }

  // A window opened with features: Electron also reads left/top and
  // innerWidth/innerHeight from them itself, leniently ('9000px'), and
  // applies what the override leaves out (guest-window-manager.ts merges
  // with a spread). Desktop's placement is the only one, so those keys are
  // always set, and cleared when Desktop has no placement.
  function featuresBounds(wc, features) {
    const bounds = popoutBounds(wc, parsePopoutFeatures(features))
    return features ? { x: undefined, y: undefined, innerWidth: undefined, innerHeight: undefined, ...bounds } : bounds
  }

  function validateSender(event, roles = APP_ROLES) {
    try {
      const wc = event.sender
      const frame = event.senderFrame
      const entry = entries.get(wc)
      return !!entry && roles.includes(entry.role) && !entry.owner.isDestroyed() &&
        !wc.isDestroyed() && !entry.navigating && !!frame && !frame.detached &&
        frame === wc.mainFrame && frame.parent === null && frame.origin === origin &&
        allowedDocument(entry, frame.url) && allowedDocument(entry, wc.getURL())
    } catch { return false }
  }

  function validateViewerSender(event, storedViewer) {
    return validateSender(event, ['viewer']) && !!storedViewer &&
      event.sender.id === storedViewer.windowId
  }

  function captureSender(event, roles = APP_ROLES) {
    const entry = entries.get(event.sender)
    const generation = entry?.generation
    return () => entries.get(event.sender) === entry &&
      entry?.generation === generation && validateSender(event, roles)
  }

  function permissionAllowed(wc, permission, requestingOrigin, details) {
    if (permission !== 'clipboard-sanitized-write' || details?.isMainFrame !== true) return false
    if (!isAppUrl(requestingOrigin) || !isAppUrl(details.requestingUrl)) return false
    return validateSender({ sender: wc, senderFrame: wc?.mainFrame }, [...APP_ROLES, 'viewer'])
  }

  function forget(wc) {
    const entry = entries.get(wc)
    if (!entry) return
    entries.delete(wc)
    ownedBy.get(entry.owner)?.delete(wc)
  }

  function pagesOf(owner) {
    if (!ownedBy.has(owner)) {
      const pages = new Set()
      ownedBy.set(owner, pages)
      // Only pages this window still owns lose their authority with it.
      owner.once('closed', () => {
        for (const page of [...pages]) if (entries.get(page)?.owner === owner) forget(page)
      })
    }
    return ownedBy.get(owner)
  }

  // `owner` is the window whose lifetime bounds this page's authority.
  function register(wc, role, url, owner) {
    const entry = { owner, role, url, generation: 0, navigating: false }
    entries.set(wc, entry)
    wc.once('destroyed', () => { if (entries.get(wc) === entry) forget(wc) })
    pagesOf(owner).add(wc)
    wc.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) { entry.generation++; entry.navigating = true }
    })
    wc.on('did-frame-navigate', (_event, _url, _code, _text, isMainFrame) => {
      if (isMainFrame) entry.navigating = false
    })
    // A navigation that never commits ends here with no did-frame-navigate:
    // a mailto: or tel: link handed to the OS, a link that turns into a
    // download, a 204 (measured on Electron 44.4.5). The same document stays,
    // so it keeps its authority; actions captured before stay invalid through
    // the generation bump. A pending navigation keeps the page loading, so
    // this never fires before it commits or ends.
    wc.on('did-stop-loading', () => { entry.navigating = false })
    // Redirects never launch external applications. Only deliberate navigation does.
    const guard = (event, target, external) => {
      if (allowedDocument(entry, target)) return
      event.preventDefault()
      if (external && role !== 'presentation' && isExternalUrl(target)) {
        Promise.resolve(openExternal(target)).catch(() => {})
      }
    }
    wc.on('will-navigate', (event, target) => guard(event, event.url || target, true))
    wc.on('will-redirect', (event, target, _inPlace, isMainFrame) => {
      if (event.isMainFrame ?? isMainFrame) guard(event, event.url || target, false)
    })
    wc.setWindowOpenHandler((details) => {
      const target = details.url
      if (!validateSender({ sender: wc, senderFrame: wc.mainFrame }, [...APP_ROLES, 'viewer'])) {
        return { action: 'deny' }
      }
      const privileged = APP_ROLES.includes(role) && isAppUrl(target)
      // While Brinq quits, a page cannot open another tab: the quit is
      // closing them. Refused here, before Electron prepares any page.
      if (privileged && openAsTab(details) && tabHost?.quitting?.()) return { action: 'deny' }
      if (privileged && tabHost?.available() && openAsTab(details)) {
        // Electron passes the page it created (script opens) or, for native
        // link clicks, the prepared options, including any sandbox flags
        // inherited from a sandboxed frame. The tab host adopts or loads it.
        return {
          action: 'allow',
          outlivesOpener: true,
          overrideBrowserWindowOptions: { webPreferences: appPreferences(true, target) },
          createWindow: (options) => tabHost.openTab({
            opener: wc, url: target, options, referrer: details.referrer,
            background: details.disposition === 'background-tab',
          }),
        }
      }
      // A form posted into a new window keeps the plain window, which sends
      // the form's data. So does a link the browser opens itself (Shift+click:
      // no window name and no features; Brinq's pop-outs name their window).
      // Electron's own window keeps that navigation's origin and gesture; a
      // page loaded here would not (Sec-Fetch-Site: none, measured on
      // Electron 44.4.5).
      const nativeOpen = !details.frameName && !details.features
      if (privileged && popoutHost && !details.postBody && !nativeOpen) {
        return {
          action: 'allow',
          // As below: an email pop-out with a draft outlives its opener.
          outlivesOpener: true,
          overrideBrowserWindowOptions: {
            ...featuresBounds(wc, details.features), autoHideMenuBar: true,
            webPreferences: appPreferences(true, target),
          },
          // Desktop's own frame and header around the page (popout-window.js).
          // Electron emits no did-create-window for a window made here, so
          // the page is registered as that event would, before it loads.
          createWindow: (options) => openPopout(options, target, details.referrer),
        }
      }
      if (privileged || presentationUrl(target)) {
        return {
          action: 'allow',
          // Electron destroys a child with its opener, skipping the child's
          // unsaved-work prompt. An app window (an email pop-out with a
          // draft) stays open when the tab that opened it closes.
          outlivesOpener: privileged,
          overrideBrowserWindowOptions: {
            ...featuresBounds(wc, details.features), autoHideMenuBar: true,
            webPreferences: appPreferences(privileged, target),
          },
        }
      }
      if (isExternalUrl(target)) Promise.resolve(openExternal(target)).catch(() => {})
      return { action: 'deny' }
    })
    wc.on('did-create-window', (child, details) => {
      register(child.webContents, APP_ROLES.includes(role) && isAppUrl(details.url) ? 'app' : 'presentation', undefined, child)
    })
    if (!sessions.has(wc.session)) {
      sessions.add(wc.session)
      wc.session.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
        permissionAllowed(contents, permission, requestingOrigin, details))
      wc.session.setPermissionRequestHandler((contents, permission, callback, details) =>
        callback(permissionAllowed(contents, permission, details?.requestingUrl, details)))
    }
  }

  // An app pop-out in Desktop's frame. Registered as did-create-window
  // registers an app page (role 'app', owned by its window) before a page
  // created here starts loading. A frame that cannot be built leaves the
  // page in a plain window, registered the same way.
  function openPopout(options, target, referrer) {
    let opened
    try {
      opened = popoutHost.open({ options, webPreferences: appPreferences(true, target) })
    } catch {
      opened = popoutHost.openPlain({ options, webPreferences: appPreferences(true, target) })
    }
    register(opened.contents, 'app', undefined, opened.window)
    if (!options.webContents) opened.contents.loadURL(target, { httpReferrer: referrer }).catch(() => {})
    return opened.contents
  }

  // Every live, validated app page: tabs and standalone app windows alike.
  function appContents() {
    return [...entries.keys()].filter((wc) => validateSender({ sender: wc, senderFrame: wc.mainFrame }))
  }

  // A tab page moved to another window keeps its document and its authority,
  // which from now on ends with the new window instead of the old one. The
  // generation stays: the document did not change, so work it already
  // started (a download) stays valid.
  function reassign(wc, owner) {
    const entry = entries.get(wc)
    if (!entry || !APP_ROLES.includes(entry.role) || !owner || owner.isDestroyed()) return false
    if (entry.owner === owner) return true
    ownedBy.get(entry.owner)?.delete(wc)
    entry.owner = owner
    pagesOf(owner).add(wc)
    return true
  }

  return {
    register, reassign, validateSender, validateViewerSender, captureSender, appContents, isAppUrl, popoutBounds,
    setTabHost(host) { tabHost = host },
    setPopoutHost(host) { popoutHost = host },
  }
}

module.exports = { createWindowSecurity, resolveBaseUrl, popoutWindowBounds, POPOUT_BOUNDS, POPOUT_MIN_SIZE, APP_ROLES }
