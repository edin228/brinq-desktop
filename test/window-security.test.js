const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createWindowSecurity, resolveBaseUrl, popoutWindowBounds } = require('../src/window-security')

function fixture(role = 'main', url = 'http://localhost:3004/emails', extra = {}) {
  const external = []
  const policy = createWindowSecurity({ baseUrl: 'http://localhost:3004', preloadPath: '/preload.js', openExternal: url => external.push(url), ...extra })
  const session = {
    setPermissionCheckHandler(fn) { this.check = fn },
    setPermissionRequestHandler(fn) { this.request = fn },
  }
  function windowAt(value = url) {
    const wc = new EventEmitter()
    Object.assign(wc, {
      id: 42, mainFrame: { url: value, origin: 'http://localhost:3004', parent: null, detached: false },
      session, isDestroyed: () => false, getURL: () => wc.mainFrame.url,
      setWindowOpenHandler(fn) { this.popup = fn },
    })
    const window = new EventEmitter()
    Object.assign(window, { webContents: wc, destroyed: false, isDestroyed() { return this.destroyed } })
    return window
  }
  const window = windowAt()
  policy.register(window.webContents, role, url, window)
  const wc = window.webContents
  return { policy, window, wc, event: { sender: wc, senderFrame: wc.mainFrame }, external, session, windowAt }
}

test('only live registered top documents have authority', () => {
  const f = fixture()
  assert.equal(f.policy.validateSender(f.event), true)
  for (const frame of [null, { ...f.wc.mainFrame }, { ...f.wc.mainFrame, parent: f.wc.mainFrame }]) {
    assert.equal(f.policy.validateSender({ ...f.event, senderFrame: frame }), false)
  }
  for (const url of ['https://evil.test', 'http://localhost:3004.evil.test', 'file:///tmp/x', 'about:blank', 'blob:http://localhost:3004/id', 'http://user@localhost:3004/']) {
    f.wc.mainFrame.url = url
    assert.equal(f.policy.validateSender(f.event), false, url)
  }
  f.wc.mainFrame.url = 'http://localhost:3004/emails'
  f.wc.mainFrame.origin = 'null'
  assert.equal(f.policy.validateSender(f.event), false)
  f.wc.mainFrame.origin = 'http://localhost:3004'
  f.wc.mainFrame.detached = true
  assert.equal(f.policy.validateSender(f.event), false)
  f.wc.mainFrame.detached = false
  assert.equal(f.policy.validateSender({ sender: f.windowAt().webContents, senderFrame: f.wc.mainFrame }), false)
  f.window.emit('closed')
  assert.equal(f.policy.validateSender(f.event), false)
})

test('navigation invalidates pending native actions even after returning to the same URL', () => {
  const f = fixture()
  const authorized = f.policy.captureSender(f.event)
  assert.equal(authorized(), true)
  f.wc.emit('did-start-navigation', {}, f.wc.getURL(), false, true)
  assert.equal(f.policy.validateSender(f.event), false)
  f.wc.emit('did-frame-navigate', {}, f.wc.getURL(), 200, 'OK', true)
  assert.equal(f.policy.validateSender(f.event), true)
  f.wc.emit('did-stop-loading')
  assert.equal(f.policy.validateSender(f.event), true)
  assert.equal(authorized(), false)
  f.wc.emit('destroyed')
  assert.equal(f.policy.validateSender(f.event), false)
})

test('a navigation that never commits gives the page its authority back', () => {
  // Electron 44.4.5 order for each: did-start-navigation, will-navigate, then
  // did-stop-loading with no did-frame-navigate. mailto: and tel: go to the
  // OS; the same-origin link turns into a download.
  for (const target of ['mailto:client@example.com', 'tel:+15555550123', 'http://localhost:3004/api/files/one/download']) {
    const f = fixture()
    const captured = f.policy.captureSender(f.event)
    f.wc.emit('did-start-navigation', {}, target, false, true)
    assert.equal(f.policy.validateSender(f.event), false, target)
    let prevented = false
    f.wc.emit('will-navigate', { url: target, preventDefault: () => { prevented = true } }, target)
    assert.equal(prevented, !target.startsWith('http:'), target)
    f.wc.emit('did-stop-loading')
    assert.equal(f.policy.validateSender(f.event), true, target)
    assert.equal(captured(), false, `an action begun before ${target} stays invalid`)
  }
})

test('viewer authority is limited to its exact document and role', () => {
  const f = fixture('viewer', 'http://localhost:3004/email/file-viewer?viewerId=one')
  assert.equal(f.policy.validateSender(f.event), false)
  assert.equal(f.policy.validateSender(f.event, ['viewer']), true)
  assert.equal(f.policy.validateViewerSender(f.event, { windowId: 42 }), true)
  assert.equal(f.policy.validateViewerSender(f.event, { windowId: 99 }), false)
  assert.equal(f.policy.validateViewerSender(f.event, undefined), false)
  f.wc.mainFrame.url = 'http://localhost:3004/email/file-viewer?viewerId=two'
  assert.equal(f.policy.validateSender(f.event, ['viewer']), false)
})

test('navigation allows app routes and callbacks; blocks schemes and external redirects', () => {
  for (const role of ['main', 'app', 'viewer']) {
    const f = fixture(role)
    function navigate(target, redirect = false) {
      let prevented = false
      f.wc.emit(redirect ? 'will-redirect' : 'will-navigate', { preventDefault() { prevented = true } }, target, false, true)
      return prevented
    }
    assert.equal(navigate(f.wc.getURL()), false)
    if (role !== 'viewer') assert.equal(navigate('http://localhost:3004/api/auth/callback/azure-ad'), false)
    for (const url of ['file:///tmp/test', 'javascript:alert(1)', 'data:text/html,x']) assert.equal(navigate(url), true)
    assert.deepEqual(f.external, [])
    assert.equal(navigate('https://example.com', true), true)
    assert.deepEqual(f.external, [])
    assert.equal(navigate('https://example.com'), true)
    assert.deepEqual(f.external, ['https://example.com'])
  }
})

test('email, client and form popouts are registered; print and blob windows have no native authority', () => {
  const f = fixture()
  for (const route of ['/email/popout?id=1', '/clients/abc', '/forms/xyz']) {
    const url = `http://localhost:3004${route}`
    const options = f.wc.popup({ url })
    assert.equal(options.action, 'allow')
    assert.equal(options.outlivesOpener, true, 'closing the opening tab must not discard a draft')
    assert.equal(options.overrideBrowserWindowOptions.webPreferences.sandbox, true)
    const child = f.windowAt(url)
    f.wc.emit('did-create-window', child, { url })
    assert.equal(f.policy.validateSender({ sender: child.webContents, senderFrame: child.webContents.mainFrame }), true)
  }
  for (const url of ['about:blank', 'blob:http://localhost:3004/id']) {
    const options = f.wc.popup({ url })
    assert.equal(options.action, 'allow')
    assert.equal(options.overrideBrowserWindowOptions.webPreferences.preload, '')
    assert.equal(options.outlivesOpener, false)
    const child = f.windowAt(url)
    f.wc.emit('did-create-window', child, { url })
    assert.equal(f.policy.validateSender({ sender: child.webContents, senderFrame: child.webContents.mainFrame }), false)
    assert.equal(child.webContents.popup({ url: 'http://localhost:3004/emails' }).action, 'deny')
    let blocked = false
    child.webContents.emit('will-navigate', { preventDefault() { blocked = true } }, 'http://localhost:3004/emails')
    assert.equal(blocked, true)
  }
  for (const url of ['file:///tmp/x', 'data:text/html,x', 'javascript:alert(1)', 'blob:https://evil.test/id']) assert.equal(f.wc.popup({ url }).action, 'deny')
})

test('permission check and request require the registered trusted main frame and clipboard write', () => {
  const f = fixture()
  const details = { isMainFrame: true, requestingUrl: f.wc.getURL() }
  assert.equal(f.session.check(f.wc, 'clipboard-sanitized-write', 'http://localhost:3004', details), true)
  let granted
  f.session.request(f.wc, 'clipboard-sanitized-write', value => { granted = value }, details)
  assert.equal(granted, true)
  for (const permission of ['clipboard-read', 'notifications', 'media', 'geolocation', 'unknown']) assert.equal(f.session.check(f.wc, permission, 'http://localhost:3004', details), false)
  for (const bad of [{ ...details, isMainFrame: false }, { ...details, requestingUrl: 'https://evil.test' }, {}]) assert.equal(f.session.check(f.wc, 'clipboard-sanitized-write', 'http://localhost:3004', bad), false)
  assert.equal(f.session.check(null, 'clipboard-sanitized-write', 'http://localhost:3004', details), false)
})

test('only unpackaged development accepts a loopback origin override', () => {
  for (const value of ['http://localhost:3004', 'http://127.0.0.1:3004', 'http://[::1]:3004']) {
    assert.equal(resolveBaseUrl({ isPackaged: false, env: { NODE_ENV: 'development', BRINQ_DEV_URL: value } }), value)
  }
  for (const value of ['https://evil.test', 'http://localhost.evil.test:3004', 'file:///tmp', 'http://user@localhost:3004', 'http://localhost:3004/path', 'http://localhost:3004?x=1']) {
    assert.throws(() => resolveBaseUrl({ isPackaged: false, env: { NODE_ENV: 'development', BRINQ_DEV_URL: value } }))
  }
  assert.equal(resolveBaseUrl({ isPackaged: true, env: { NODE_ENV: 'development', BRINQ_DEV_URL: 'http://localhost:3004' } }), 'https://brinq.io')
  assert.equal(resolveBaseUrl({ isPackaged: false, env: {} }), 'https://brinq.io')
})

function tabHost(available = true) {
  const calls = []
  const contents = { id: 'tab' }
  return { calls, contents, available: () => available, openTab(args) { calls.push(args); return contents } }
}

test('ordinary app link and _blank opens become tabs through the tab host', () => {
  for (const role of ['main', 'app']) {
    const f = fixture(role)
    const host = tabHost()
    f.policy.setTabHost(host)
    const url = 'http://localhost:3004/clients/42?view=policies'
    for (const [disposition, background, extra] of [
      ['background-tab', true, {}],
      ['foreground-tab', false, {}],
      ['foreground-tab', false, { frameName: '_blank', features: 'noopener,noreferrer' }],
    ]) {
      const referrer = { url: f.wc.getURL(), policy: 'default' }
      const result = f.wc.popup({ url, disposition, referrer, frameName: '', features: '', ...extra })
      assert.equal(result.action, 'allow')
      assert.equal(result.outlivesOpener, true)
      assert.equal(result.overrideBrowserWindowOptions.webPreferences.sandbox, true)
      assert.equal(result.overrideBrowserWindowOptions.webPreferences.preload, '/preload.js')
      const options = { webPreferences: { openerSandboxFlags: 8 } }
      assert.equal(result.createWindow(options), host.contents)
      const call = host.calls.at(-1)
      assert.equal(call.opener, f.wc)
      assert.equal(call.url, url)
      assert.equal(call.background, background)
      assert.equal(call.options, options)
      assert.equal(call.referrer, referrer)
    }
  }
})

test('pop-outs, posts, other dispositions and non-app openers keep windows', () => {
  const url = 'http://localhost:3004/email/1'
  const windowCases = [
    { disposition: 'new-window' }, { disposition: 'default' }, { disposition: 'other' },
    { disposition: 'foreground-tab', frameName: 'email-1' },
    { disposition: 'foreground-tab', features: 'width=1100,height=700' },
    { disposition: 'foreground-tab', features: 'popup' },
    { disposition: 'background-tab', postBody: { data: [] } },
  ]
  const f = fixture()
  const host = tabHost()
  f.policy.setTabHost(host)
  for (const details of windowCases) {
    const result = f.wc.popup({ url, frameName: '', features: '', ...details })
    assert.equal(result.action, 'allow', JSON.stringify(details))
    assert.equal(result.createWindow, undefined, JSON.stringify(details))
    assert.equal(result.overrideBrowserWindowOptions.width, 1100)
    assert.equal(result.outlivesOpener, true, JSON.stringify(details))
  }
  const unavailable = fixture()
  unavailable.policy.setTabHost(tabHost(false))
  assert.equal(unavailable.wc.popup({ url, disposition: 'background-tab' }).createWindow, undefined)
  assert.equal(fixture().wc.popup({ url, disposition: 'background-tab' }).createWindow, undefined)
  const viewer = fixture('viewer', 'http://localhost:3004/email/file-viewer?viewerId=one')
  viewer.policy.setTabHost(host)
  assert.equal(viewer.wc.popup({ url, disposition: 'background-tab' }).createWindow, undefined)
  for (const target of ['about:blank', 'blob:http://localhost:3004/id', 'https://example.com']) {
    assert.equal(f.wc.popup({ url: target, disposition: 'background-tab' }).createWindow, undefined)
  }
  assert.deepEqual(f.external, ['https://example.com'])
  assert.equal(host.calls.length, 0)
})

test('pages sharing one owner lose authority with it and add one close listener', () => {
  const f = fixture()
  const pages = Array.from({ length: 15 }, (_, index) => {
    const page = f.windowAt(`http://localhost:3004/clients/${index}`).webContents
    f.policy.register(page, 'app', undefined, f.window)
    return page
  })
  assert.equal(f.window.listenerCount('closed'), 1)
  const valid = (wc) => f.policy.validateSender({ sender: wc, senderFrame: wc.mainFrame })
  assert.equal(pages.every(valid), true)
  f.window.destroyed = true
  assert.equal(pages.some(valid), false)
  f.window.destroyed = false
  f.window.emit('closed')
  assert.equal(pages.some(valid), false)
  assert.deepEqual(f.policy.appContents(), [])
})

test('app page enumeration covers tabs and app windows, never viewers or presentations', () => {
  const f = fixture()
  const tab = f.windowAt('http://localhost:3004/clients/1').webContents
  f.policy.register(tab, 'app', undefined, f.window)
  const popout = f.windowAt('http://localhost:3004/email/1')
  f.policy.register(popout.webContents, 'app', undefined, popout)
  const viewer = f.windowAt('http://localhost:3004/email/file-viewer?viewerId=one')
  f.policy.register(viewer.webContents, 'viewer', viewer.webContents.getURL(), viewer)
  const print = f.windowAt('about:blank')
  f.policy.register(print.webContents, 'presentation', undefined, print)
  assert.deepEqual(f.policy.appContents(), [f.wc, tab, popout.webContents])
  tab.emit('did-start-navigation', {}, tab.getURL(), false, true)
  assert.deepEqual(f.policy.appContents(), [f.wc, popout.webContents])
  popout.webContents.emit('destroyed')
  assert.deepEqual(f.policy.appContents(), [f.wc])
})

test('a moved tab page keeps its document authority; it ends with its new window only', () => {
  const f = fixture('app', 'http://localhost:3004/clients/1')
  const other = f.windowAt('http://localhost:3004/clients/2')
  const started = f.policy.captureSender(f.event)
  assert.equal(f.policy.reassign(f.wc, other), true)
  // Same document: work it started stays valid.
  assert.equal(started(), true)
  assert.equal(f.policy.reassign(f.wc, other), true, 'idempotent')
  // The old window closing no longer revokes it.
  f.window.destroyed = true
  f.window.emit('closed')
  assert.equal(f.policy.validateSender(f.event), true)
  // The new one does.
  other.destroyed = true
  other.emit('closed')
  assert.equal(f.policy.validateSender(f.event), false)
  assert.equal(started(), false)
})

test('only registered app pages can be reassigned, and only to a live window', () => {
  const viewer = fixture('viewer', 'http://localhost:3004/viewer/1')
  assert.equal(viewer.policy.reassign(viewer.wc, viewer.windowAt()), false)
  const app = fixture('app', 'http://localhost:3004/clients/1')
  const gone = app.windowAt()
  gone.destroyed = true
  assert.equal(app.policy.reassign(app.wc, gone), false)
  assert.equal(app.policy.reassign(app.windowAt().webContents, app.windowAt()), false, 'never registered')
  assert.equal(app.policy.validateSender(app.event), true)
})

test('while Brinq quits, a page cannot open a tab: refused before Electron prepares a page', () => {
  const f = fixture('app')
  const host = tabHost()
  let quitting = true
  host.quitting = () => quitting
  f.policy.setTabHost(host)
  const open = { url: 'http://localhost:3004/clients/42', disposition: 'foreground-tab', referrer: { url: f.wc.getURL(), policy: 'default' }, frameName: '', features: '' }
  assert.deepEqual(f.wc.popup(open), { action: 'deny' })
  assert.equal(host.calls.length, 0)
  // A named pop-out is not a tab: it keeps its own window, as before.
  assert.equal(f.wc.popup({ ...open, frameName: 'email-1', features: 'width=900' }).action, 'allow')
  quitting = false
  assert.equal(f.wc.popup(open).action, 'allow')
})

function stubScreen(displays) {
  const areaOverlap = (a, b) =>
    Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
    Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  const calls = []
  return {
    calls,
    getDisplayMatching(rect) {
      calls.push(rect)
      let best = displays[0]
      let bestOverlap = -1
      for (const display of displays) {
        const overlap = areaOverlap(rect, display.bounds || display.workArea)
        if (overlap > bestOverlap) { best = display; bestOverlap = overlap }
      }
      return best
    },
    getAllDisplays: () => displays,
    getDisplayNearestPoint(point) {
      const distance = ({ x, y, width, height }) =>
        Math.hypot(Math.max(x - point.x, 0, point.x - (x + width)), Math.max(y - point.y, 0, point.y - (y + height)))
      return displays.reduce((best, display) =>
        distance(display.bounds || display.workArea) < distance(best.bounds || best.workArea) ? display : best)
    },
  }
}

test('pop-out bounds center on the opener display, pick the display with most overlap, clamp small workAreas, and fall back when no opener', () => {
  const screen = stubScreen([
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 3840, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 0, y: 1080, width: 800, height: 600 } },
    { workArea: { x: 800, y: 1080, width: 900, height: 1200 } },
  ])
  const win = (bounds, destroyed = false) => ({ getBounds: () => bounds, isDestroyed: () => destroyed })

  // Opener on secondary display (screen 3) -> centered there.
  assert.deepEqual(
    popoutWindowBounds(win({ x: 3900, y: 50, width: 1200, height: 800 }), screen),
    { x: 4250, y: 170, width: 1100, height: 700 },
  )
  // Negative-coordinate secondary display (left of primary).
  assert.deepEqual(
    popoutWindowBounds(win({ x: -1800, y: 100, width: 1200, height: 800 }), screen),
    { x: -1510, y: 170, width: 1100, height: 700 },
  )
  // Opener straddling primary and screen 2, mostly on screen 2 -> centered on screen 2.
  assert.deepEqual(
    popoutWindowBounds(win({ x: 1720, y: 100, width: 1200, height: 800 }), screen),
    { x: 2330, y: 170, width: 1100, height: 700 },
  )
  // Small workArea (both dimensions smaller than 1100x700) -> clamped to workArea.
  assert.deepEqual(
    popoutWindowBounds(win({ x: 50, y: 1100, width: 700, height: 500 }), screen),
    { x: 0, y: 1080, width: 800, height: 600 },
  )
  // Portrait small workArea (narrower than 1100, taller than 700) -> width clamped, height centered.
  assert.deepEqual(
    popoutWindowBounds(win({ x: 820, y: 1100, width: 800, height: 900 }), screen),
    { x: 800, y: 1330, width: 900, height: 700 },
  )
  // No opener or destroyed opener -> default size with no x/y.
  for (const opener of [null, undefined, win({ x: 3900, y: 50, width: 1200, height: 800 }, true)]) {
    const fallback = popoutWindowBounds(opener, screen)
    assert.deepEqual(fallback, { width: 1100, height: 700 })
    assert.equal('x' in fallback, false)
    assert.equal('y' in fallback, false)
  }
})

test('setWindowOpenHandler places framed and plain pop-outs on the opener display, including WebContentsView tabs and reassigned tabs', () => {
  const screen = stubScreen([
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 3840, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 0, y: 1080, width: 800, height: 600 } },
  ])

  // 1. Plain window resolved via BrowserWindow.fromWebContents (when owner lacks getBounds).
  const openerRect = { x: 3900, y: 40, width: 1200, height: 800 }
  let fromWcWindow = { getBounds: () => openerRect, isDestroyed: () => false }
  const BrowserWindow = { fromWebContents: (wc) => (wc === f.wc ? fromWcWindow : null) }
  const f = fixture('main', 'http://localhost:3004/emails', { BrowserWindow, screen })
  const url = 'http://localhost:3004/activity-window?id=1'

  // Plain pop-out path (no popoutHost).
  const plain = f.wc.popup({ url, frameName: 'brinq-activity-1', features: 'popup,width=840,height=860', disposition: 'new-window' })
  assert.equal(plain.action, 'allow')
  assert.equal(plain.outlivesOpener, true)
  assert.equal(plain.overrideBrowserWindowOptions.x, 4380)
  assert.equal(plain.overrideBrowserWindowOptions.y, 90)
  assert.equal(plain.overrideBrowserWindowOptions.width, 840)
  assert.equal(plain.overrideBrowserWindowOptions.height, 860)
  assert.equal(plain.overrideBrowserWindowOptions.autoHideMenuBar, true)
  assert.equal(plain.overrideBrowserWindowOptions.webPreferences.sandbox, true)

  // Framed pop-out path (with popoutHost).
  f.policy.setPopoutHost({ open: () => ({ contents: f.windowAt(url).webContents, window: f.windowAt(url) }), openPlain: () => {} })
  const framed = f.wc.popup({ url, frameName: 'brinq-activity-2', features: 'popup,width=840,height=860', disposition: 'new-window' })
  assert.equal(framed.action, 'allow')
  assert.equal(framed.outlivesOpener, true)
  assert.equal(framed.overrideBrowserWindowOptions.x, 4380)
  assert.equal(framed.overrideBrowserWindowOptions.y, 90)
  assert.equal(framed.overrideBrowserWindowOptions.width, 840)
  assert.equal(framed.overrideBrowserWindowOptions.height, 860)

  // No opener window -> requested size with no x/y.
  fromWcWindow = null
  const noOpener = f.wc.popup({ url, frameName: 'brinq-activity-3', features: 'popup,width=840,height=860', disposition: 'new-window' })
  assert.equal(noOpener.overrideBrowserWindowOptions.width, 840)
  assert.equal(noOpener.overrideBrowserWindowOptions.height, 860)
  // Cleared, not left out: Electron would otherwise apply its own left/top.
  assert.equal('x' in noOpener.overrideBrowserWindowOptions && noOpener.overrideBrowserWindowOptions.x, undefined)
  assert.equal('y' in noOpener.overrideBrowserWindowOptions && noOpener.overrideBrowserWindowOptions.y, undefined)

  // 2. WebContentsView tab (BrowserWindow.fromWebContents returns null): uses
  //    registered owner window, and follows reassign to another display.
  const tabFixture = fixture('app', 'http://localhost:3004/clients/1', {
    BrowserWindow: { fromWebContents: () => null },
    screen,
  })
  tabFixture.window.getBounds = () => ({ x: 3900, y: 40, width: 1200, height: 800 })
  const onScreen3 = tabFixture.wc.popup({ url, frameName: 'activity', features: 'popup', disposition: 'new-window' })
  assert.equal(onScreen3.overrideBrowserWindowOptions.x, 4250)
  assert.equal(onScreen3.overrideBrowserWindowOptions.y, 170)

  const smallScreenWindow = tabFixture.windowAt('http://localhost:3004/clients/1')
  smallScreenWindow.getBounds = () => ({ x: 20, y: 1100, width: 700, height: 500 })
  assert.equal(tabFixture.policy.reassign(tabFixture.wc, smallScreenWindow), true)
  const onSmall = tabFixture.wc.popup({ url, frameName: 'activity', features: 'popup', disposition: 'new-window' })
  assert.equal(onSmall.overrideBrowserWindowOptions.x, 0)
  assert.equal(onSmall.overrideBrowserWindowOptions.y, 1080)
  assert.equal(onSmall.overrideBrowserWindowOptions.width, 800)
  assert.equal(onSmall.overrideBrowserWindowOptions.height, 600)
})

test('setWindowOpenHandler honours requested pop-out size, clamps oversized requests, and falls back for missing, invalid or tiny values', () => {
  const screen = stubScreen([
    { workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 1920, y: 0, width: 1920, height: 1040 } },
    { workArea: { x: 0, y: 1080, width: 800, height: 600 } },
  ])
  const url = 'http://localhost:3004/activity-window?new=1'
  const openerWindow = { getBounds: () => ({ x: 2000, y: 40, width: 1200, height: 800 }), isDestroyed: () => false }
  const BrowserWindow = { fromWebContents: () => openerWindow }

  for (const withHost of [false, true]) {
    const f = fixture('main', 'http://localhost:3004/emails', { BrowserWindow, screen })
    if (withHost) {
      f.policy.setPopoutHost({ open: () => ({ contents: f.windowAt(url).webContents, window: f.windowAt(url) }), openPlain: () => {} })
    }
    const open = (features) => f.wc.popup({ url, frameName: 'brinq-activity', features, disposition: 'new-window' }).overrideBrowserWindowOptions

    // Requested size (620x900) centered on opener's display (1920,0 1920x1040).
    const sized = open('width=620,height=900')
    assert.equal(sized.x, 2570)
    assert.equal(sized.y, 70)
    assert.equal(sized.width, 620)
    assert.equal(sized.height, 900)

    // Case-insensitive, whitespace-padded, minimum boundary, and single-axis requests.
    const spaced = open('popup, WIDTH = 620 , HEIGHT = 900 ')
    assert.equal(spaced.width, 620)
    assert.equal(spaced.height, 900)

    const minSize = open('width=320,height=240')
    assert.equal(minSize.x, 2720)
    assert.equal(minSize.y, 400)
    assert.equal(minSize.width, 320)
    assert.equal(minSize.height, 240)

    const widthOnly = open('width=620')
    assert.equal(widthOnly.width, 620)
    assert.equal(widthOnly.height, 700)

    const heightOnly = open('height=900')
    assert.equal(heightOnly.width, 1100)
    assert.equal(heightOnly.height, 900)

    const oneTiny = open('width=620,height=100')
    assert.equal(oneTiny.width, 620)
    assert.equal(oneTiny.height, 700)

    // Oversized request is clamped to the opener display's workArea.
    const oversized = open('width=4000,height=3000')
    assert.equal(oversized.x, 1920)
    assert.equal(oversized.y, 0)
    assert.equal(oversized.width, 1920)
    assert.equal(oversized.height, 1040)

    // Missing, invalid, or tiny values fall back to 1100x700 centered on the opener display.
    for (const features of [
      undefined,
      '',
      'popup',
      'width=319,height=239',
      'width=100,height=100',
      'width=0,height=-500',
      'width=abc,height=NaN',
      'width=620.5,height=900px',
      'width=1e3,height=99999999999999999999',
      'width=620=extra,height=',
    ]) {
      const fallback = open(features)
      assert.equal(fallback.x, 2330, String(features))
      assert.equal(fallback.y, 170, String(features))
      assert.equal(fallback.width, 1100, String(features))
      assert.equal(fallback.height, 700, String(features))
    }
  }

  // Tall request on a smaller workArea clamps only the oversized axis.
  const smallOpener = { getBounds: () => ({ x: 20, y: 1100, width: 700, height: 500 }), isDestroyed: () => false }
  const smallFixture = fixture('main', 'http://localhost:3004/emails', {
    BrowserWindow: { fromWebContents: () => smallOpener },
    screen,
  })
  const clamped = smallFixture.wc.popup({ url, frameName: 'brinq-activity', features: 'width=620,height=900', disposition: 'new-window' }).overrideBrowserWindowOptions
  assert.equal(clamped.x, 90)
  assert.equal(clamped.y, 1080)
  assert.equal(clamped.width, 620)
  assert.equal(clamped.height, 600)
})

// #4095: the web cascades activity pop-outs with left/top (brinq-mono #4088).
const CASCADE_DISPLAYS = [
  { bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
  { bounds: { x: 1920, y: 0, width: 1366, height: 768 }, workArea: { x: 1920, y: 0, width: 1366, height: 728 } },
  { bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, workArea: { x: -1920, y: 0, width: 1920, height: 1040 } },
]

test('pop-out bounds honour left/top, clamped so the whole window sits in the work area of the display holding that point', () => {
  const screen = stubScreen(CASCADE_DISPLAYS)
  const opener = { getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }), isDestroyed: () => false }
  const at = (left, top, size = { width: 680, height: 760 }) => popoutWindowBounds(opener, screen, { ...size, left, top })

  // On the opener's display: the position is used as given.
  assert.deepEqual(at(232, 152), { x: 232, y: 152, width: 680, height: 760 })
  // Right and bottom edges: pulled back so the whole window fits.
  assert.deepEqual(at(1500, 100), { x: 1240, y: 100, width: 680, height: 760 })
  assert.deepEqual(at(100, 500), { x: 100, y: 280, width: 680, height: 760 })
  // A point in the taskbar (inside the display, outside its work area).
  assert.deepEqual(at(100, 1060), { x: 100, y: 280, width: 680, height: 760 })
  // A point no display holds: the opener's display, clamped.
  assert.deepEqual(at(9000, 9000), { x: 1240, y: 280, width: 680, height: 760 })
  assert.deepEqual(at(-9000, -9000), { x: 0, y: 0, width: 680, height: 760 })
  // Another display: placed there, with the size fitted to its smaller work area.
  assert.deepEqual(at(2000, 100), { x: 2000, y: 0, width: 680, height: 728 })
  assert.deepEqual(at(3200, 300), { x: 2606, y: 0, width: 680, height: 728 })
  // A display left of the primary one (negative coordinates).
  assert.deepEqual(at(-1800, 50), { x: -1800, y: 50, width: 680, height: 760 })
  assert.deepEqual(at(-100, 50), { x: -680, y: 50, width: 680, height: 760 })
  // An oversized window: the size fits first, then the position.
  assert.deepEqual(at(10, 10, { width: 4000, height: 3000 }), { x: 0, y: 0, width: 1920, height: 1040 })
  // Without a position (or half of one): centred on the opener's display, as before.
  const centred = { x: 620, y: 140, width: 680, height: 760 }
  assert.deepEqual(popoutWindowBounds(opener, screen, { width: 680, height: 760 }), centred)
  assert.deepEqual(popoutWindowBounds(opener, screen, { width: 680, height: 760, left: 232 }), centred)
  assert.deepEqual(popoutWindowBounds(opener, screen, { width: 680, height: 760, top: 152 }), centred)
})

test('pop-out bounds with left/top and no opener still clamp: the display holding the point, else the nearest one', () => {
  const screen = stubScreen(CASCADE_DISPLAYS)
  for (const opener of [null, { getBounds: () => ({ x: 0, y: 0, width: 10, height: 10 }), isDestroyed: () => true }]) {
    assert.deepEqual(popoutWindowBounds(opener, screen, { width: 680, height: 760, left: 2000, top: 100 }),
      { x: 2000, y: 0, width: 680, height: 728 })
    assert.deepEqual(popoutWindowBounds(opener, screen, { width: 680, height: 760, left: 9000, top: 100 }),
      { x: 2606, y: 0, width: 680, height: 728 })
    assert.deepEqual(popoutWindowBounds(opener, screen, { width: 680, height: 760, left: -9000, top: 100 }),
      { x: -1920, y: 100, width: 680, height: 760 })
    // No position and no opener: the size only, as before.
    assert.deepEqual(popoutWindowBounds(opener, screen, { width: 680, height: 760 }), { width: 680, height: 760 })
  }
  // No screen at all: the size, and the position cleared so Electron cannot apply it raw.
  const unplaced = popoutWindowBounds(null, undefined, { width: 680, height: 760, left: 232, top: 152 })
  assert.deepEqual(unplaced, { width: 680, height: 760, x: undefined, y: undefined })
  // As Electron merges the parsed features with the override (guest-window-manager.ts).
  const merged = { x: 232, y: 152, width: 680, height: 760, ...unplaced }
  assert.equal(merged.x, undefined)
  assert.equal(merged.y, undefined)
})

test('pop-out bounds try each display lookup on its own: one that throws or finds no work area leaves the next', () => {
  const [primary, side] = CASCADE_DISPLAYS
  const opener = { getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }), isDestroyed: () => false }
  const request = { width: 680, height: 760, left: 9000, top: 9000 }
  const throwing = () => { throw new Error('display lookup failed') }
  // getAllDisplays throws: the opener's display still places the window.
  assert.deepEqual(popoutWindowBounds(opener, { ...stubScreen(CASCADE_DISPLAYS), getAllDisplays: throwing }, request),
    { x: 1240, y: 280, width: 680, height: 760 })
  // A stale opener whose getBounds throws: the nearest display.
  const stale = { getBounds: throwing, isDestroyed: () => false }
  assert.deepEqual(popoutWindowBounds(stale, stubScreen(CASCADE_DISPLAYS), request), { x: 2606, y: 0, width: 680, height: 728 })
  // The display holding the point has an empty work area: the opener's display.
  const empty = stubScreen([{ ...side, workArea: { x: 1920, y: 0, width: 0, height: 0 } }, primary])
  empty.getDisplayMatching = () => primary
  assert.deepEqual(popoutWindowBounds(opener, empty, { ...request, left: 2000, top: 100 }), { x: 1240, y: 100, width: 680, height: 760 })
  // Every lookup fails: the position is cleared, never left to Electron.
  const broken = { getAllDisplays: throwing, getDisplayMatching: throwing, getDisplayNearestPoint: throwing }
  assert.deepEqual(popoutWindowBounds(opener, broken, request), { width: 680, height: 760, x: undefined, y: undefined })
  // Without a position nothing changes: the size only, with no x/y keys.
  const plain = popoutWindowBounds(opener, broken, { width: 680, height: 760 })
  assert.deepEqual(plain, { width: 680, height: 760 })
  assert.equal('x' in plain, false)
})

test('setWindowOpenHandler carries the cascade position into framed and plain pop-outs, and ignores invalid or half positions', () => {
  const screen = stubScreen(CASCADE_DISPLAYS)
  const url = 'http://localhost:3004/activity-window?activity=1'
  let openerWindow = { getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }), isDestroyed: () => false }
  const BrowserWindow = { fromWebContents: () => openerWindow }

  for (const withHost of [false, true]) {
    openerWindow = { getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }), isDestroyed: () => false }
    const f = fixture('main', 'http://localhost:3004/emails', { BrowserWindow, screen })
    if (withHost) {
      f.policy.setPopoutHost({ open: () => ({ contents: f.windowAt(url).webContents, window: f.windowAt(url) }), openPlain: () => {} })
    }
    let n = 0
    const open = (features) => f.wc.popup({ url, frameName: `brinq-activity-${++n}`, features, disposition: 'new-window' }).overrideBrowserWindowOptions
    const place = (features) => { const o = open(features); return { x: o.x, y: o.y, width: o.width, height: o.height } }

    // The #4088 strings: the first pop-out has no position, the next steps on from it.
    assert.deepEqual(place('popup,width=680,height=760'), { x: 620, y: 140, width: 680, height: 760 })
    assert.deepEqual(place('popup,width=680,height=760,left=652,top=172'), { x: 652, y: 172, width: 680, height: 760 })
    assert.deepEqual(place('popup, WIDTH = 680 , HEIGHT = 760 , LEFT = -1800 , TOP = 50 '), { x: -1800, y: 50, width: 680, height: 760 })
    assert.deepEqual(place('popup,width=680,height=760,left=1500,top=900'), { x: 1240, y: 280, width: 680, height: 760 })
    assert.deepEqual(place('popup,width=680,height=760,left=2000,top=100'), { x: 2000, y: 0, width: 680, height: 728 })

    // Invalid values, or only one of the two, centre as before.
    for (const position of [
      'left=232', 'top=152', 'left=1e3,top=5', 'left=1.5,top=5', 'left=abc,top=5', 'left=+-5,top=5',
      'left=,top=5', 'left=5,top=-', 'left=99999999999999999999,top=5', 'left=5px,top=5', 'left=5=6,top=5',
      // Beyond the 32-bit range Electron converts screen points to.
      'left=3000000000,top=100', 'left=100,top=-2147483649',
    ]) {
      assert.deepEqual(place(`popup,width=680,height=760,${position}`), { x: 620, y: 140, width: 680, height: 760 }, position)
    }
    // An explicit sign is a plain integer too.
    assert.deepEqual(place('popup,width=680,height=760,left=+652,top=+172'), { x: 652, y: 172, width: 680, height: 760 })
    // A position with no size keeps the default size.
    assert.deepEqual(place('left=232,top=152'), { x: 232, y: 152, width: 1100, height: 700 })

    // No opener window: Electron would otherwise apply the raw left/top itself,
    // so the override always carries a clamped position.
    openerWindow = null
    const leaked = open('popup,width=680,height=760,left=9000,top=9000')
    assert.equal(leaked.x, 2606)
    assert.equal(leaked.y, 0)
    assert.equal(leaked.width, 680)
    assert.equal(leaked.height, 728)
  }
})

test('setWindowOpenHandler never leaves Electron a position or native size of its own, whatever the features say', () => {
  const url = 'http://localhost:3004/activity-window?activity=1'
  const broken = { getAllDisplays: () => { throw new Error('x') }, getDisplayMatching: () => { throw new Error('x') }, getDisplayNearestPoint: () => { throw new Error('x') } }
  const opener = { getBounds: () => ({ x: 100, y: 100, width: 1200, height: 800 }), isDestroyed: () => false }
  for (const withHost of [false, true]) {
    for (const screen of [broken, stubScreen(CASCADE_DISPLAYS)]) {
      const f = fixture('main', 'http://localhost:3004/emails', { BrowserWindow: { fromWebContents: () => opener }, screen })
      if (withHost) {
        f.policy.setPopoutHost({ open: () => ({ contents: f.windowAt(url).webContents, window: f.windowAt(url) }), openPlain: () => {} })
      }
      let n = 0
      for (const features of ['popup,width=680,height=760,left=9000px,top=152', 'popup,width=680,innerWidth=1000,innerHeight=900,left=1240,top=100', 'popup']) {
        const override = f.wc.popup({ url, frameName: `brinq-activity-${++n}`, features, disposition: 'new-window' }).overrideBrowserWindowOptions
        for (const key of ['x', 'y', 'innerWidth', 'innerHeight']) {
          assert.ok(key in override, `${key} for ${features}`)
          if (key.startsWith('inner') || screen === broken) assert.equal(override[key], undefined, `${key} for ${features}`)
        }
      }
    }
  }
})
