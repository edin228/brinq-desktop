const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createPopoutWindows } = require('../src/popout-window')
const { createWindowSecurity } = require('../src/window-security')
const { guardWindowUnload } = require('../src/unload-guard')
const { THEME_COLORS, STRIP_HEIGHT } = require('../src/tab-window')

const BASE = 'http://localhost:3004'
const HEADER = 'file:///app/src/shell/popout.html'
const HEADER_PRELOAD = '/app/src/popout-preload.js'

// Electron's close event: later listeners see whether an earlier one kept
// the window (defaultPrevented).
const closeEvent = () => ({ defaultPrevented: false, preventDefault() { this.defaultPrevented = true } })

// Fake Electron objects record what the pop-out asks of them. Closing a page
// runs its unload guard (`veto`) the way Electron does: the page emits
// will-prevent-unload and is destroyed only if a listener lets it go.
function fakeContents(session, url = '') {
  const wc = new EventEmitter()
  const frame = { url, origin: BASE, parent: null, detached: false }
  Object.assign(wc, {
    session, mainFrame: frame, destroyed: false, loads: [], sent: [], closes: [], focused: 0, veto: false,
    isDestroyed() { return this.destroyed },
    getURL: () => frame.url,
    setWindowOpenHandler(fn) { this.popup = fn },
    loadURL(target, options) {
      // What the page could do the moment it starts loading.
      this.registeredAtLoad = typeof this.popup === 'function'
      this.loads.push([target, options])
      if (!target.startsWith('file:')) {
        frame.url = target
        try { frame.origin = new URL(target).origin } catch {}
      }
      return Promise.resolve()
    },
    send(...args) { this.sent.push(args) },
    focus() { this.focused++ },
    isFocused() { return !!this.hasFocus },
    close(options) {
      this.closes.push(options)
      if (this.veto && options?.waitForBeforeUnload) {
        let leave = false
        this.emit('will-prevent-unload', { preventDefault() { leave = true } })
        if (!leave) return
      }
      this.destroy()
    },
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('destroyed')
    },
  })
  return wc
}

function fixture({ platform = 'win32', theme = 'light', choice = 1, guard = true, failFrame = false, failHeader = false, failAttach = false, failLayout = false, screen, main = true } = {}) {
  const clock = { now: 1000 }
  const timers = new Map()
  let timerId = 0
  const session = { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }
  const external = []
  const queue = []
  const flush = () => { while (queue.length) queue.shift()() }
  const app = { quitting: false, quitRequests: 0, stays: 0 }
  const windows = []
  const views = []
  const dialogs = []
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.webContents = options.webContents || fakeContents(session)
      this.children = []
      this.contentView = {
        addChildView: (view) => {
          if (failAttach && this.children.length === 1) throw new Error('no attach')
          this.children.push(view)
        },
        removeChildView: (view) => { this.children = this.children.filter((child) => child !== view) },
      }
      this.destroyed = false
      this.titles = []
      this.overlays = []
      this.parentWindow = options.parent ?? null
      windows.push(this)
    }
    isDestroyed() { return this.destroyed }
    isVisible() { return !this.hidden && !this.minimized }
    getParentWindow() { return this.parentWindow }
    setParentWindow(window) { (this.parentChanges ||= []).push(window); this.parentWindow = window }
    setSkipTaskbar(skip) { (this.skipTaskbars ||= []).push(skip) }
    showInactive() { this.inactiveShows = (this.inactiveShows || 0) + 1 }
    isMinimized() { return !!this.minimized }
    isMaximized() { return !!this.maximized }
    isFullScreen() { return !!this.fullScreen }
    restore() {}
    show() { this.shown = (this.shown || 0) + 1 }
    getContentSize() { return this.contentSize ? [...this.contentSize] : [this.options.width ?? 1100, this.options.height ?? 700] }
    setContentSize(width, height) { (this.contentSizes ||= []).push([width, height]); this.contentSize = [width, height] }
    getBounds() {
      const [width, height] = this.getContentSize()
      return { x: this.options.x ?? 0, y: this.options.y ?? 0, width, height }
    }
    // A pop-out never moves itself: these only record that it tried.
    setBounds(bounds) { (this.moves ||= []).push(['setBounds', bounds]) }
    setPosition(x, y) { (this.moves ||= []).push(['setPosition', x, y]) }
    setTitle(title) { this.titles.push(title) }
    setBackgroundColor(color) { this.background = color }
    setTitleBarOverlay(options) { this.overlays.push(options) }
    // Electron asks the window's listeners first; a prevented close stays open.
    close() {
      if (this.destroyed) return
      const event = closeEvent()
      this.emit('close', event)
      if (!event.defaultPrevented) this.destroy()
    }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit('closed') } }
  }
  const security = createWindowSecurity({ baseUrl: BASE, preloadPath: '/preload.js', openExternal: (url) => external.push(url), BrowserWindow, screen })
  class WebContentsView {
    constructor({ webContents, webPreferences } = {}) {
      if (failFrame && webContents) throw new Error('no view')
      if (failHeader && webPreferences?.preload === HEADER_PRELOAD) throw new Error('no header')
      this.webContents = webContents || fakeContents(session)
      this.webPreferences = webPreferences
      views.push(this)
    }
    setBounds(bounds) {
      if (failLayout) throw new Error('no layout')
      this.bounds = bounds
    }
    setBackgroundColor(color) { this.background = color }
  }
  // `choice`: 0 Leave, 1 Stay, or a list answered in order.
  const answers = Array.isArray(choice) ? [...choice] : null
  const dialog = { showMessageBoxSync: (owner, options) => { dialogs.push([owner, options]); return answers ? answers.shift() : choice } }
  const popouts = createPopoutWindows({
    electron: { BrowserWindow, WebContentsView, screen },
    icon: '/icon.ico', headerPreloadPath: HEADER_PRELOAD, headerUrl: HEADER, platform,
    theme: () => theme,
    guardUnload: guard
      ? (contents, window, stayed) => guardWindowUnload({
        window, contents, dialog, onStay: () => { stayed(); app.stays++; app.quitting = false },
      })
      : undefined,
    isQuitting: () => app.quitting,
    requestQuit: () => { app.quitRequests++ },
    schedule: (fn) => queue.push(fn),
    setTimer: (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId },
    clearTimer: (id) => timers.delete(id),
    now: () => clock.now,
    parent: () => mainWindow,
  })
  let mainWindow = null
  const runTimers = () => { const due = [...timers.values()]; timers.clear(); for (const { fn } of due) fn() }
  security.setPopoutHost(popouts)
  // The opening page: Home in the main window.
  const opener = fakeContents(session, `${BASE}/emails`)
  const openerWindow = new BrowserWindow({ webContents: opener })
  security.register(opener, 'main', undefined, openerWindow)
  // The main Brinq window, which app pop-outs are children of (#4113).
  if (main) mainWindow = openerWindow
  windows.length = 0
  const eventOf = (wc) => ({ sender: wc, senderFrame: wc.mainFrame })

  // A script open: Electron made the page; createWindow puts it in a window.
  function openPopout(url = `${BASE}/activity?client=demo`, { guest = fakeContents(session, url), details = {} } = {}) {
    const result = opener.popup({ url, frameName: 'activity', disposition: 'new-window', features: 'width=900,height=700', referrer: { url: `${BASE}/emails` }, ...details })
    const options = { show: true, ...result.overrideBrowserWindowOptions, ...(guest ? { webContents: guest } : {}) }
    const contents = result.createWindow ? result.createWindow(options) : null
    const host = windows.at(-1)
    const [header, page] = host ? host.children.map((view) => view.webContents) : []
    return { result, contents, guest, host, header, page, headerView: host?.children[0], pageView: host?.children[1] }
  }
  return { security, popouts, opener, openerWindow, setMain: (window) => { mainWindow = window }, app, flush, windows, views, dialogs, external, session, eventOf, openPopout, timers, runTimers, clock }
}

test('a pop-out has the main window frame: no native title bar, themed window buttons, the header above the page', () => {
  for (const platform of ['win32', 'linux']) {
    for (const theme of ['light', 'dark']) {
      const f = fixture({ platform, theme })
      const { host, headerView, pageView, contents, guest } = f.openPopout()
      assert.equal(host.options.titleBarStyle, 'hidden', platform)
      assert.deepEqual(host.options.titleBarOverlay, { ...THEME_COLORS[theme], height: STRIP_HEIGHT })
      assert.equal(host.options.backgroundColor, THEME_COLORS[theme].color)
      assert.equal(host.options.autoHideMenuBar, true)
      assert.equal(host.options.width, 900)
      assert.equal(host.options.height, 700)
      // The window's own page never loads anything and has no preload.
      assert.equal(host.options.webPreferences.preload, undefined)
      assert.equal(host.webContents.loads.length, 0)
      assert.equal(contents, guest)
      assert.equal(pageView.webContents, guest)
      // The page Electron made is given the app preferences, as a
      // BrowserWindow given it would: the app preload, sandboxed, isolated.
      assert.deepEqual(pageView.webPreferences, {
        preload: '/preload.js', contextIsolation: true, nodeIntegration: false, sandbox: true,
        webviewTag: false, javascript: true,
      })
      assert.deepEqual(headerView.bounds, { x: 0, y: 0, width: 900, height: STRIP_HEIGHT })
      assert.deepEqual(pageView.bounds, { x: 0, y: STRIP_HEIGHT, width: 900, height: 700 - STRIP_HEIGHT })
      assert.equal(headerView.background, THEME_COLORS[theme].color)
      assert.equal(pageView.background, THEME_COLORS[theme].color)
    }
  }
})

test('macOS keeps its native traffic lights: hidden title bar, no overlay', () => {
  const f = fixture({ platform: 'darwin', theme: 'dark' })
  const { host, page } = f.openPopout()
  assert.equal(host.options.titleBarStyle, 'hidden')
  assert.equal(host.options.titleBarOverlay, undefined)
  f.popouts.reportTheme(page, 'light')
  assert.deepEqual(host.overlays, [])
  assert.equal(host.background, THEME_COLORS.light.color)
})

test('the window follows its page\'s theme live; other pages and bad values change nothing', () => {
  const f = fixture({ theme: 'light' })
  const { host, header, page, headerView, pageView } = f.openPopout()
  header.emit('did-finish-load')
  f.popouts.reportTheme(page, 'dark')
  assert.deepEqual(host.overlays, [{ ...THEME_COLORS.dark, height: STRIP_HEIGHT }])
  assert.equal(host.background, THEME_COLORS.dark.color)
  assert.equal(headerView.background, THEME_COLORS.dark.color)
  assert.equal(pageView.background, THEME_COLORS.dark.color)
  assert.equal(header.sent.at(-1)[1].theme, 'dark')
  assert.equal(f.popouts.themeOf(host), 'dark')
  // The same theme again, another page's report, or nonsense: nothing.
  f.popouts.reportTheme(page, 'dark')
  f.popouts.reportTheme(f.opener, 'light')
  f.popouts.reportTheme(page, 'purple')
  assert.equal(host.overlays.length, 1)
  f.popouts.reportTheme(page, 'light')
  assert.deepEqual(host.overlays.at(-1), { ...THEME_COLORS.light, height: STRIP_HEIGHT })
  // Each load asks the page for a fresh report, as tabs do.
  page.emit('did-finish-load')
  assert.deepEqual(page.sent.at(-1), ['theme-request'])
})

test('the header shows the page title without the Brinq suffix; the window keeps the full title', () => {
  const f = fixture()
  const { host, header, page } = f.openPopout()
  assert.deepEqual(header.loads, [[`${HEADER}#light`, undefined]])
  page.emit('page-title-updated', {}, 'Activity · Brinq')
  // Nothing is sent before the header page has loaded.
  assert.equal(header.sent.length, 0)
  header.emit('did-finish-load')
  assert.deepEqual(header.sent.at(-1), ['popout:state', { platform: 'win32', theme: 'light', title: 'Activity' }])
  assert.equal(host.titles.at(-1), 'Activity · Brinq')
  page.emit('page-title-updated', {}, 'Brinq')
  assert.equal(header.sent.at(-1)[1].title, 'Brinq')
  page.emit('page-title-updated', {}, '')
  assert.equal(host.titles.at(-1), 'Brinq')
  // The window's empty page never renames it.
  let prevented = false
  host.emit('page-title-updated', { preventDefault() { prevented = true } }, 'x')
  assert.equal(prevented, true)
})

test('the header has no app preload or privileges and cannot navigate or open windows', () => {
  const f = fixture()
  const { header, headerView, page } = f.openPopout()
  assert.deepEqual(headerView.webPreferences, {
    preload: HEADER_PRELOAD, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false,
  })
  assert.equal(header.popup({ url: `${BASE}/emails` }).action, 'deny')
  for (const name of ['will-navigate', 'will-redirect']) {
    let prevented = false
    header.emit(name, { preventDefault() { prevented = true } }, `${BASE}/emails`)
    assert.equal(prevented, true, name)
  }
  // Never registered: no native authority, even on the Brinq origin.
  header.mainFrame.url = `${BASE}/emails`
  assert.equal(f.security.validateSender(f.eventOf(header)), false)
  assert.equal(f.security.validateSender(f.eventOf(header), ['main', 'app', 'viewer', 'presentation']), false)
  assert.equal(f.security.appContents().includes(header), false)
  assert.equal(f.security.appContents().includes(page), true)
  // A crashed header comes back; nothing else changes.
  header.emit('render-process-gone')
  f.flush()
  assert.equal(header.loads.length, 2)
})

test('registration gives the page exactly what did-create-window gave it', () => {
  const url = `${BASE}/email/popout?id=1`
  // Today's path, for comparison: no pop-out host.
  const before = (() => {
    const session = { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }
    const external = []
    const security = createWindowSecurity({ baseUrl: BASE, preloadPath: '/preload.js', openExternal: (u) => external.push(u) })
    const opener = fakeContents(session, `${BASE}/emails`)
    const openerWindow = Object.assign(new EventEmitter(), { isDestroyed: () => false })
    security.register(opener, 'main', undefined, openerWindow)
    const result = opener.popup({ url, frameName: 'email', features: 'width=900,height=700', disposition: 'new-window' })
    const child = Object.assign(new EventEmitter(), { webContents: fakeContents(session, url), destroyed: false })
    child.isDestroyed = () => child.destroyed
    opener.emit('did-create-window', child, { url })
    return { security, result, page: child.webContents, window: child, external }
  })()
  const f = fixture()
  const after = f.openPopout(url, { details: { frameName: 'email' } })
  for (const [name, side, external] of [['before', before, before.external], ['after', { ...after, security: f.security }, f.external]]) {
    const { security, page } = side
    const event = { sender: page, senderFrame: page.mainFrame }
    assert.equal(security.validateSender(event), true, name)
    assert.equal(security.validateSender(event, ['app']), true, `${name}: role app`)
    assert.equal(security.validateSender(event, ['main']), false, `${name}: never main`)
    assert.equal(security.validateSender(event, ['viewer']), false, name)
    // Navigation and redirect guards.
    const navigate = (target, redirect = false) => {
      let prevented = false
      page.emit(redirect ? 'will-redirect' : 'will-navigate', { preventDefault() { prevented = true } }, target, false, true)
      return prevented
    }
    assert.equal(navigate(`${BASE}/emails`), false, name)
    assert.equal(navigate('file:///tmp/x'), true, name)
    assert.equal(navigate('https://example.com', true), true, name)
    assert.deepEqual(external, [], name)
    assert.equal(navigate('https://example.com'), true, name)
    assert.deepEqual(external, ['https://example.com'], name)
    // The page's own opens go through the same policy.
    assert.equal(typeof page.popup, 'function', name)
    assert.equal(page.popup({ url: 'file:///tmp/x' }).action, 'deny', name)
    // A navigation invalidates captured actions.
    const captured = security.captureSender(event)
    page.emit('did-start-navigation', {}, page.getURL(), false, true)
    assert.equal(captured(), false, name)
  }
  // The same allow decision, apart from the frame.
  assert.equal(after.result.action, before.result.action)
  assert.equal(after.result.outlivesOpener, true)
  assert.equal(before.result.outlivesOpener, true)
  assert.deepEqual(after.result.overrideBrowserWindowOptions, before.result.overrideBrowserWindowOptions)
  // A script-opened page is already loading; it is not loaded again.
  assert.equal(after.page.loads.length, 0)
})

test('the page\'s authority ends with its window, as before', () => {
  const f = fixture()
  const { host, page } = f.openPopout()
  assert.equal(f.security.validateSender(f.eventOf(page)), true)
  host.destroy()
  assert.equal(f.security.validateSender(f.eventOf(page)), false)
})

test('with no page from Electron, the page is made with app preferences, registered, then loaded with its referrer', () => {
  const f = fixture()
  const url = `${BASE}/clients/abc`
  const { contents, pageView } = f.openPopout(url, { guest: null })
  assert.equal(pageView.webContents, contents)
  assert.equal(pageView.webPreferences.preload, '/preload.js')
  assert.equal(pageView.webPreferences.sandbox, true)
  assert.equal(pageView.webPreferences.contextIsolation, true)
  assert.equal(pageView.webPreferences.nodeIntegration, false)
  assert.deepEqual(contents.loads, [[url, { httpReferrer: { url: `${BASE}/emails` } }]])
  assert.equal(contents.registeredAtLoad, true, 'guards are in place before the first load')
  contents.emit('did-frame-navigate', {}, url, 200, 'OK', true)
  assert.equal(f.security.validateSender(f.eventOf(contents)), true)
})

test('only app pages opened by app pages get the frame; app role only for Brinq addresses', () => {
  const f = fixture()
  for (const url of ['https://evil.test/x', 'http://localhost:3004.evil.test/', 'http://user@localhost:3004/x']) {
    const result = f.opener.popup({ url, frameName: 'x', disposition: 'new-window' })
    assert.equal(result.action, 'deny', url)
    assert.equal(result.createWindow, undefined, url)
  }
  // A presentation window (print preview, blob) opening a Brinq page: no app role, no frame.
  const blobUrl = `blob:${BASE}/id`
  const presentation = f.opener.popup({ url: blobUrl, frameName: 'print', disposition: 'new-window' })
  assert.equal(presentation.createWindow, undefined)
  const child = Object.assign(new EventEmitter(), { webContents: fakeContents(f.session, blobUrl), isDestroyed: () => false })
  f.opener.emit('did-create-window', child, { url: blobUrl })
  const fromPresentation = child.webContents.popup({ url: `${BASE}/emails`, frameName: 'x', disposition: 'new-window' })
  assert.equal(fromPresentation.action, 'deny')
})

test('presentation, external and viewer windows keep their old behaviour', () => {
  const f = fixture()
  for (const url of ['about:blank', `blob:${BASE}/id`]) {
    const result = f.opener.popup({ url, frameName: '', disposition: 'new-window' })
    assert.deepEqual(result, {
      action: 'allow',
      outlivesOpener: false,
      overrideBrowserWindowOptions: {
        width: 1100, height: 700, autoHideMenuBar: true,
        webPreferences: {
          preload: '', contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false,
          javascript: !url.startsWith('blob:'),
        },
      },
    })
  }
  assert.equal(f.windows.length, 0, 'no frame was built')
  assert.deepEqual(f.opener.popup({ url: 'https://example.com/', disposition: 'new-window' }), { action: 'deny' })
  assert.deepEqual(f.external, ['https://example.com/'])
  // A viewer opening a Brinq page is not privileged: a presentation window.
  const viewer = fakeContents(f.session, `${BASE}/email/file-viewer?viewerId=one`)
  const viewerWindow = Object.assign(new EventEmitter(), { isDestroyed: () => false })
  f.security.register(viewer, 'viewer', `${BASE}/email/file-viewer?viewerId=one`, viewerWindow)
  const fromViewer = viewer.popup({ url: 'about:blank', disposition: 'new-window' })
  assert.equal(fromViewer.createWindow, undefined)
  assert.equal(fromViewer.outlivesOpener, false)
})

test('a form posted into a new window keeps the plain window', () => {
  const f = fixture()
  const result = f.opener.popup({
    url: `${BASE}/forms/submit`, frameName: 'form', disposition: 'new-window',
    postBody: { data: [], contentType: 'application/x-www-form-urlencoded' },
  })
  assert.equal(result.action, 'allow')
  assert.equal(result.createWindow, undefined)
  assert.equal(result.outlivesOpener, true)
})

test('a link the browser opens itself (Shift+click) keeps Electron\'s own window and navigation', () => {
  const f = fixture()
  const url = `${BASE}/clients/abc`
  // Electron 44.4.5 details for a Shift+click on a Brinq link.
  const result = f.opener.popup({ url, frameName: '', features: '', disposition: 'new-window', referrer: { url: `${BASE}/emails` } })
  assert.equal(result.createWindow, undefined)
  assert.deepEqual(result, {
    action: 'allow',
    outlivesOpener: true,
    overrideBrowserWindowOptions: {
      width: 1100, height: 700, autoHideMenuBar: true,
      webPreferences: { preload: '/preload.js', contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false, javascript: true },
    },
  })
  // Registered by did-create-window, as before.
  const child = Object.assign(new EventEmitter(), { webContents: fakeContents(f.session, url), isDestroyed: () => false })
  f.opener.emit('did-create-window', child, { url })
  assert.equal(f.security.validateSender(f.eventOf(child.webContents), ['app']), true)
  // Script opens carry a window name or features, and get the frame.
  for (const details of [
    { frameName: 'activity-demo', features: 'width=900,height=700', disposition: 'new-window' },
    { frameName: 'email-1', features: '', disposition: 'foreground-tab' },
    { frameName: '', features: 'popup', disposition: 'new-window' },
  ]) assert.equal(typeof f.opener.popup({ url, ...details }).createWindow, 'function', JSON.stringify(details))
})

test('closing the opener never closes a pop-out (outlivesOpener)', () => {
  const f = fixture()
  const { result, page, host } = f.openPopout(`${BASE}/email/popout?id=1`)
  assert.equal(result.outlivesOpener, true)
  f.opener.emit('current-render-view-deleted')
  f.opener.destroy()
  f.openerWindow.destroy()
  f.flush()
  assert.deepEqual(page.closes, [])
  assert.equal(host.isDestroyed(), false)
  assert.equal(f.security.validateSender(f.eventOf(page)), true)
})

test('the window buttons close through the page: Stay keeps the window, Leave closes it', () => {
  const f = fixture({ choice: 1 })
  const { host, page, header } = f.openPopout(`${BASE}/email/popout?id=1`)
  page.veto = true
  host.close()
  assert.deepEqual(page.closes, [{ waitForBeforeUnload: true }])
  assert.equal(f.dialogs.length, 1)
  assert.equal(f.dialogs[0][0], host, 'the question belongs to the pop-out window')
  assert.equal(host.isDestroyed(), false)
  assert.equal(page.isDestroyed(), false)
  assert.equal(f.app.stays, 1)
  // Leave.
  const leave = fixture({ choice: 0 })
  const second = leave.openPopout(`${BASE}/email/popout?id=2`)
  second.page.veto = true
  second.host.close()
  assert.equal(second.page.isDestroyed(), true)
  assert.equal(second.host.isDestroyed(), true)
  assert.equal(second.header.isDestroyed(), true)
  leave.flush()
  assert.equal(leave.app.quitRequests, 0, 'an ordinary close never quits')
  assert.equal(header.isDestroyed(), false)
})

test('a close right after Stay waits for the page to settle instead of being lost', () => {
  const f = fixture({ choice: 1 })
  const { host, page } = f.openPopout(`${BASE}/email/popout?id=1`)
  page.veto = true
  host.close()
  assert.equal(f.app.stays, 1)
  assert.equal(page.closes.length, 1)
  // Closed again at once: Chromium would drop this request, so it waits.
  f.clock.now += 100
  host.close()
  assert.equal(page.closes.length, 1)
  assert.equal(f.timers.size, 1)
  assert.equal([...f.timers.values()][0].ms, 150)
  page.veto = false
  f.runTimers()
  assert.deepEqual(page.closes.at(-1), { waitForBeforeUnload: true })
  assert.equal(host.isDestroyed(), true)
  // Later closes do not wait.
  const later = fixture()
  const second = later.openPopout()
  later.clock.now += 10000
  second.host.close()
  assert.equal(second.host.isDestroyed(), true)
})

test('a close a quit asked for, held after Stay, is dropped if that quit stopped meanwhile', () => {
  const f = fixture({ choice: 1 })
  const a = f.openPopout(`${BASE}/email/popout?id=1`)
  a.page.veto = true
  a.host.close()
  assert.equal(f.app.stays, 1)
  // A quit right away: A's close waits out the settle time.
  f.app.quitting = true
  f.clock.now += 50
  a.host.close()
  assert.equal(f.timers.size, 1)
  // Meanwhile another page answers Stay: the quit stops.
  f.app.quitting = false
  f.runTimers()
  assert.equal(a.page.closes.length, 1, 'no close after the quit stopped')
  assert.equal(a.host.isDestroyed(), false)
  // An ordinary close held the same way still goes ahead.
  f.clock.now += 10
  a.page.veto = false
  a.host.close()
  f.runTimers()
  assert.equal(a.host.isDestroyed(), true)
})

test('the wait after Stay uses a monotonic clock by default', () => {
  // A wall clock set back an hour after Stay must not hold a close for an
  // hour. The fake wall clock is installed before the manager is made, so a
  // default that captured Date.now would see it too.
  const realNow = Date.now
  let wall = realNow()
  Date.now = () => wall
  try {
    const timers = []
    const windows = []
    class BrowserWindow extends EventEmitter {
      constructor(options) {
        super(); this.options = options; this.webContents = fakeContents(null); this.destroyed = false
        this.contentView = { addChildView() {}, removeChildView() {} }; windows.push(this)
      }
      isDestroyed() { return this.destroyed }
      getContentSize() { return [1100, 700] }
      setTitle() {}
      close() { let prevented = false; this.emit('close', { preventDefault() { prevented = true } }); if (!prevented && !this.destroyed) { this.destroyed = true; this.emit('closed') } }
    }
    class WebContentsView { constructor({ webContents } = {}) { this.webContents = webContents || fakeContents(null) } setBounds() {} setBackgroundColor() {} }
    let stay = null
    const popouts = createPopoutWindows({
      electron: { BrowserWindow, WebContentsView }, headerUrl: HEADER, headerPreloadPath: HEADER_PRELOAD,
      guardUnload: (_contents, _window, stayed) => { stay = stayed },
      setTimer: (fn, ms) => timers.push(ms),
    })
    const { contents: page, window: host } = popouts.open({ options: {}, webPreferences: {} })
    page.close = () => {}
    stay()
    wall -= 3600000
    host.close()
    assert.equal(timers.length, 1, 'the close right after Stay is held once')
    assert.ok(timers[0] > 0 && timers[0] <= 250, `waits ${timers}`)
  } finally {
    Date.now = realNow
  }
})

test('a quit resumed by one pop-out is not resumed after another pop-out\'s Stay', () => {
  // The first draft is discarded (Leave), the second kept (Stay).
  const f = fixture({ choice: [0, 1] })
  const a = f.openPopout(`${BASE}/email/popout?id=1`)
  const b = f.openPopout(`${BASE}/email/popout?id=2`)
  a.page.veto = true
  b.page.veto = true
  f.app.quitting = true
  a.host.close()
  assert.equal(a.host.isDestroyed(), true)
  // Before the resumed quit runs, the other draft answers Stay.
  b.host.close()
  assert.equal(f.dialogs.length, 2)
  assert.equal(f.app.quitting, false)
  f.flush()
  assert.equal(f.app.quitRequests, 0)
  assert.equal(b.host.isDestroyed(), false)
})

test('a frame that fails part way leaves no window, header or page behind', () => {
  for (const failure of ['failHeader', 'failAttach', 'failLayout']) {
    const f = fixture({ [failure]: true })
    const url = `${BASE}/email/popout?id=1`
    const guest = fakeContents(f.session, url)
    const result = f.opener.popup({ url, frameName: 'email', disposition: 'new-window' })
    const contents = result.createWindow({ ...result.overrideBrowserWindowOptions, show: true, webContents: guest })
    assert.equal(contents, guest, failure)
    assert.equal(guest.isDestroyed(), false, `${failure}: the page Electron made stays for the fallback`)
    const live = f.windows.filter((window) => !window.isDestroyed())
    assert.equal(live.length, 1, failure)
    assert.equal(live[0].options.titleBarStyle, undefined, `${failure}: a plain window`)
    assert.equal(live[0].webContents, guest, failure)
    for (const view of f.views) {
      if (view.webContents !== guest) assert.equal(view.webContents.isDestroyed(), true, `${failure}: no orphaned header or page`)
    }
    assert.equal(f.security.validateSender(f.eventOf(guest), ['app']), true, failure)
  }
  // A native link click: the page made for the frame is closed too.
  const f = fixture({ failAttach: true })
  const url = `${BASE}/clients/abc`
  const result = f.opener.popup({ url, frameName: 'c', disposition: 'new-window' })
  const contents = result.createWindow({ ...result.overrideBrowserWindowOptions, show: true })
  assert.equal(f.views.filter((view) => view.webContents !== contents).every((view) => view.webContents.isDestroyed()), true)
  assert.deepEqual(contents.loads, [[url, { httpReferrer: undefined }]])
})

test('a page closing itself (its Close button) closes its window', () => {
  const f = fixture()
  const { host, page, header } = f.openPopout()
  page.close()
  assert.equal(host.isDestroyed(), true)
  assert.equal(header.isDestroyed(), true)
  assert.equal(f.popouts.windowFor(page), null)
  assert.equal(f.popouts.count(), 0)
})

test('a quit reaches the page\'s unsaved-work prompt; Leave lets the quit go on, Stay stops it', () => {
  const leave = fixture({ choice: 0 })
  const a = leave.openPopout(`${BASE}/email/popout?id=1`)
  a.page.veto = true
  leave.app.quitting = true
  a.host.close()
  assert.equal(leave.dialogs.length, 1)
  assert.equal(a.host.isDestroyed(), true)
  leave.flush()
  assert.equal(leave.app.quitRequests, 1, 'held back for the page, the quit is asked for again')

  const stay = fixture({ choice: 1 })
  const b = stay.openPopout(`${BASE}/email/popout?id=2`)
  b.page.veto = true
  stay.app.quitting = true
  b.host.close()
  assert.equal(stay.dialogs.length, 1)
  assert.equal(b.host.isDestroyed(), false)
  assert.equal(stay.app.quitting, false)
  stay.flush()
  assert.equal(stay.app.quitRequests, 0)
  // Closed later, outside a quit: no quit.
  b.page.veto = false
  stay.clock.now += 1000
  b.host.close()
  stay.flush()
  assert.equal(b.host.isDestroyed(), true)
  assert.equal(stay.app.quitRequests, 0)
})

test('activating the window gives keyboard focus back to the page', () => {
  const f = fixture()
  const { host, page } = f.openPopout()
  host.emit('focus')
  f.flush()
  assert.equal(page.focused, 0, 'focus already inside a view stays there')
  host.webContents.hasFocus = true
  host.emit('focus')
  f.flush()
  assert.equal(page.focused, 1)
})

test('dialog and menu owners: the pop-out window for its page, nothing for others', () => {
  const f = fixture()
  const { host, page } = f.openPopout()
  assert.equal(f.popouts.windowFor(page), host)
  assert.equal(f.popouts.windowFor(f.opener), null)
  assert.equal(f.popouts.pageFor(host), page)
  assert.equal(f.popouts.pageFor(f.openerWindow), null)
  host.destroy()
  assert.equal(f.popouts.windowFor(page), null)
  assert.equal(f.popouts.pageFor(host), null)
})

test('the views follow the window size, again once a resize has settled', () => {
  const f = fixture()
  const { host, headerView, pageView } = f.openPopout()
  // Linux: the resize that ends a maximize can carry the old size.
  host.getContentSize = () => [1108, 704]
  host.emit('maximize')
  host.emit('resize')
  assert.equal(pageView.bounds.width, 1108)
  assert.equal(f.timers.size, 1, 'one settle pass, however many events')
  host.getContentSize = () => [1920, 1080]
  f.runTimers()
  assert.deepEqual(headerView.bounds, { x: 0, y: 0, width: 1920, height: STRIP_HEIGHT })
  assert.deepEqual(pageView.bounds, { x: 0, y: STRIP_HEIGHT, width: 1920, height: 1080 - STRIP_HEIGHT })
  // A closed window keeps no pending pass.
  host.emit('resize')
  host.destroy()
  assert.equal(f.timers.size, 0)
})

test('only the requested bounds reach the frame', () => {
  const f = fixture()
  const guest = fakeContents(f.session, `${BASE}/activity`)
  const result = f.opener.popup({ url: `${BASE}/activity`, frameName: 'a', disposition: 'new-window' })
  result.createWindow({
    ...result.overrideBrowserWindowOptions, x: 40.4, y: 60, show: true, webContents: guest,
    frame: true, titleBarStyle: 'default', webPreferences: { preload: '/evil.js' },
  })
  const host = f.windows.at(-1)
  assert.equal(host.options.x, 40)
  assert.equal(host.options.y, 60)
  assert.equal(host.options.frame, undefined)
  assert.equal(host.options.titleBarStyle, 'hidden')
  assert.equal(host.options.webPreferences.preload, undefined)
})

test('a frame that cannot be built leaves the page in a registered plain window', () => {
  const f = fixture({ failFrame: true })
  const url = `${BASE}/email/popout?id=1`
  const guest = fakeContents(f.session, url)
  const result = f.opener.popup({ url, frameName: 'email', disposition: 'new-window' })
  const contents = result.createWindow({ ...result.overrideBrowserWindowOptions, show: true, webContents: guest })
  assert.equal(contents, guest)
  const plain = f.windows.at(-1)
  assert.equal(plain.webContents, guest)
  assert.equal(plain.options.titleBarStyle, undefined)
  assert.equal(plain.options.autoHideMenuBar, true)
  assert.equal(f.security.validateSender(f.eventOf(guest), ['app']), true)
  // The half-built frame is gone.
  assert.equal(f.windows.filter((window) => !window.isDestroyed()).length, 1)
  plain.destroy()
  assert.equal(f.security.validateSender(f.eventOf(guest)), false)
})

test('the standalone unload guard can watch a page shown in a window', () => {
  const window = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), isDestroyed: () => false, isMinimized: () => true,
    restored: 0, shown: 0, restore() { this.restored++ }, show() { this.shown++ },
  })
  const contents = new EventEmitter()
  const owners = []
  let stays = 0
  guardWindowUnload({ window, contents, dialog: { showMessageBoxSync: (owner) => { owners.push(owner); return 1 } }, onStay: () => stays++ })
  assert.equal(window.webContents.listenerCount('will-prevent-unload'), 0)
  contents.emit('will-prevent-unload', { preventDefault() { throw new Error('Stay must keep the page') } })
  assert.deepEqual(owners, [window])
  assert.equal(window.restored, 1)
  assert.equal(window.shown, 1)
  assert.equal(stays, 1)
})

test('a framed pop-out and its plain fallback open centered on the opener display at the requested or default size', () => {
  const secondary = { workArea: { x: 3840, y: 0, width: 1920, height: 1040 } }
  const screen = { getDisplayMatching: () => secondary }
  const f = fixture({ screen })
  f.openerWindow.getBounds = () => ({ x: 3900, y: 50, width: 1200, height: 800 })
  const { host } = f.openPopout(`${BASE}/activity-window?id=1`, { details: { features: 'width=620,height=900' } })
  assert.equal(host.options.x, 4490)
  assert.equal(host.options.y, 70)
  assert.equal(host.options.width, 620)
  assert.equal(host.options.height, 900)

  const unsized = f.openPopout(`${BASE}/activity-window?id=3`, { details: { features: 'popup' } })
  assert.equal(unsized.host.options.x, 4250)
  assert.equal(unsized.host.options.y, 170)
  assert.equal(unsized.host.options.width, 1100)
  assert.equal(unsized.host.options.height, 700)

  const fallback = fixture({ failFrame: true, screen })
  fallback.openerWindow.getBounds = () => ({ x: 3900, y: 50, width: 1200, height: 800 })
  const plain = fallback.openPopout(`${BASE}/activity-window?id=2`, { details: { features: 'width=620,height=900' } })
  assert.equal(plain.host.options.x, 4490)
  assert.equal(plain.host.options.y, 70)
  assert.equal(plain.host.options.width, 620)
  assert.equal(plain.host.options.height, 900)
})

// #4045: the activity page asks once, after its first load, to shrink to its
// content (window.resizeBy). Measured on Electron 44.4.5: the rect is the host
// window's (header strip included), so a 760 px host asking resizeBy(0, -300)
// sends 464 (Linux adds a 4 px frame inset to each).
function resizeRequest(contents, bounds) {
  const event = { prevented: 0, preventDefault() { this.prevented++ } }
  contents.emit('content-bounds-updated', event, bounds)
  return event
}

const ONE_DISPLAY = { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }

function activityPopout(options = {}) {
  const f = fixture({ screen: { getDisplayMatching: () => ONE_DISPLAY, getAllDisplays: () => [ONE_DISPLAY] }, ...options })
  f.openerWindow.getBounds = () => ({ x: 100, y: 100, width: 1200, height: 800 })
  const opened = f.openPopout(`${BASE}/activity-window?activity=1`, { details: { features: 'popup,width=680,height=760,left=232,top=152' } })
  return { f, ...opened }
}

test('a pop-out page asking to shrink sets the window content size to the request, lays the views out again and never moves', () => {
  const { host, headerView, pageView, page } = activityPopout()
  assert.deepEqual(host.getContentSize(), [680, 760])
  const event = resizeRequest(page, { x: 196, y: 120, width: 688, height: 464 })
  assert.equal(event.prevented, 1, 'Electron never applies a page request itself')
  // Shrink only: the wider request keeps the width.
  assert.deepEqual(host.contentSizes, [[680, 464]])
  assert.deepEqual(headerView.bounds, { x: 0, y: 0, width: 680, height: STRIP_HEIGHT })
  assert.deepEqual(pageView.bounds, { x: 0, y: STRIP_HEIGHT, width: 680, height: 464 - STRIP_HEIGHT })
  assert.equal(host.moves, undefined)
  assert.deepEqual({ x: host.getBounds().x, y: host.getBounds().y }, { x: 232, y: 152 })
})

test('a pop-out never grows for a page request and never goes below the minimum size', () => {
  const { host, page } = activityPopout()
  resizeRequest(page, { x: 0, y: 0, width: 900, height: 900 })
  resizeRequest(page, { x: 0, y: 0, width: 680, height: 760 })
  assert.equal(host.contentSizes, undefined)
  resizeRequest(page, { x: 0, y: 0, width: 600, height: 700 })
  assert.deepEqual(host.contentSizes, [[600, 700]])
  resizeRequest(page, { x: 0, y: 0, width: 100, height: 100 })
  assert.deepEqual(host.contentSizes.at(-1), [320, 240])
  resizeRequest(page, { x: 0, y: 0, width: 100, height: 100 })
  assert.equal(host.contentSizes.length, 2, 'the same size again does nothing')
  for (const bounds of [null, {}, { width: 500 }, { width: NaN, height: 400 }, { width: 500, height: Infinity }]) {
    assert.equal(resizeRequest(page, bounds).prevented, 1)
  }
  assert.equal(host.contentSizes.length, 2, 'a request without a finite size does nothing')
  assert.equal(host.moves, undefined)
})

test('a pop-out page request is capped to the work area of the window display', () => {
  const small = { workArea: { x: 0, y: 0, width: 1366, height: 500 } }
  const { host, page } = activityPopout({ screen: { getDisplayMatching: () => small } })
  // A window already taller than its work area (the display changed).
  host.contentSize = [680, 760]
  resizeRequest(page, { x: 0, y: 0, width: 688, height: 600 })
  assert.deepEqual(host.contentSizes, [[680, 500]])
})

test('a work area too small for the minimum size never collapses or overflows a pop-out: the request is skipped', () => {
  for (const workArea of [{ width: 1366, height: 0 }, { width: 1366, height: 200 }, { width: 500, height: 200 }, { width: 300, height: 900 }]) {
    const tiny = { workArea: { x: 0, y: 0, ...workArea } }
    const { host, page } = activityPopout({ screen: { getDisplayMatching: () => tiny } })
    host.contentSize = [680, 760]
    assert.equal(resizeRequest(page, { x: 0, y: 0, width: 600, height: 400 }).prevented, 1)
    assert.equal(host.contentSizes, undefined, JSON.stringify(workArea))
  }
})

test('a pop-out already below the minimum size ignores page requests', () => {
  for (const size of [[300, 760], [680, 200]]) {
    const { host, page } = activityPopout()
    host.contentSize = size
    resizeRequest(page, { x: 0, y: 0, width: 688, height: 400 })
    assert.equal(host.contentSizes, undefined, String(size))
  }
})

test('a maximized, full-screen, minimized or closed pop-out ignores page requests, and so does its header', () => {
  for (const state of ['maximized', 'fullScreen', 'minimized']) {
    const { host, page } = activityPopout()
    host[state] = true
    assert.equal(resizeRequest(page, { x: 0, y: 0, width: 680, height: 400 }).prevented, 1, state)
    assert.equal(host.contentSizes, undefined, state)
  }
  const { host, header, page } = activityPopout()
  resizeRequest(header, { x: 0, y: 0, width: 680, height: 400 })
  assert.equal(host.contentSizes, undefined)
  assert.equal(header.listenerCount('content-bounds-updated'), 0)
  host.destroy()
  resizeRequest(page, { x: 0, y: 0, width: 680, height: 400 })
  assert.equal(host.contentSizes, undefined)
})

test('the plain fallback window keeps Electron own handling of page requests', () => {
  const { f, host } = activityPopout({ failFrame: true })
  assert.equal(host.options.titleBarStyle, undefined)
  assert.equal(host.webContents.listenerCount('content-bounds-updated'), 0)
  assert.equal(f.views.every((view) => view.webContents.listenerCount('content-bounds-updated') === 0), true)
})

// #4113: app pop-outs are children of the main Brinq window, so a click on the
// main window never hides them behind it. Never modal.
function plainPopout(f, url = `${BASE}/activity-window?activity=2`) {
  const guest = fakeContents(f.session, url)
  const result = f.opener.popup({ url, frameName: 'activity', disposition: 'new-window', features: 'popup,width=680,height=760' })
  result.createWindow({ ...result.overrideBrowserWindowOptions, show: true, webContents: guest })
  return { host: f.windows.at(-1), page: guest }
}

const UNSET_ABILITIES = ['movable', 'minimizable', 'closable', 'resizable', 'focusable', 'enabled']

test('an app pop-out, framed or plain, is a non-modal child of the main window that moves, minimizes and closes on its own', () => {
  for (const failFrame of [false, true]) {
    const f = fixture({ failFrame })
    const { host } = failFrame ? plainPopout(f) : f.openPopout()
    assert.equal(host.options.titleBarStyle, failFrame ? undefined : 'hidden')
    assert.equal(host.options.parent, f.openerWindow, `parent (failFrame ${failFrame})`)
    assert.equal(host.options.modal, false, 'the main window keeps taking input')
    for (const key of UNSET_ABILITIES) assert.equal(host.options[key], undefined, key)
    // The main window itself is never disabled or touched.
    assert.equal(f.openerWindow.parentChanges, undefined)
  }
})

test('a pop-out opened from any Brinq window is a child of the main window, not of its opener window', () => {
  for (const failFrame of [false, true]) {
    const f = fixture({ failFrame })
    const main = new f.openerWindow.constructor({})
    f.setMain(main)
    const { host } = failFrame ? plainPopout(f) : f.openPopout()
    assert.equal(host.options.parent, main)
    assert.notEqual(host.options.parent, f.openerWindow)
  }
})

test('with no shown main window (none, closed, hidden to the tray, minimized, unreadable) a pop-out opens on its own, still non-modal', () => {
  const states = {
    none: () => null,
    closed: (main) => { main.destroyed = true; return main },
    hidden: (main) => { main.hidden = true; return main },
    minimized: (main) => { main.minimized = true; return main },
  }
  for (const failFrame of [false, true]) {
    for (const [name, apply] of Object.entries(states)) {
      const f = fixture({ failFrame })
      const main = new f.openerWindow.constructor({})
      f.setMain(apply(main))
      const { host } = failFrame ? plainPopout(f) : f.openPopout()
      assert.equal('parent' in host.options, false, `${name} (failFrame ${failFrame})`)
      assert.equal(host.options.modal, false)
    }
    const f = fixture({ failFrame })
    const main = new f.openerWindow.constructor({})
    main.isVisible = () => { throw new Error('gone') }
    f.setMain(main)
    const { host } = failFrame ? plainPopout(f) : f.openPopout()
    assert.equal('parent' in host.options, false, 'unreadable')
  }
})

test('on Windows a pop-out keeps its own taskbar button (skipTaskbar false); other platforms leave it alone', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const failFrame of [false, true]) {
      const f = fixture({ platform, failFrame })
      const { host } = failFrame ? plainPopout(f) : f.openPopout()
      if (platform === 'win32') assert.equal(host.options.skipTaskbar, false, `win32 (failFrame ${failFrame})`)
      else assert.equal('skipTaskbar' in host.options, false, `${platform} (failFrame ${failFrame})`)
    }
  }
})

test('a child pop-out keeps #4095 placement and #4045 sizing', () => {
  const { f, host, page } = activityPopout()
  assert.equal(host.options.parent, f.openerWindow)
  assert.deepEqual({ x: host.options.x, y: host.options.y }, { x: 232, y: 152 })
  resizeRequest(page, { x: 196, y: 120, width: 688, height: 464 })
  assert.deepEqual(host.contentSizes, [[680, 464]])
  assert.equal(host.moves, undefined)
})

// The tab window keeps the main window (hides it to the tray) by preventing
// its close; only a quit lets it close. Registered first, as in Desktop.
function keepMainOpen(main) {
  const state = { keep: true }
  main.on('close', (event) => { if (state.keep) event.preventDefault() })
  return state
}

test('a main window that closes for good lets every pop-out go first; one hidden to the tray keeps them', () => {
  for (const failFrame of [false, true]) {
    const f = fixture({ failFrame })
    const main = f.openerWindow
    const tab = keepMainOpen(main)
    const first = failFrame ? plainPopout(f).host : f.openPopout().host
    const second = failFrame ? plainPopout(f, `${BASE}/activity-window?activity=3`).host : f.openPopout(`${BASE}/activity-window?activity=3`).host
    assert.equal(main.listenerCount('close'), 2, 'watched once')
    main.close()
    assert.equal(main.isDestroyed(), false)
    assert.equal(first.parentChanges, undefined, 'hidden to the tray: still children')
    tab.keep = false
    const atClose = []
    main.once('closed', () => atClose.push(first.getParentWindow(), second.getParentWindow()))
    main.close()
    // Electron closes a closing window's children at once, skipping their
    // unsaved-work prompts: none is left a child by then.
    assert.deepEqual(atClose, [null, null], `failFrame ${failFrame}`)
    assert.equal(first.isDestroyed(), false)
    assert.equal(second.isDestroyed(), false)
  }
})

test('Stay after the main window began closing never gives the pop-out back to it; the next main window takes it once shown', () => {
  for (const platform of ['win32', 'linux']) {
    const f = fixture({ platform, choice: 1 })
    const main = f.openerWindow
    keepMainOpen(main).keep = false
    const { host, page } = f.openPopout(`${BASE}/email/popout?id=1`)
    page.veto = true
    f.app.quitting = true
    // Electron destroys a closing window a little later.
    main.emit('close', closeEvent())
    assert.deepEqual(host.parentChanges, [null])
    host.close()
    assert.equal(f.dialogs.length, 1)
    assert.equal(host.isDestroyed(), false, 'Stay kept the draft')
    f.flush()
    host.emit('focus')
    assert.deepEqual(host.parentChanges, [null], 'never back to a closing main window')
    // The quit stopped; Desktop opens a new main window, shown once ready.
    const next = new main.constructor({})
    next.hidden = true
    f.setMain(next)
    f.popouts.adoptAll()
    assert.deepEqual(host.parentChanges, [null])
    next.hidden = false
    next.emit('show')
    assert.deepEqual(host.parentChanges, [null, next])
    assert.deepEqual(host.skipTaskbars, platform === 'win32' ? [false] : undefined)
  }
})

test('a pop-out opened while the main window was hidden or minimized becomes its child once it shows, restores or is focused, or the pop-out is', () => {
  const cases = [
    ['hidden', 'show', 'main'], ['minimized', 'restore', 'main'], ['minimized', 'focus', 'main'], ['minimized', 'focus', 'popout'],
  ]
  for (const failFrame of [false, true]) {
    for (const [state, event, who] of cases) {
      const f = fixture({ failFrame })
      const main = f.openerWindow
      main[state] = true
      const { host } = failFrame ? plainPopout(f) : f.openPopout()
      assert.equal('parent' in host.options, false)
      host.emit('focus')
      assert.equal(host.parentChanges, undefined, `not while ${state}`)
      main[state] = false
      ;(who === 'main' ? main : host).emit(event)
      assert.deepEqual(host.parentChanges, [main], `${state} → ${who} ${event} (failFrame ${failFrame})`)
      main.emit('focus')
      assert.equal(host.parentChanges.length, 1, 'once')
    }
  }
})

test('a closed pop-out is never adopted again', () => {
  const f = fixture()
  const main = f.openerWindow
  main.hidden = true
  const { host } = f.openPopout()
  host.close()
  f.flush()
  assert.equal(host.isDestroyed(), true)
  main.hidden = false
  main.emit('show')
  assert.equal(host.parentChanges, undefined)
})

test('closing a pop-out outside a quit never takes it from the main window', () => {
  const f = fixture({ choice: 1 })
  keepMainOpen(f.openerWindow)
  const { host, page } = f.openPopout(`${BASE}/email/popout?id=1`)
  page.veto = true
  host.close()
  f.flush()
  assert.equal(host.isDestroyed(), false)
  assert.equal(host.parentChanges, undefined)
  assert.equal(host.getParentWindow(), f.openerWindow)
  // Nor does hiding the main window to the tray.
  f.openerWindow.close()
  assert.equal(host.parentChanges, undefined)
})

test('the main window counts as shown from its own show and hide events, not isVisible (macOS reads an on-screen window as not visible)', () => {
  const f = fixture()
  const main = f.openerWindow
  main.hidden = true
  // Desktop starts watching a new main window before it shows.
  f.popouts.adoptAll()
  main.hidden = false
  main.emit('show')
  // Electron 44.4.5 on macOS: false for a window fully on screen.
  main.isVisible = () => false
  const { host } = f.openPopout()
  assert.equal(host.options.parent, main)
  main.emit('hide')
  const { host: second } = f.openPopout(`${BASE}/activity-window?activity=3`)
  assert.equal('parent' in second.options, false, 'hidden to the tray')
  main.emit('show')
  assert.equal(second.getParentWindow(), main)
})

// macOS (Electron 44.4.5): closing a window in a quit drops its native parent
// and children before the close can be prevented, while getParentWindow()
// still reports the old parent; and a parent set on an on-screen window is
// attached natively only once the window is shown again.
test('on macOS adoption always sets the parent again and shows a shown pop-out inactive; other platforms trust the parent', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const f = fixture({ platform })
    const main = f.openerWindow
    const { host } = f.openPopout()
    const { host: minimized } = f.openPopout(`${BASE}/activity-window?activity=3`)
    minimized.minimized = true
    main.emit('focus')
    if (platform === 'darwin') {
      assert.deepEqual(host.parentChanges, [main])
      assert.equal(host.inactiveShows, 1)
      assert.deepEqual(minimized.parentChanges, [main])
      assert.equal(minimized.inactiveShows, undefined, 'a minimized pop-out is not shown')
      minimized.minimized = false
      minimized.emit('restore')
      assert.equal(minimized.inactiveShows, 1, 'attached once restored')
    } else {
      assert.equal(host.parentChanges, undefined, platform)
      assert.equal(host.inactiveShows, undefined)
      minimized.minimized = false
      minimized.emit('restore')
      assert.equal(minimized.parentChanges, undefined)
    }
  }
})

test('Stay in a pop-out stops the quit and gives every pop-out back to the main window (macOS)', () => {
  const f = fixture({ platform: 'darwin', choice: 1 })
  const main = f.openerWindow
  keepMainOpen(main)
  const { host, page } = f.openPopout(`${BASE}/email/popout?id=1`)
  const { host: other } = f.openPopout(`${BASE}/activity-window?activity=3`)
  page.veto = true
  f.app.quitting = true
  host.close()
  assert.equal(f.app.quitting, false)
  f.flush()
  assert.deepEqual(host.parentChanges, [main])
  assert.deepEqual(other.parentChanges, [main])
  assert.equal(other.inactiveShows, 1)
})

test('on macOS the main window shown again (from the tray) re-attaches and shows its pop-outs, which hiding it ordered out', () => {
  const f = fixture({ platform: 'darwin' })
  const main = f.openerWindow
  const tab = keepMainOpen(main)
  const { host } = f.openPopout()
  main.close()
  main.emit('hide')
  assert.equal(tab.keep, true)
  assert.equal(host.inactiveShows, undefined)
  main.emit('show')
  assert.deepEqual(host.parentChanges, [main])
  assert.equal(host.inactiveShows, 1)
})

test('on macOS a pop-out opened while the main window was minimized is attached and shown once the main window is restored', () => {
  const f = fixture({ platform: 'darwin' })
  const main = f.openerWindow
  main.minimized = true
  const { host } = f.openPopout()
  assert.equal('parent' in host.options, false)
  main.minimized = false
  main.emit('restore')
  assert.deepEqual(host.parentChanges, [main])
  assert.equal(host.inactiveShows, 1)
})
