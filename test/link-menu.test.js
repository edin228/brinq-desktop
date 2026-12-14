const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createWindowSecurity } = require('../src/window-security')
const { createLinkMenu } = require('../src/link-menu')
const BASE = 'http://localhost:3004'

function fixture({ canOpenTab = true } = {}) {
  const security = createWindowSecurity({ baseUrl: BASE, preloadPath: '/preload', openExternal() {} })
  const menus = [], tabs = [], copied = [], owner = { id: 'host' }
  const Menu = { buildFromTemplate: (template) => ({ popup: (options) => menus.push({ template, options }) }) }
  const linkMenu = createLinkMenu({
    security, Menu, clipboard: { writeText: (text) => copied.push(text) },
    openTab: (args) => tabs.push(args), canOpenTab: () => canOpenTab, windowFor: () => owner,
  })
  function page(role = 'main', url = `${BASE}/clients/one`) {
    const contents = new EventEmitter()
    const frame = { url, origin: new URL(url).origin, parent: null, detached: false }
    const edits = []
    Object.assign(contents, {
      mainFrame: frame, focusedFrame: frame, getURL: () => frame.url, isDestroyed: () => false, setWindowOpenHandler() {},
      session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} },
      edits,
      cut: () => edits.push('cut'),
      copy: () => edits.push('copy'),
      paste: () => edits.push('paste'),
      selectAll: () => edits.push('selectAll'),
    })
    const window = Object.assign(new EventEmitter(), { webContents: contents, isDestroyed: () => false })
    if (role) security.register(contents, role, role === 'viewer' ? url : undefined, window)
    linkMenu.attach(contents)
    return contents
  }
  const click = (contents, params) => contents.emit('context-menu', {}, { frame: contents.mainFrame, ...params })
  return { menus, tabs, copied, owner, page, click }
}

test('right-clicking a sidebar link offers Open in new tab and Copy link', () => {
  const f = fixture()
  const contents = f.page()
  f.click(contents, { linkURL: `${BASE}/clients?view=renewals&standalone=full#top` })
  assert.equal(f.menus.length, 1)
  const [open, copy] = f.menus[0].template
  assert.deepEqual([open.label, copy.label], ['Open in new tab', 'Copy link'])
  assert.equal(f.menus[0].options.window, f.owner)
  open.click()
  assert.deepEqual(f.tabs, [{ opener: contents, url: `${BASE}/clients?view=renewals&standalone=full#top`, background: true }])
  copy.click()
  // The copied link opens normally in a colleague's browser: no desktop-only mode.
  assert.deepEqual(f.copied, [`${BASE}/clients?view=renewals#top`])
})

test('no menu for non-links, external links, subframes or pages without app authority', () => {
  const f = fixture()
  const app = f.page()
  f.click(app, { linkURL: '' })
  f.click(app, {})
  f.click(app, { linkURL: 'https://example.com/elsewhere' })
  f.click(app, { linkURL: 'javascript:alert(1)' })
  f.click(app, { linkURL: `${BASE}/clients`, frame: { url: `${BASE}/frame` } })
  f.click(app, { linkURL: `${BASE}/clients`, frame: null })
  f.click(f.page(null), { linkURL: `${BASE}/clients` })
  f.click(f.page('viewer', `${BASE}/email/file-viewer?viewerId=v`), { linkURL: `${BASE}/clients` })
  assert.equal(f.menus.length, 0)
})

test('Open in new tab is disabled until the tab window exists, Copy link still works', () => {
  const f = fixture({ canOpenTab: false })
  f.click(f.page('app'), { linkURL: `${BASE}/emails` })
  const [open, copy] = f.menus[0].template
  assert.equal(open.enabled, false)
  copy.click()
  assert.deepEqual(f.copied, [`${BASE}/emails`])
})

test('a menu left open while its page navigated or closed does nothing', () => {
  const f = fixture()
  const contents = f.page('app')
  f.click(contents, { linkURL: `${BASE}/clients/7` })
  const [open, copy] = f.menus[0].template
  // The page moved on to another document before the click.
  contents.emit('did-start-navigation', {}, `${BASE}/emails`, false, true)
  contents.emit('did-frame-navigate', {}, `${BASE}/emails`, 200, 'OK', true)
  open.click()
  copy.click()
  assert.deepEqual(f.tabs, [])
  assert.deepEqual(f.copied, [])
  // A fresh menu on the new document works.
  f.click(contents, { linkURL: `${BASE}/clients/7` })
  f.menus.at(-1).template[0].click()
  assert.equal(f.tabs.length, 1)
})

test('Open in new tab does nothing when tabs cannot open by the time it is clicked (a quit started)', () => {
  let canOpen = true
  const security = createWindowSecurity({ baseUrl: BASE, preloadPath: '/preload', openExternal() {} })
  const menus = [], tabs = []
  const menu = createLinkMenu({
    security, Menu: { buildFromTemplate: (template) => ({ popup: () => menus.push(template) }) },
    clipboard: { writeText() {} }, openTab: (args) => tabs.push(args), canOpenTab: () => canOpen, windowFor: () => null,
  })
  const page = new (require('node:events').EventEmitter)()
  const frame = { url: `${BASE}/clients/1`, origin: BASE, parent: null, detached: false }
  Object.assign(page, { mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false, setWindowOpenHandler() {},
    session: { setPermissionCheckHandler() {}, setPermissionRequestHandler() {} } })
  security.register(page, 'app', undefined, Object.assign(new (require('node:events').EventEmitter)(), { isDestroyed: () => false }))
  menu.show(page, { linkURL: `${BASE}/clients/7`, frame })
  canOpen = false
  menus[0][0].click()
  assert.deepEqual(tabs, [])
  canOpen = true
  menus[0][0].click()
  assert.equal(tabs.length, 1)
})

test('right-clicking an editable field shows Cut, Copy, Paste and Select All gated by editFlags on that contents', () => {
  const f = fixture()
  const main = f.page('main', `${BASE}/clients/one`)
  const popout = f.page('app', `${BASE}/activity-window?new=1`)

  f.click(popout, {
    isEditable: true,
    editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: true },
  })
  assert.equal(f.menus.length, 1)
  assert.equal(f.menus[0].options.window, f.owner)
  const [cut, copy, paste, sep, selectAll] = f.menus[0].template
  assert.deepEqual(
    [cut.label, copy.label, paste.label, sep.type, selectAll.label],
    ['Cut', 'Copy', 'Paste', 'separator', 'Select All'],
  )
  assert.deepEqual(
    [cut.enabled, copy.enabled, paste.enabled, selectAll.enabled],
    [false, false, true, true],
  )
  assert.deepEqual(
    [cut.registerAccelerator, copy.registerAccelerator, paste.registerAccelerator, selectAll.registerAccelerator],
    [false, false, false, false],
  )
  // Disabled items are no-ops; enabled items act on the right-clicked pop-out contents only.
  cut.click()
  copy.click()
  paste.click()
  selectAll.click()
  assert.deepEqual(popout.edits, ['paste', 'selectAll'])
  assert.deepEqual(main.edits, [])

  f.click(main, {
    isEditable: true,
    editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true },
  })
  const [mCut, mCopy, mPaste, , mSelectAll] = f.menus[1].template
  assert.deepEqual([mCut.enabled, mCopy.enabled, mPaste.enabled, mSelectAll.enabled], [true, true, true, true])
  mCut.click()
  mCopy.click()
  mPaste.click()
  mSelectAll.click()
  assert.deepEqual(main.edits, ['cut', 'copy', 'paste', 'selectAll'])

  // Missing editFlags fails closed (all four items disabled).
  f.click(main, { isEditable: true })
  const [dCut, dCopy, dPaste, , dSelectAll] = f.menus[2].template
  assert.deepEqual([dCut.enabled, dCopy.enabled, dPaste.enabled, dSelectAll.enabled], [false, false, false, false])
})

test('right-clicking a non-editable selection offers Cut, Copy, Paste and Select All gated by editFlags', () => {
  const f = fixture()
  const app = f.page('app', `${BASE}/clients/one`)

  f.click(app, { selectionText: 'POL-12345', editFlags: { canCut: false, canCopy: true, canPaste: false, canSelectAll: true } })
  assert.equal(f.menus.length, 1)
  const [cut, copy, paste, sep, selectAll] = f.menus[0].template
  assert.deepEqual(
    [cut.label, copy.label, paste.label, sep.type, selectAll.label],
    ['Cut', 'Copy', 'Paste', 'separator', 'Select All'],
  )
  assert.deepEqual([cut.enabled, copy.enabled, paste.enabled, selectAll.enabled], [false, true, false, true])
  cut.click()
  copy.click()
  paste.click()
  selectAll.click()
  assert.deepEqual(app.edits, ['copy', 'selectAll'])

  // Selecting text over an external link also offers the edit menu with Copy enabled.
  f.click(app, { linkURL: 'https://example.com', selectionText: 'example.com', editFlags: { canCopy: true } })
  assert.equal(f.menus.length, 2)
  assert.equal(f.menus[1].template[1].label, 'Copy')
  assert.equal(f.menus[1].template[1].enabled, true)

  // Missing editFlags fails closed (all four disabled); empty selection gets no menu.
  f.click(app, { selectionText: 'POL-12345' })
  assert.equal(f.menus.length, 3)
  const [mCut, mCopy, mPaste, , mSelectAll] = f.menus[2].template
  assert.deepEqual([mCut.enabled, mCopy.enabled, mPaste.enabled, mSelectAll.enabled], [false, false, false, false])
  f.click(app, { selectionText: '', editFlags: { canCopy: true, canSelectAll: true } })
  assert.equal(f.menus.length, 3)
})

test('editable field inside an app link shows the edit menu; non-editable app link keeps the link menu', () => {
  const f = fixture()
  const app = f.page('main', `${BASE}/clients/one`)

  f.click(app, {
    isEditable: true,
    linkURL: `${BASE}/clients/2`,
    editFlags: { canCut: false, canCopy: false, canPaste: true, canSelectAll: false },
  })
  assert.equal(f.menus.length, 1)
  assert.deepEqual(
    f.menus[0].template.filter((i) => i.label).map((i) => i.label),
    ['Cut', 'Copy', 'Paste', 'Select All'],
  )
  f.menus[0].template[2].click()
  assert.deepEqual(app.edits, ['paste'])

  f.click(app, {
    isEditable: false,
    linkURL: `${BASE}/clients/2`,
    selectionText: 'Client Two',
    editFlags: { canCopy: true },
  })
  assert.equal(f.menus.length, 2)
  assert.deepEqual(f.menus[1].template.map((i) => i.label), ['Open in new tab', 'Copy link'])
})

test('no edit or selection menu for subframes or non-app documents', () => {
  const f = fixture()
  const app = f.page('main', `${BASE}/clients/one`)
  const allFlags = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }

  // Subframe or missing frame
  f.click(app, { isEditable: true, editFlags: allFlags, frame: { url: `${BASE}/frame` } })
  f.click(app, { isEditable: true, editFlags: allFlags, frame: null })
  f.click(app, { selectionText: 'secret', editFlags: allFlags, frame: { url: `${BASE}/frame` } })
  f.click(app, { selectionText: 'secret', editFlags: allFlags, frame: null })

  // Unregistered, viewer, presentation
  const unregistered = f.page(null)
  const viewer = f.page('viewer', `${BASE}/email/file-viewer?viewerId=v`)
  const presentation = f.page('presentation', 'about:blank')
  for (const contents of [unregistered, viewer, presentation]) {
    f.click(contents, { isEditable: true, editFlags: allFlags })
    f.click(contents, { selectionText: 'text', editFlags: allFlags })
  }
  assert.equal(f.menus.length, 0)
})

test('an edit or selection menu left open while its page navigated or closed does nothing', () => {
  const f = fixture()
  const contents = f.page('app', `${BASE}/activity-window?new=1`)
  const allFlags = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }

  f.click(contents, { isEditable: true, editFlags: allFlags })
  const [cut, copy, paste, , selectAll] = f.menus[0].template
  f.click(contents, { selectionText: 'hello', editFlags: allFlags })
  const [, selCopy, , , selAll] = f.menus[1].template

  contents.emit('did-start-navigation', {}, `${BASE}/emails`, false, true)
  contents.emit('did-frame-navigate', {}, `${BASE}/emails`, 200, 'OK', true)

  cut.click()
  copy.click()
  paste.click()
  selectAll.click()
  selCopy.click()
  selAll.click()
  assert.deepEqual(contents.edits, [])

  // Fresh menu on the new document works until the contents is destroyed.
  f.click(contents, { isEditable: true, editFlags: allFlags })
  const [, , freshPaste] = f.menus[2].template
  contents.emit('destroyed')
  freshPaste.click()
  assert.deepEqual(contents.edits, [])
})

test('edit commands do nothing if focus moves to a subframe or away while the menu is open', () => {
  const f = fixture()
  const contents = f.page('app', `${BASE}/activity-window?new=1`)
  const allFlags = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true }

  f.click(contents, { isEditable: true, editFlags: allFlags })
  const [cut, copy, paste, , selectAll] = f.menus[0].template
  f.click(contents, { selectionText: 'hello', editFlags: allFlags })
  const [, selCopy, , , selAll] = f.menus[1].template

  // Focus shifts to an iframe while the menu is open.
  contents.focusedFrame = { url: `${BASE}/embed`, origin: BASE, parent: contents.mainFrame, detached: false }
  cut.click()
  copy.click()
  paste.click()
  selectAll.click()
  selCopy.click()
  selAll.click()
  assert.deepEqual(contents.edits, [])

  // No frame focused at all.
  contents.focusedFrame = null
  paste.click()
  selCopy.click()
  selAll.click()
  assert.deepEqual(contents.edits, [])

  // Returning focus to the original top frame restores dispatch.
  contents.focusedFrame = contents.mainFrame
  paste.click()
  selCopy.click()
  selAll.click()
  assert.deepEqual(contents.edits, ['paste', 'copy', 'selectAll'])
})
