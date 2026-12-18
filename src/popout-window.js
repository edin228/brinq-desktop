const { STRIP_HEIGHT, THEME_COLORS, UNLOAD_SETTLE_MS } = require('./tab-window')
const { pageTitle } = require('./tabs')
const { POPOUT_MIN_SIZE } = require('./window-security')

// App pop-out windows (the activity window, email pop-outs, any Brinq page
// opened with window.open that is not a tab) get the main window's frame:
// no native title bar, the themed window buttons over a slim Desktop header
// that shows the Brinq mark and the page's title, and the page below it.
//
// Like a tab window, the window's own page stays empty: the header and the
// page are child views. The header is a fixed local page with no app
// privileges; it only receives the title and theme to show. The page keeps
// the registration window-security gives it, which ends with this window.
const isTheme = (value) => value === 'dark' || value === 'light'
const BOUND_KEYS = ['x', 'y', 'width', 'height']
// On Linux (X11) the last resize of a maximize can still report the old
// size, with the new one in place about 100 ms later and no event for it
// (measured on Electron 44.4.5 under openbox). The views are laid out again
// once the size has settled.
const SETTLE_MS = 250

function createPopoutWindows({
  electron: { BrowserWindow, WebContentsView, screen },
  icon, headerPreloadPath, headerUrl, platform = process.platform,
  // The theme a new pop-out starts with, until its page reports its own.
  theme: initialTheme = () => 'light',
  // Asks before a page with unsaved work closes (unload-guard.js);
  // `onStay` runs when the person keeps the page.
  guardUnload = (_contents, _window, _onStay) => {},
  isQuitting = () => false, requestQuit = () => {}, schedule = setImmediate,
  setTimer = setTimeout, clearTimer = clearTimeout,
  // Monotonic: a wall-clock change must not stretch the wait after Stay.
  now = () => performance.now(),
  // The main Brinq window, whose children app pop-outs are; null if none.
  parent = () => null,
}) {
  const windows = new Map()
  const byPage = new Map()
  // Every app pop-out window open now, framed or plain.
  const popoutWindows = new Set()
  // Main windows already watched, and those closing for good (only a quit
  // closes the main window; its close button hides it to the tray).
  const watched = new WeakSet()
  const closing = new WeakSet()
  // Whether each watched main window is shown, from its own show and hide
  // events: on macOS Electron 44.4.5's isVisible() is false for a window
  // that is fully on screen (it reads NSWindowOcclusionStateVisible as
  // occluded), so it is asked only once, when watching starts.
  const shown = new WeakMap()

  // An app pop-out is a child of the main Brinq window, so clicking the main
  // window never hides it behind it (brinq-mono #4113). Never modal: the
  // main window keeps taking input, and the pop-out moves, minimizes and
  // closes on its own. Only a shown main window takes a pop-out: Windows
  // hides the windows a minimized owner owns, and macOS the children of a
  // hidden or minimized parent (Brinq's close button hides it to the tray).
  function owner() {
    try {
      const window = parent()
      if (!window || window.isDestroyed() || closing.has(window)) return null
      watch(window)
      return shown.get(window) && !window.isMinimized() ? window : null
    } catch {
      return null
    }
  }
  // Windows gives an owned window no taskbar button of its own; Electron
  // adds one back for skipTaskbar: false (ITaskbarList AddTab; not measured).
  const taskbar = platform === 'win32' ? { skipTaskbar: false } : {}
  const childOf = () => {
    const window = owner()
    return { ...(window ? { parent: window } : {}), modal: false, ...taskbar }
  }

  // A main window that closes for good takes its children with it, at once
  // and without their unsaved-work prompts (Electron 44.4.5
  // BrowserWindow::CloseImmediately). So every pop-out leaves it as soon as
  // its close goes ahead, and it never takes a pop-out again. This listener
  // comes after the tab window's own, which keeps the window (hides it to
  // the tray) by preventing the close. When the main window shows again,
  // pop-outs with no parent (opened while it was hidden or minimized, or
  // left by a main window that closed) become its children.
  function watch(main) {
    if (watched.has(main)) return
    // A minimized window was shown; minimizing is checked on its own.
    shown.set(main, main.isVisible() || main.isMinimized())
    watched.add(main)
    main.on('show', () => shown.set(main, true))
    main.on('hide', () => shown.set(main, false))
    main.on('close', (event) => {
      if (event?.defaultPrevented) return
      closing.add(main)
      for (const window of popoutWindows) {
        try {
          if (!window.isDestroyed() && window.getParentWindow()) window.setParentWindow(null)
        } catch {}
      }
    })
    for (const name of ['show', 'restore', 'focus']) main.on(name, adoptAll)
  }
  // On macOS the parent Electron reports can be stale: closing a window
  // (each window in a quit) drops its native parent and children before the
  // close can be prevented, and keeps the old parent in getParentWindow().
  // Setting a parent also attaches it natively only for a window Electron
  // 44.4.5 reads as visible, which an on-screen window is not (see shown),
  // so a shown pop-out is shown again, inactive, to attach it.
  function adopt(window) {
    if (window.isDestroyed()) return
    const main = owner()
    if (!main) return
    try {
      if (platform !== 'darwin' && window.getParentWindow()) return
      window.setParentWindow(main)
      if (platform === 'win32') window.setSkipTaskbar(false)
      if (platform === 'darwin' && !window.isMinimized()) window.showInactive()
    } catch {}
  }
  // Also starts watching a new main window, so its show and hide are known.
  function adoptAll() {
    owner()
    for (const window of popoutWindows) adopt(window)
  }
  function track(window) {
    popoutWindows.add(window)
    window.once('closed', () => popoutWindows.delete(window))
    window.on('focus', () => adopt(window))
    window.on('restore', () => adopt(window))
  }

  // Only the bounds the opening page asked for (window.open features) reach
  // the frame; none of its other options do.
  function boundsOf(options) {
    const bounds = {}
    for (const key of BOUND_KEYS) if (Number.isFinite(options?.[key])) bounds[key] = Math.round(options[key])
    return bounds
  }

  // `options`: what Electron passes createWindow. `webPreferences`: the app
  // page's preferences, also for a page created here when Electron passes
  // none (window-security keeps browser-opened links on Electron's path).
  // Returns the page and its window; the caller registers and loads the page.
  function open({ options = {}, webPreferences }) {
    let theme = isTheme(initialTheme()) ? initialTheme() : 'light'
    const overlay = () => ({ ...THEME_COLORS[theme], height: STRIP_HEIGHT })
    // Built as one step: anything that fails leaves no window or header
    // behind, and the caller falls back to a plain window.
    let host = null
    let headerView = null
    let pageView = null
    try {
      host = new BrowserWindow({
        width: 1100, height: 700,
        ...boundsOf(options),
        ...childOf(),
        icon,
        title: 'Brinq',
        autoHideMenuBar: true,
        backgroundColor: THEME_COLORS[theme].color,
        titleBarStyle: 'hidden',
        ...(platform === 'darwin' ? {} : { titleBarOverlay: overlay() }),
        // This page never loads; the header and the page are child views.
        webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false },
      })
      headerView = new WebContentsView({
        webPreferences: {
          preload: headerPreloadPath, contextIsolation: true, nodeIntegration: false,
          sandbox: true, webviewTag: false,
        },
      })
      // Keep inherited sandbox flags, but never loosen the app preferences.
      // A page Electron already made (a script open) takes them too, as a
      // BrowserWindow given that page would apply them: without this its
      // documents load with no app preload (measured on Electron 44.4.5).
      const pagePreferences = { ...options.webPreferences, ...webPreferences }
      pageView = options.webContents
        ? new WebContentsView({ webContents: options.webContents, webPreferences: pagePreferences })
        : new WebContentsView({ webPreferences: pagePreferences })
      headerView.setBackgroundColor(THEME_COLORS[theme].color)
      pageView.setBackgroundColor(THEME_COLORS[theme].color)
      host.contentView.addChildView(headerView)
      host.contentView.addChildView(pageView)
      // The first layout too: nothing below this can fail before the
      // window is handed out.
      const [width, height] = host.getContentSize()
      headerView.setBounds({ x: 0, y: 0, width, height: STRIP_HEIGHT })
      pageView.setBounds({ x: 0, y: STRIP_HEIGHT, width, height: Math.max(0, height - STRIP_HEIGHT) })
    } catch (error) {
      const quietly = (fn) => { try { fn() } catch {} }
      // The page Electron made stays open for the fallback window.
      if (host && pageView) quietly(() => host.contentView.removeChildView(pageView))
      if (pageView && !options.webContents) quietly(() => pageView.webContents.close())
      if (headerView) quietly(() => headerView.webContents.close())
      if (host) quietly(() => host.destroy())
      throw error
    }
    const header = headerView.webContents
    const page = pageView.webContents

    let title = ''
    let headerLoaded = false
    let quitClose = false
    // When the person last chose Stay (see UNLOAD_SETTLE_MS).
    let stayedAt = 0
    // The pending layout pass once a resize has settled (SETTLE_MS).
    let settle = null
    const alive = () => !host.isDestroyed()

    function layout() {
      if (!alive()) return
      const [width, height] = host.getContentSize()
      headerView.setBounds({ x: 0, y: 0, width, height: STRIP_HEIGHT })
      pageView.setBounds({ x: 0, y: STRIP_HEIGHT, width, height: Math.max(0, height - STRIP_HEIGHT) })
    }

    function pushHeader() {
      if (!headerLoaded || header.isDestroyed()) return
      header.send('popout:state', { platform, theme, title: pageTitle(title) || 'Brinq' })
    }

    function applyTheme(next) {
      if (!isTheme(next) || !alive() || next === theme) return
      theme = next
      host.setBackgroundColor(THEME_COLORS[theme].color)
      headerView.setBackgroundColor(THEME_COLORS[theme].color)
      pageView.setBackgroundColor(THEME_COLORS[theme].color)
      if (platform !== 'darwin') host.setTitleBarOverlay(overlay())
      pushHeader()
    }

    // The header is a fixed local page: it never navigates or opens windows.
    header.setWindowOpenHandler(() => ({ action: 'deny' }))
    header.on('will-navigate', (event) => event.preventDefault())
    header.on('will-redirect', (event) => event.preventDefault())
    header.on('page-title-updated', (event) => event.preventDefault())
    header.on('did-finish-load', () => { headerLoaded = true; pushHeader() })
    header.on('did-start-loading', () => { headerLoaded = false })
    const loadHeader = () => { if (alive() && !header.isDestroyed()) header.loadURL(`${headerUrl}#${theme}`).catch(() => {}) }
    header.on('render-process-gone', () => schedule(loadHeader))

    // The window keeps the page's own title (taskbar, Alt+Tab); the header
    // shows it without the Brinq suffix, next to the mark.
    host.on('page-title-updated', (event) => event.preventDefault())
    page.on('page-title-updated', (_event, value) => {
      title = typeof value === 'string' ? value : ''
      if (alive()) host.setTitle(title.trim() || 'Brinq')
      pushHeader()
    })
    // The page names its theme after each load (the app preload answers).
    page.on('did-finish-load', () => { if (!page.isDestroyed()) page.send('theme-request') })

    // A page asking to resize its window (window.resizeTo/resizeBy): the
    // activity page shrinks once to a short activity (brinq-mono #4037).
    // Electron applies nothing itself for a page in a view; Desktop takes
    // the size only, shrinking, and never moves the window. The rect is the
    // one Chromium builds from the window, header strip included (measured
    // on Electron 44.4.5: a 760 px window asked resizeBy(0, -300) sends 464),
    // so it is the window's new content size.
    page.on('content-bounds-updated', (event, bounds) => {
      event?.preventDefault?.()
      fitToPage(bounds)
    })

    // Stay stops a quit, whose closes may have parted windows (macOS).
    guardUnload(page, host, () => { stayedAt = now(); schedule(adoptAll) })
    track(host)

    // Windows gives keyboard focus to the window's own page when it is
    // activated (Alt+Tab, the taskbar). That page is empty: give it back.
    host.on('focus', () => schedule(() => {
      if (alive() && !page.isDestroyed() && host.webContents.isFocused()) page.focus()
    }))

    // The window closes through its page, so the page's unsaved-work check
    // runs first: the window buttons, Alt+F4 and a quit alike. Stay keeps
    // the page and the window. A closed page closes its window.
    host.on('close', (event) => {
      if (page.isDestroyed()) return
      event.preventDefault()
      // Holding the window back stops Electron's quit; it resumes once the
      // page has closed, unless something (Stay) stopped the quit since.
      const forQuit = isQuitting()
      quitClose = forQuit
      // Right after a Stay, Chromium drops a new close request until the
      // page has settled; wait that out instead of losing the close. A
      // close a quit asked for is dropped if that quit stopped meanwhile.
      const closePage = () => {
        if (page.isDestroyed() || (forQuit && !isQuitting())) return
        page.close({ waitForBeforeUnload: true })
      }
      const wait = stayedAt ? stayedAt + UNLOAD_SETTLE_MS - now() : 0
      if (wait > 0) setTimer(closePage, wait)
      else closePage()
    })
    page.once('destroyed', () => {
      byPage.delete(page)
      if (alive()) host.close()
      // Asked again when it runs: a Stay elsewhere may have stopped the quit.
      if (quitClose && isQuitting()) schedule(() => { if (isQuitting()) requestQuit() })
    })
    host.once('closed', () => {
      clearTimer(settle)
      windows.delete(host)
      byPage.delete(page)
      if (!header.isDestroyed()) header.close()
      // Only a window destroyed outright still has its page here.
      if (!page.isDestroyed()) page.close()
    })

    const relayout = () => {
      layout()
      clearTimer(settle)
      settle = setTimer(() => { settle = null; layout() }, SETTLE_MS)
    }

    // The display's work area, which caps a page request; null when unknown.
    function workArea() {
      try {
        const area = screen?.getDisplayMatching?.(host.getBounds())?.workArea
        return area && Number.isFinite(area.width) && Number.isFinite(area.height) ? area : null
      } catch {
        return null
      }
    }

    function fitToPage(bounds) {
      if (!alive() || page.isDestroyed() || host.isMaximized() || host.isFullScreen() || host.isMinimized()) return
      if (!Number.isFinite(bounds?.width) || !Number.isFinite(bounds?.height)) return
      const [width, height] = host.getContentSize()
      // A window already below the minimum is left as it is.
      if (width < POPOUT_MIN_SIZE.width || height < POPOUT_MIN_SIZE.height) return
      const area = workArea()
      // A work area that cannot hold the minimum size (a degenerate display
      // reading) leaves no size that is both allowed and fits: skip.
      if (area && (area.width < POPOUT_MIN_SIZE.width || area.height < POPOUT_MIN_SIZE.height)) return
      // Never larger than now or the work area, never below the minimum.
      const fit = (requested, current, minimum, limit) =>
        Math.min(current, Math.floor(limit ?? Infinity), Math.max(minimum, Math.round(requested)))
      const next = [
        fit(bounds.width, width, POPOUT_MIN_SIZE.width, area?.width),
        fit(bounds.height, height, POPOUT_MIN_SIZE.height, area?.height),
      ]
      if (next[0] === width && next[1] === height) return
      host.setContentSize(next[0], next[1])
      relayout()
    }
    for (const name of ['resize', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore']) {
      host.on(name, relayout)
    }

    const record = { host, header, page, applyTheme, theme: () => theme }
    windows.set(host, record)
    byPage.set(page, record)
    loadHeader()
    return { contents: page, window: host }
  }

  // The window an app pop-out had before: Electron's own, native frame.
  function openPlain({ options = {}, webPreferences }) {
    const window = new BrowserWindow({
      ...options, width: 1100, height: 700, ...boundsOf(options), ...childOf(), autoHideMenuBar: true,
      webPreferences: { ...options.webPreferences, ...webPreferences },
    })
    track(window)
    return { contents: window.webContents, window }
  }

  return {
    open,
    openPlain,
    // Dialog and menu owner for a pop-out page; null for any other page.
    windowFor: (contents) => {
      const record = byPage.get(contents)
      return record && !record.host.isDestroyed() ? record.host : null
    },
    // The page a pop-out window shows (the app menu's reload, zoom, devtools).
    pageFor: (window) => {
      const record = windows.get(window)
      return record && !record.page.isDestroyed() ? record.page : null
    },
    // A pop-out page reported its theme: its window follows.
    reportTheme(contents, value) { byPage.get(contents)?.applyTheme(value) },
    themeOf: (window) => windows.get(window)?.theme() ?? null,
    count: () => windows.size,
    // A new main window, before it shows (watched from now on, and open
    // pop-outs become its children once it shows), or a quit that stopped.
    adoptAll,
  }
}

module.exports = { createPopoutWindows }
