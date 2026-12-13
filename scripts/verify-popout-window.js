#!/usr/bin/env node
// Verifies app pop-out windows (popout-window.js) against real Electron.
//
//   npx electron scripts/verify-popout-window.js [--no-sandbox]
//
// Uses the production window security, pop-out frame, unload guard, header
// page and preloads with synthetic pages on an ephemeral loopback server. It
// never signs in, writes files or contacts the update feed. The unsaved-work
// prompt is answered by a stand-in dialog. Checks that need real pointer
// input (double-click on the header, Shift+click) run only when XDOTOOL
// names an xdotool binary for the current display. Exits 1 on any failure.
const http = require('http')
const path = require('path')
const { execFileSync } = require('child_process')
const { pathToFileURL } = require('url')
const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron')

const ROOT = path.join(__dirname, '..')
const { createWindowSecurity } = require(path.join(ROOT, 'src/window-security'))
const { createPopoutWindows } = require(path.join(ROOT, 'src/popout-window'))
const { guardWindowUnload } = require(path.join(ROOT, 'src/unload-guard'))

const results = []
const check = (name, ok, detail = '') => {
  results.push(ok)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { try { if (await fn()) return true } catch {} await wait(50) }
  return false
}
const XDOTOOL = process.env.XDOTOOL
const xdo = (...args) => execFileSync(XDOTOOL, args.map(String))
// A click inside a page, so it has the user activation beforeunload needs.
async function gesture(contents) {
  for (const type of ['mouseDown', 'mouseUp']) contents.sendInputEvent({ type, x: 20, y: 20, button: 'left', clickCount: 1 })
  await wait(150)
}

const page = (title, theme, body, script = '') => `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:0;font:14px sans-serif}</style></head><body>${body}<script>${script}</script></body></html>`
const seen = []
const ROUTES = {
  '/linkhome': () => page('Brinq | Links', 'dark', '<a id=l href="/clients/demo" style="display:block;width:300px;height:80px;background:#88f">client</a>'),
  '/clients/demo': () => page('Demo client · Brinq', 'dark', '<h1>Client</h1>'),
  '/home': () => page('Brinq | Home', 'dark', '<button id=b>open</button>'),
  '/activity': () => page('Activity · Brinq', 'dark', '<h1>Activity</h1>'),
  '/activity2': () => page('Activity 2 · Brinq', 'dark', '<h1>Activity 2</h1>'),
  '/draft': () => page('Draft · Brinq', 'light', '<textarea>unsaved</textarea>',
    "addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })"),
}

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => {
    const route = ROUTES[new URL(req.url, 'http://x').pathname]
    seen.push({ path: new URL(req.url, 'http://x').pathname, site: req.headers['sec-fetch-site'], user: req.headers['sec-fetch-user'] })
    res.writeHead(route ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' })
    res.end(route ? route() : 'no')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const security = createWindowSecurity({ baseUrl: base, preloadPath: path.join(ROOT, 'src/preload.js'), openExternal: () => {} })
  let choice = 1
  const prompts = []
  // `afterAnswer`: runs once, on the next turn after a prompt is answered.
  let afterAnswer = null
  const dialog = { showMessageBoxSync: (owner, options) => {
    prompts.push(owner)
    if (afterAnswer) { const next = afterAnswer; afterAnswer = null; setImmediate(next) }
    return choice
  } }
  let stays = 0
  const popouts = createPopoutWindows({
    electron: { BrowserWindow, WebContentsView },
    headerPreloadPath: path.join(ROOT, 'src/popout-preload.js'),
    headerUrl: pathToFileURL(path.join(ROOT, 'src/shell/popout.html')).href,
    theme: () => 'light',
    // As main.js wires it.
    guardUnload: (contents, window, stayed) => guardWindowUnload({ window, contents, dialog, onStay: () => { stayed(); stays++; app.isQuitting = false } }),
    isQuitting: () => !!app.isQuitting,
    requestQuit: () => app.quit(),
  })
  security.setPopoutHost(popouts)
  ipcMain.on('theme-changed', (event, value) => { if (security.validateSender(event)) popouts.reportTheme(event.sender, value) })

  const opener = new BrowserWindow({ width: 600, height: 400, x: 0, y: 0, webPreferences: { preload: path.join(ROOT, 'src/preload.js'), sandbox: true, contextIsolation: true } })
  security.register(opener.webContents, 'main', undefined, opener)
  await opener.loadURL(`${base}/home`)
  const run = (js) => opener.webContents.executeJavaScript(js, true)
  const hosts = () => BrowserWindow.getAllWindows().filter((w) => w !== opener && popouts.pageFor(w))
  // Every window, framed or not, by id: reuse must not open any window.
  const allIds = () => BrowserWindow.getAllWindows().map((w) => w.id).sort().join(',')

  // 1. A named script open gets the frame; the page is registered as 'app'.
  await run(`window.open('/activity', 'activity-demo', 'width=900,height=700'); 1`)
  await until(() => hosts().length === 1 && popouts.pageFor(hosts()[0]).getURL().endsWith('/activity'))
  const host = hosts()[0]
  const pageWc = popouts.pageFor(host)
  await until(() => !pageWc.isLoading())
  check('pop-out window opened with header and page views', host.contentView.children.length === 2)
  check('the window\'s own page stays empty', host.webContents.getURL() === '')
  check('page registered with role app', security.validateSender({ sender: pageWc, senderFrame: pageWc.mainFrame }, ['app']))
  check('page is not main', !security.validateSender({ sender: pageWc, senderFrame: pageWc.mainFrame }, ['main']))
  check('page has the app preload bridge, isolated', await pageWc.executeJavaScript('typeof window.electronAPI === "object" && typeof window.require === "undefined" && typeof window.process === "undefined"'))
  const header = host.contentView.children[0].webContents
  await until(() => !header.isLoading())
  check('header page has no app bridge', await header.executeJavaScript('Object.keys(window).filter((k) => /electron|brinq/i.test(k)).join(",")') === 'brinqPopout')
  check('header not registered', !security.validateSender({ sender: header, senderFrame: header.mainFrame }, ['main', 'app', 'viewer', 'presentation']))
  check('header shows the page title', await until(async () => (await header.executeJavaScript('document.querySelector(".popout-title").textContent')) === 'Activity'))
  check('window title is the page title', host.getTitle() === 'Activity · Brinq', host.getTitle())
  check('page follows its theme report (dark)', await until(() => popouts.themeOf(host) === 'dark'))
  check('header painted dark', await until(async () => (await header.executeJavaScript('document.documentElement.dataset.theme')) === 'dark'))

  // 2. The same name again reaches the same page: no new window.
  const ids2 = allIds()
  await run(`window.open('/activity2', 'activity-demo', 'width=900,height=700'); 1`)
  await until(() => pageWc.getURL().endsWith('/activity2'))
  await wait(400)
  check('same-name open reuses the pop-out page, no window of any kind opens', allIds() === ids2 && pageWc.getURL().endsWith('/activity2'))
  check('reused page still registered', await until(() => security.validateSender({ sender: pageWc, senderFrame: pageWc.mainFrame }, ['app'])))
  check('header follows the new title', await until(async () => (await header.executeJavaScript('document.querySelector(".popout-title").textContent')) === 'Activity 2'))

  // 3. Live theme change in the page.
  await pageWc.executeJavaScript(`document.documentElement.className = 'light'; 1`)
  check('live theme change reaches the frame', await until(() => popouts.themeOf(host) === 'light'))
  check('header repainted light', await until(async () => (await header.executeJavaScript('document.documentElement.dataset.theme')) === 'light'))

  // 4. Double-click the header (real X input): the window maximizes and the page fills it.
  if (XDOTOOL) {
  host.focus()
  await wait(300)
  const content = host.getContentBounds()
  xdo('mousemove', content.x + 400, content.y + 20, 'click', '--repeat', '2', '--delay', '80', '1')
  check('double-click on the header maximizes', await until(() => host.isMaximized()))
  await wait(800)
  const [cw, ch] = host.getContentSize()
  const pb = host.contentView.children[1].getBounds()
  const inner = await pageWc.executeJavaScript('[innerWidth, innerHeight]')
  check('page view fills the maximized window', pb.width === cw && pb.height === ch - 40 && pb.y === 40, `content ${cw}x${ch} view ${JSON.stringify(pb)} inner ${inner}`)
  check('page lays out at the new size', inner[0] === cw && inner[1] === ch - 40, `inner ${inner}`)
  xdo('mousemove', 400, 20, 'click', '--repeat', '2', '--delay', '80', '1')
  check('double-click again restores', await until(() => !host.isMaximized()))
  } else console.log('SKIP header double-click (XDOTOOL not set)')

  // 5. Activation gives keyboard focus back to the page.
  opener.focus()
  await wait(300)
  host.focus()
  check('activation focuses the page', await until(() => pageWc.isFocused()))

  // 6. Closing the opener never closes the pop-out (outlivesOpener).
  const opener2 = new BrowserWindow({ width: 500, height: 300, x: 700, y: 0, webPreferences: { preload: path.join(ROOT, 'src/preload.js'), sandbox: true, contextIsolation: true } })
  security.register(opener2.webContents, 'app', undefined, opener2)
  await opener2.loadURL(`${base}/home`)
  await opener2.webContents.executeJavaScript(`window.open('/draft', 'draft-1', 'width=800,height=600'); 1`, true)
  await until(() => hosts().length === 2)
  const draftHost = hosts().find((w) => w !== host)
  const draft = popouts.pageFor(draftHost)
  await until(() => !draft.isLoading() && draft.getURL().endsWith('/draft'))
  // Chromium runs beforeunload only after the page saw a user gesture.
  await gesture(draft)
  opener2.destroy()
  await wait(800)
  check('closing the opener keeps the draft pop-out', !draftHost.isDestroyed() && !draft.isDestroyed())
  check('draft page keeps its authority', security.validateSender({ sender: draft, senderFrame: draft.mainFrame }, ['app']))

  // 7. The window's close reaches the unsaved-work prompt; Stay keeps it.
  choice = 1
  draftHost.close()
  await until(() => prompts.length === 1)
  await wait(400)
  check('window close asks about unsaved work, on the pop-out window', prompts.length === 1 && prompts[0] === draftHost)
  check('Stay keeps window and page', !draftHost.isDestroyed() && !draft.isDestroyed() && stays === 1)

  // 8. Quit: the prompt runs; Stay stops the quit.
  app.isQuitting = true
  let quitEvents = 0
  const onWillQuit = (event) => { quitEvents++; event.preventDefault() }
  app.on('will-quit', onWillQuit)
  app.quit()
  await until(() => prompts.length === 2)
  await wait(500)
  check('quit asks about unsaved work', prompts.length === 2)
  check('Stay stops the quit', !draftHost.isDestroyed() && quitEvents === 0 && !app.isQuitting)
  app.removeListener('will-quit', onWillQuit)

  // 8b. Same-name reuse of a pop-out holding a draft: the replacing
  // navigation asks first; Stay keeps the draft, Leave navigates the same page.
  // Step 8's quit closed the plain opener window: a new opener page.
  const opener3 = new BrowserWindow({ width: 500, height: 300, x: 0, y: 500, webPreferences: { preload: path.join(ROOT, 'src/preload.js'), sandbox: true, contextIsolation: true } })
  security.register(opener3.webContents, 'main', undefined, opener3)
  await opener3.loadURL(`${base}/home`)
  const run3 = (js) => opener3.webContents.executeJavaScript(js, true)
  const known = new Set(hosts())
  await run3(`window.open('/draft', 'draft-2', 'width=800,height=600'); 1`)
  await until(() => hosts().some((w) => !known.has(w)))
  const d2Host = hosts().find((w) => !known.has(w))
  const count = hosts().length
  const d2 = popouts.pageFor(d2Host)
  await until(() => !d2.isLoading() && d2.getURL().endsWith('/draft'))
  await gesture(d2)
  choice = 1
  let before = prompts.length
  const ids8 = allIds()
  await run3(`window.open('/activity2', 'draft-2'); 1`)
  await until(() => prompts.length === before + 1); await wait(500)
  check('same-name open over a draft asks first', prompts.length === before + 1 && prompts.at(-1) === d2Host)
  check('Stay keeps the draft in the same window', d2.getURL().endsWith('/draft') && hosts().length === count && allIds() === ids8, `url ${d2.getURL()} hosts ${hosts().map((w) => popouts.pageFor(w).getURL()).join(' ')}`)
  check('kept draft keeps its authority', await until(() => security.validateSender({ sender: d2, senderFrame: d2.mainFrame }, ['app'])))
  // 8c. Closed again right after Stay: the close waits out Chromium's
  // settle time instead of being dropped.
  before = prompts.length
  choice = 1
  afterAnswer = () => { choice = 0; d2Host.close() }
  d2Host.close()
  check('a close right after Stay still closes the window', await until(() => d2Host.isDestroyed(), 3000), `prompts ${prompts.length - before}`)
  // 8d. The same name after the window closed builds a new, guarded window,
  // and no other window of any kind.
  await until(() => d2Host.isDestroyed())
  const before8d = new Set(BrowserWindow.getAllWindows().map((w) => w.id))
  // Every window created from here until the page is registered, including
  // one that opens and closes again before the check.
  const created8d = []
  const onCreated8d = (_event, window) => created8d.push(window)
  app.on('browser-window-created', onCreated8d)
  await run3(`window.open('/activity', 'draft-2'); 1`)
  check('same name after close opens a new framed window', await until(() => hosts().length === count && !hosts().includes(d2Host)), `hosts ${hosts().map((w) => popouts.pageFor(w).getURL()).join(' ')}`)
  const d3Host = hosts().find((w) => !known.has(w))
  const d3 = popouts.pageFor(d3Host)
  await wait(400)
  const added8d = BrowserWindow.getAllWindows().filter((w) => !before8d.has(w.id))
  check('the reopen adds exactly one window, the framed pop-out', added8d.length === 1 && added8d[0] === d3Host, `added ${added8d.length}`)
  check('reopened page is registered', await until(() => !d3.isLoading() && security.validateSender({ sender: d3, senderFrame: d3.mainFrame }, ['app'])))
  app.removeListener('browser-window-created', onCreated8d)
  check('the only window created by the reopen is the framed pop-out', created8d.length === 1 && created8d[0] === d3Host, `created ${created8d.length}`)
  d3Host.close()
  await until(() => d3Host.isDestroyed())

  // 8e. A Shift+click on a Brinq link: Electron's own window and navigation.
  if (XDOTOOL) {
  await opener3.loadURL(`${base}/linkhome`)
  const beforeAll = new Set(BrowserWindow.getAllWindows())
  opener3.focus(); await wait(300)
  const ob = opener3.getContentBounds()
  xdo('mousemove', ob.x + 60, ob.y + 30, 'keydown', 'shift', 'click', '1', 'keyup', 'shift')
  check('Shift+click opens a window', await until(() => BrowserWindow.getAllWindows().some((w) => !beforeAll.has(w))))
  const shiftWin = BrowserWindow.getAllWindows().find((w) => !beforeAll.has(w))
  await until(() => !shiftWin.webContents.isLoading() && shiftWin.webContents.getURL().endsWith('/clients/demo'))
  const req = seen.filter((r) => r.path === '/clients/demo').at(-1)
  check('Shift+click keeps the navigation\'s origin', req?.site === 'same-origin' && req?.user === '?1', JSON.stringify(req))
  check('Shift+click window is a plain registered app window', !popouts.pageFor(shiftWin) && security.validateSender({ sender: shiftWin.webContents, senderFrame: shiftWin.webContents.mainFrame }, ['app']))
  shiftWin.destroy()
  } else console.log('SKIP Shift+click (XDOTOOL not set)')

  // 9. The page's own window.close() closes its window (a fresh pop-out:
  // step 8's quit may have closed the first one).
  const known9 = new Set(hosts())
  await run3(`window.open('/activity', 'close-test', 'width=700,height=500'); 1`)
  await until(() => hosts().some((w) => !known9.has(w)))
  const closeHost = hosts().find((w) => !known9.has(w))
  const closePage = popouts.pageFor(closeHost)
  await until(() => !closePage.isLoading() && closePage.getURL().endsWith('/activity'))
  check('a live pop-out for window.close()', !!closeHost && !closeHost.isDestroyed())
  await closePage.executeJavaScript('window.close(); 1', true).catch(() => {})
  check('page window.close() closes the pop-out', await until(() => closeHost.isDestroyed()))
  check('closed pop-out has no authority', !popouts.windowFor(closePage))

  // 10. Quit with Leave: the pop-out closes and the quit goes on to will-quit.
  const passed = results.filter(Boolean).length
  console.log(`SUMMARY ${passed}/${results.length} before final quit`)
  choice = 0
  app.isQuitting = true
  opener3.destroy()
  app.once('will-quit', () => {
    console.log(`PASS quit with Leave reaches will-quit (prompts ${prompts.length})`)
    console.log(`SUMMARY ${passed + 1}/${results.length + 1}`)
    // The quit reached will-quit; exit with the result.
    app.exit(passed === results.length ? 0 : 1)
  })
  setTimeout(() => { console.log('FAIL quit with Leave never finished'); app.exit(1) }, 6000).unref()
  app.quit()
})
