const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { createFileActions, MAX_OPEN_BYTES } = require('../src/file-actions')
const { MAX_EMAIL_BYTES } = require('../src/attachment-files')
const { createWindowSecurity } = require('../src/window-security')
const BASE = 'http://localhost:3004'
const SOURCE = { kind: 'ams360-document', clientId: 'client', documentId: 'document', filename: 'hint.pdf' }
const PDF = Buffer.from('%PDF-1.7\nfixture bytes\n%%EOF')
function pdf(extra = {}) { return new Response(PDF, { headers: { 'content-type': 'application/pdf', ...extra } }) }

async function fixture(t, { targetName = 'saved.pdf', ...overrides } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'brinq-action-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const tempDir = path.join(root, 'private')
  const target = path.join(root, targetName)
  const requests = [], opens = [], emailOpens = [], marks = [], retained = [], logs = []
  let fetcher = () => pdf()
  const security = createWindowSecurity({ baseUrl: BASE, preloadPath: '/preload', openExternal() {} })
  function addWindow() {
    const sender = new EventEmitter()
    const frame = { url: `${BASE}/clients/one`, origin: BASE, parent: null, detached: false }
    Object.assign(sender, {
      mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false,
      setWindowOpenHandler() {},
      session: {
        setPermissionCheckHandler() {}, setPermissionRequestHandler() {},
        fetch: async (url, options) => { requests.push([url, options]); return fetcher(url, options) },
      },
    })
    const window = new EventEmitter()
    Object.assign(window, { webContents: sender, isDestroyed: () => false })
    security.register(sender, 'main', undefined, window)
    return { sender, senderFrame: frame }
  }
  const event = addWindow()
  const actions = createFileActions({
    baseUrl: BASE, security, tempDir, platform: 'linux',
    showSaveDialog: async () => ({ canceled: false, filePath: target }),
    openPath: async file => { opens.push(file); return '' },
    openEmailFile: async file => { emailOpens.push([path.basename(file), await fs.readFile(file)]); return { ok: true } },
    markOrigin: async (file, origin) => { marks.push([file, origin]); return false },
    scheduleCleanup: file => retained.push(file),
    log: fields => logs.push(fields),
    ...overrides,
  })
  async function tempFiles() { try { return await fs.readdir(tempDir) } catch (e) { if (e.code === 'ENOENT') return []; throw e } }
  return { root, tempDir, target, actions, event, addWindow, requests, opens, emailOpens, marks, retained, logs, tempFiles,
    fetchWith(fn) { fetcher = fn },
    open(source = SOURCE, id = randomUUID()) { return actions.open(event, source, id) },
    view(source = SOURCE, id = randomUUID()) { return actions.view(event, source, id) },
    save(source = SOURCE, id = randomUUID()) { return actions.save(event, source, id) },
  }
}

const EMAIL_CASES = [
  { source: { kind: 'brinq-file', uid: 'file', filename: 'received-email.eml' },
    mime: 'message/rfc822', name: 'received-email.eml', body: 'From: sender@example.com\r\nSubject: Test\r\n\r\nHello' },
  { source: { kind: 'ams360-activity-attachment', clientId: 'client', activityId: 'activity', ref: 'email-data', refKind: 'data', filename: 'fax.EML' },
    mime: 'application/octet-stream', name: 'fax.EML', body: 'From: sender@example.com\r\nSubject: Fax\r\n\r\nHello' },
  { source: { ...SOURCE, filename: 'Outlook message.MSG' },
    mime: 'application/vnd.ms-outlook', name: 'Outlook message.MSG', body: 'MSG fixture bytes' },
]
function emailFetch(item) {
  return url => url.includes('/api/files/')
    ? Response.json({ url: 'https://sfo2.digitaloceanspaces.com/brinq/email?signature=token' })
    : new Response(item.body, { headers: { 'content-type': item.mime, 'content-disposition': `attachment; filename="${item.name}"` } })
}
const eml = () => new Response('From: a@example.com\r\n\r\nHello', { headers: {
  'content-type': 'message/rfc822', 'content-disposition': 'attachment; filename="mail.eml"',
} })

test('EML and MSG Open in the OS default app (Outlook) like any other file', async t => {
  for (const item of EMAIL_CASES) {
    const f = await fixture(t)
    f.fetchWith(emailFetch(item))
    const result = await f.open(item.source)
    assert.equal(result.ok, true)
    assert.equal(f.opens.length, 1)
    assert.equal(f.opens[0].endsWith(item.name), true)
    assert.equal((await fs.readFile(f.opens[0])).toString(), item.body)
    // Read-only, so Outlook has no changes to offer to save on close.
    assert.equal((await fs.stat(f.opens[0])).mode & 0o222, 0, item.name)
    assert.deepEqual(f.emailOpens, [])
    assert.deepEqual(f.retained, f.opens)
  }
  // Other files keep their normal permissions for their own apps.
  const g = await fixture(t)
  assert.equal((await g.open()).ok, true)
  assert.notEqual((await fs.stat(g.opens[0])).mode & 0o200, 0)
})

test('View in Brinq shows EML and MSG in the email viewer and leaves no downloaded copy', async t => {
  for (const item of EMAIL_CASES) {
    const f = await fixture(t)
    f.fetchWith(emailFetch(item))
    const result = await f.view(item.source)
    assert.equal(result.ok, true)
    assert.equal(f.emailOpens.length, 1)
    assert.equal(f.emailOpens[0][0].endsWith(item.name), true)
    assert.equal(f.emailOpens[0][1].toString(), item.body)
    assert.deepEqual(f.opens, [])
    assert.deepEqual(f.retained, [])
    assert.deepEqual(await f.tempFiles(), [])
  }
})

test('when no app can open an email file, Open falls back to the Brinq viewer', async t => {
  const f = await fixture(t, { openPath: async () => 'No application is associated' })
  f.fetchWith(eml)
  const result = await f.open()
  assert.equal(result.ok, true)
  assert.equal(f.emailOpens.length, 1)
  assert.deepEqual(f.retained, [])
  assert.deepEqual(await f.tempFiles(), [])
  assert.equal(f.logs.at(-1).handler, 'viewer-fallback')
  // Other types still report the missing application.
  const g = await fixture(t, { openPath: async () => 'No application is associated' })
  assert.equal((await g.open()).code, 'os-open')
  assert.deepEqual(g.emailOpens, [])
})

test('Open hands every email file to the OS with no default-app lookup', async t => {
  for (const item of EMAIL_CASES) {
    const f = await fixture(t)
    f.fetchWith(emailFetch(item))
    assert.equal((await f.open(item.source)).ok, true, item.name)
    assert.equal(f.opens.length, 1, item.name)
    assert.deepEqual(f.emailOpens, [], item.name)
    const line = f.logs.at(-1)
    assert.equal(line.handler, 'os')
    assert.equal('default_app' in line || 'default_app' in line.ms, false)
  }
})

test('the server-reported AMS360 phases join the log line, and nothing else from the header', async t => {
  const f = await fixture(t)
  f.fetchWith(() => pdf({
    'content-disposition': 'attachment; filename="server.pdf"',
    'server-timing': 'ems_pre;dur=81.2, ems_data;dur=5210.4, encode;dur=8.0, secret;desc="attachment 42";dur=1',
  }))
  assert.equal((await f.open()).ok, true)
  assert.deepEqual(f.logs.at(-1).server, { ems_pre: 81, ems_data: 5210, encode: 8 })
  f.fetchWith(() => pdf({ 'content-disposition': 'attachment; filename="server.pdf"', 'server-timing': 'cdn-cache;desc=HIT' }))
  assert.equal((await f.open()).ok, true)
  assert.equal('server' in f.logs.at(-1), false)
  assert.doesNotMatch(JSON.stringify(f.logs), /secret|attachment 42|HIT/)
})

test('a rate-limited download explains the limit and when to retry', async t => {
  const f = await fixture(t)
  f.fetchWith(() => Response.json({ error: 'Rate limit exceeded: 30 per 1 minute', retry_after_seconds: 37 }, { status: 429 }))
  const result = await f.open({ kind: 'client-email-attachment', clientId: '42', emailUid: 'email', attachmentId: 'att', filename: 'policy.pdf' })
  assert.equal(result.code, 'rate-limit')
  assert.equal(result.error, 'Download limit reached (30 per 1 minute). Try again in 37 seconds.')
  f.fetchWith(() => new Response('busy', { status: 429 }))
  assert.equal((await f.open()).error, 'Download limit reached. Try again shortly.')
  assert.deepEqual(f.opens, [])
})

test('an AMS360 document that cannot be found says why and what to do, in the server\'s words (#1913)', async t => {
  const source = { kind: 'ams360-document', clientId: '42', documentId: 'doc', filename: 'policy.pdf' }
  const gone = 'This file is no longer available. Refresh the page and try again.'
  const told = [
    'We couldn\'t find this document in the newest 1,000 AMS360 documents for this client. Open it in AMS360 instead.',
    'We couldn\'t find this document in AMS360 for this client. It may have been moved or deleted. Reload Files to see the current list.',
    'We couldn\'t finish checking this client\'s AMS360 documents. Reload Files and try again, or open the document in AMS360 instead.',
  ]
  const f = await fixture(t)
  const answer = (body, init) => f.fetchWith(() => Response.json(body, { status: 404, ...init }))
  for (const detail of told) {
    answer({ detail })
    const result = await f.open(source)
    assert.deepEqual([result.code, result.error], ['not-found', detail])
  }
  // Anything else the server says stays out of the message, and other files keep their words.
  for (const body of [{ detail: 'Client not found' }, { detail: `We couldn't ${'x'.repeat(400)}` }, { detail: 'We couldn\'t find it.\nTraceback' }, { detail: { a: 1 } }, null]) {
    answer(body)
    assert.equal((await f.open(source)).error, gone)
  }
  f.fetchWith(() => new Response(told[0], { status: 404 }))
  assert.equal((await f.open(source)).error, gone)
  answer({ detail: told[0] })
  for (const other of [{ kind: 'ams360-attachment', clientId: '42', uid: 'att' }, { kind: 'brinq-file', uid: 'file' }]) assert.equal((await f.open(other)).error, gone)
  f.fetchWith(() => new Response('{"detail": "We couldn', { status: 404, headers: { 'content-type': 'application/json' } }))
  assert.equal((await f.open(source)).error, gone)
  assert.deepEqual(f.opens, [])
})

test('a removed file of another kind is said at once, also when the answer never ends', { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const endless = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"detail": "We couldn\'t find it.')) } }),
    { status: 404, headers: { 'content-type': 'application/json' } })
  const link = () => Response.json({ url: 'https://sfo2.digitaloceanspaces.com/brinq/document?signature=1' })
  for (const answer of [endless, url => url.includes('/api/files/') ? link() : endless()]) {
    f.fetchWith(answer)
    assert.equal((await f.open({ kind: 'brinq-file', uid: 'file' })).error, 'This file is no longer available. Refresh the page and try again.')
  }
})

test('View in Brinq refuses non-email files without opening anything', async t => {
  const f = await fixture(t)
  const result = await f.view()
  assert.equal(result.code, 'unsupported')
  assert.match(result.error, /\.eml and \.msg/)
  assert.deepEqual(f.opens, [])
  assert.deepEqual(f.emailOpens, [])
  assert.deepEqual(await f.tempFiles(), [])
})

test('email viewer failures are reported safely and a later retry succeeds', async t => {
  let attempts = 0
  const f = await fixture(t, { openEmailFile: async () => {
    if (++attempts === 1) throw new Error('private parser detail')
    return { ok: true }
  } })
  f.fetchWith(eml)
  const first = await f.view()
  assert.equal(first.code, 'email-open')
  assert.equal(first.error.includes('private parser detail'), false)
  assert.deepEqual(await f.tempFiles(), [])
  assert.equal((await f.view()).ok, true)
  assert.deepEqual(await f.tempFiles(), [])
  assert.deepEqual(f.opens, [])
})

test('cancel or navigation while an email loads closes a viewer created at the handoff', async t => {
  for (const trigger of ['cancel', 'navigation']) {
    let entered
    const started = new Promise(resolve => { entered = resolve })
    let release
    const waiting = new Promise(resolve => { release = resolve })
    let closeCount = 0
    let isAuthorized
    const f = await fixture(t, { openEmailFile: async (_file, guard) => {
      isAuthorized = guard
      entered()
      await waiting
      return { ok: true, close: () => { closeCount++ } }
    } })
    f.fetchWith(eml)
    const id = randomUUID()
    const opening = f.view(SOURCE, id)
    await started
    if (trigger === 'cancel') assert.equal(f.actions.cancel(f.event, id), true)
    else f.event.sender.emit('did-start-navigation', {}, `${BASE}/other`, false, true)
    assert.equal(isAuthorized(), false)
    release()
    assert.equal((await opening).canceled, true)
    assert.equal(closeCount, 1)
    assert.deepEqual(await f.tempFiles(), [])
  }
})

test('viewer capacity failure explains the limit and recovery', async t => {
  const f = await fixture(t, { openEmailFile: async () => ({
    ok: false, code: 'viewer-limit', limit: 10, observed: 10,
    error: 'There are 10 email viewers open or loading (limit 10). Close an email viewer and try again.',
  }) })
  f.fetchWith(eml)
  const result = await f.view()
  assert.equal(result.code, 'viewer-limit')
  assert.equal(result.limit, 10)
  assert.equal(result.observed, 10)
  assert.match(result.error, /Close an email viewer/)
  assert.deepEqual(await f.tempFiles(), [])
})

test('View in Brinq keeps the 25 MiB viewer cap before downloading; Open hands larger mail to the OS', async t => {
  const large = () => new Response('small', { headers: {
    'content-type': 'application/vnd.ms-outlook',
    'content-disposition': 'attachment; filename="large.msg"',
    'content-length': String(MAX_EMAIL_BYTES + 1),
  } })
  const f = await fixture(t)
  f.fetchWith(large)
  const result = await f.view()
  assert.equal(result.code, 'limit')
  assert.equal(result.limitBytes, MAX_EMAIL_BYTES)
  assert.equal(result.observedBytes, MAX_EMAIL_BYTES + 1)
  assert.match(result.error, /Save As/)
  assert.deepEqual(f.emailOpens, [])
  assert.deepEqual(await f.tempFiles(), [])
  // Open applies the general 50 MiB Open limit, so the OS mail app gets it.
  const body = Buffer.alloc(MAX_EMAIL_BYTES + 1, 1)
  const g = await fixture(t)
  g.fetchWith(() => new Response(body, { headers: {
    'content-type': 'application/vnd.ms-outlook',
    'content-disposition': 'attachment; filename="large.msg"',
    'content-length': String(body.length),
  } }))
  assert.equal((await g.open()).ok, true)
  assert.equal(g.opens.length, 1)
  assert.equal((await fs.stat(g.opens[0])).size, body.length)
  assert.deepEqual(g.emailOpens, [])
})

test('audio recordings open in the OS media player, including AMS names with generic MIME', async t => {
  const cases = [
    ['call.MP3', 'application/octet-stream'], ['voicemail.wav', 'audio/wav'],
    ['note.m4a', 'audio/mp4'], ['call.mp3', 'audio/mpeg'],
  ]
  for (const [name, mime] of cases) {
    const f = await fixture(t)
    f.fetchWith(() => new Response('ID3 audio bytes', { headers: { 'content-type': mime, 'content-disposition': `attachment; filename="${name}"` } }))
    const result = await f.open({ kind: 'ams360-activity-attachment', clientId: 'client', activityId: 'activity', ref: 'ref', refKind: 'attachment', filename: name })
    assert.equal(result.ok, true, name)
    assert.equal(f.opens.length, 1)
  }
})

test('each operation logs phase timings, kind, type, size and outcome, never names or identifiers', async t => {
  let clock = 0
  const f = await fixture(t, { now: () => (clock += 5) })
  f.fetchWith(() => pdf({ 'content-disposition': 'attachment; filename="private-client-name.pdf"' }))
  assert.equal((await f.open({ kind: 'ams360-activity-attachment', clientId: 'client-42', activityId: 'activity-secret', ref: 'ref-9', refKind: 'attachment', filename: 'hint.pdf' })).ok, true)
  const line = f.logs.at(-1)
  assert.deepEqual(Object.keys(line).sort(), ['bytes', 'handler', 'kind', 'mode', 'ms', 'outcome', 'type'])
  assert.deepEqual({ ...line, ms: undefined }, { mode: 'open', kind: 'ams360-activity-attachment', type: '.pdf', bytes: PDF.length, handler: 'os', outcome: 'ok', ms: undefined })
  for (const phase of ['prepare', 'server', 'download', 'protect', 'os_open', 'total']) assert.equal(Number.isInteger(line.ms[phase]), true, phase)
  assert.doesNotMatch(JSON.stringify(f.logs), /private|client-42|activity-secret|ref-9|hint|localhost/)
  // Failures and refusals are logged with their result code.
  f.fetchWith(() => new Response('denied', { status: 403 }))
  assert.equal((await f.open()).code, 'permission')
  assert.equal(f.logs.at(-1).outcome, 'permission')
  // A rejected source never logs renderer-supplied text.
  assert.equal((await f.open({ kind: 'https://evil.example/?token=secret-123', uid: 'x' })).code, 'invalid')
  assert.equal(f.logs.at(-1).kind, 'invalid')
  assert.doesNotMatch(JSON.stringify(f.logs), /evil|secret-123/)
  // A broken logger never changes the result.
  const g = await fixture(t, { log: () => { throw new Error('disk full') } })
  assert.equal((await g.open()).ok, true)
})

test('only a known file type is logged; any other extension is logged as other, never its text', async t => {
  const f = await fixture(t)
  // An extensionless name takes its type from the MIME type (application/pdf).
  const cases = [['document.client123', 'other'], ['notes', '.pdf'], ['Scan.PDF', '.pdf'], ['call.M4A', '.m4a'], ['policy.zip', 'other']]
  for (const [name, type] of cases) {
    f.fetchWith(() => pdf({ 'content-disposition': `attachment; filename="${name}"` }))
    await f.open()
    assert.equal(f.logs.at(-1).type, type, name)
  }
  // Save As logs the same way for any file type it writes.
  f.fetchWith(() => pdf({ 'content-disposition': 'attachment; filename="export.acme-42"' }))
  assert.equal((await f.save()).ok, true)
  assert.equal(f.logs.at(-1).type, 'other')
  assert.doesNotMatch(JSON.stringify(f.logs), /client123|acme-42|\.zip/)
})

test('Open streams complete private bytes and invokes the OS once using server filename authority', async t => {
  const f = await fixture(t)
  f.fetchWith(() => pdf({ 'content-disposition': 'attachment; filename="server.pdf"', 'content-length': String(PDF.length) }))
  const result = await f.open({ ...SOURCE, filename: 'renderer.exe' })
  assert.equal(result.ok, true)
  assert.equal(f.opens.length, 1)
  assert.match(f.opens[0], /server\.pdf$/)
  assert.deepEqual(await fs.readFile(f.opens[0]), PDF)
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(f.opens[0])).mode & 0o777, 0o600)
    assert.equal((await fs.stat(f.tempDir)).mode & 0o777, 0o700)
  }
  assert.equal(f.requests.length, 1)
  assert.equal(f.requests[0][1].credentials, 'include')
  assert.equal(f.requests[0][1].redirect, 'error')
  assert.equal(f.requests[0][1].signal instanceof AbortSignal, true)
  assert.deepEqual(f.retained, f.opens)
  assert.equal(f.marks[0][1], BASE)
})

test('Save As stages beside the chosen target, then replaces it without opening', async t => {
  const f = await fixture(t)
  await fs.writeFile(f.target, 'original')
  assert.equal((await f.save()).ok, true)
  assert.deepEqual(await fs.readFile(f.target), PDF)
  assert.equal(f.opens.length, 0)
  assert.equal(path.dirname(f.marks[0][0]), path.dirname(f.target))
  assert.match(f.marks[0][0], /\.partial$/)
  assert.deepEqual(await fs.readdir(f.root), ['saved.pdf'])
})

const NO_MARK = { platform: 'win32', markOrigin: async () => { throw new Error('no streams') } }
const NOT_SAVED = 'Brinq couldn’t mark this file as coming from the internet, so it wasn’t saved. Choose a folder on this computer.'
// The viewer's own two handlers from main.js, with the real file owner behind them.
async function viewerSave(t, overrides) {
  const f = await fixture(t, overrides)
  const source = require('node:fs').readFileSync(require.resolve('../src/main'), 'utf8').replaceAll('\r\n', '\n') // Windows checks it out with its own line ends
  const start = source.indexOf("ipcMain.handle(\n  'save-file-attachment'")
  const handlers = {}, files = require('../src/attachment-files')
  let authorized = true, whileChoosing = () => {}
  require('node:vm').runInNewContext(source.slice(start, source.indexOf('// Authenticated remote files share one')), {
    ipcMain: { handle: (channel, fn) => { handlers[channel] = fn } }, fs: { promises: fs }, fileActions: f.actions,
    ...files, path, randomUUID, BASE_ORIGIN: BASE, app: { getPath: () => f.tempDir }, require: () => ({ retryUnlink() {} }),
    markFileAsInternetOrigin: overrides?.markOrigin, requiresInternetOriginProtection: () => true,
    windowSecurity: { captureSender: () => () => authorized }, validateFileViewerSender: () => true,
    fileViewerStore: new Map([['viewer', { rawAttachments: [{ filename: 'quote.xlsm', content: PDF }, { filename: 'prices.xlsx', content: PDF }] }]]),
    BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) }, sanitizeDownloadName: name => name,
    dialog: { showSaveDialog: async () => { whileChoosing(); return { canceled: false, filePath: f.target } } },
  })
  await fs.writeFile(f.target, 'original')
  return { ...f, saveAttachment: () => handlers['save-file-attachment']({}, 'viewer', 0),
    openAttachment: () => handlers['open-file-attachment']({}, 'viewer', 1), leave() { authorized = false },
    leaveWhileChoosing() { whileChoosing = () => { authorized = false } } }
}

test('Save As on an attachment in the email viewer marks it as from the internet before it replaces the target', async t => {
  const seen = []
  const f = await viewerSave(t, { markOrigin: async (file, origin) => {
    seen.push([path.dirname(file), path.extname(file), origin, await fs.readFile(file), await fs.readFile(f.target, 'utf8')])
    return true
  } })
  assert.equal((await f.saveAttachment()).ok, true)
  assert.deepEqual(seen, [[f.root, '.partial', BASE, PDF, 'original']])
  assert.deepEqual(await fs.readFile(f.target), PDF)
  assert.deepEqual(await fs.readdir(f.root), ['saved.pdf'])
})

test('an attachment that cannot be marked, or whose window is gone, leaves the existing file as it was', async t => {
  const unmarked = await viewerSave(t, { ...NO_MARK, targetName: 'saved.xlsm' })
  const refused = await unmarked.saveAttachment()
  assert.equal(refused.ok, false)
  assert.equal(refused.canceled, false)
  assert.equal(refused.error, NOT_SAVED)
  const gone = await viewerSave(t, { markOrigin: async () => { gone.leave(); return true } })
  assert.equal((await gone.saveAttachment()).canceled, true)
  for (const f of [unmarked, gone]) {
    assert.equal(await fs.readFile(f.target, 'utf8'), 'original')
    assert.deepEqual(await fs.readdir(f.root), [path.basename(f.target)])
  }
})

test('a viewer closed while its save window was open writes nothing', async t => {
  const f = await viewerSave(t)
  const touched = ['open', 'writeFile', 'rm'].map(name => t.mock.method(fs, name))
  f.leaveWhileChoosing()
  assert.equal((await f.saveAttachment()).canceled, true)
  assert.deepEqual(touched.map(call => call.mock.callCount()), [0, 0, 0])
  assert.deepEqual(f.marks, [])
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original')
  assert.deepEqual(await fs.readdir(f.root), ['saved.pdf'])
})

test('a helper file that could not be made is not removed: it may be somebody else\'s', async t => {
  const f = await viewerSave(t)
  t.mock.method(fs, 'open', async () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }) })
  t.mock.method(fs, 'writeFile', async () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }) })
  const removed = t.mock.method(fs, 'rm')
  assert.equal((await f.saveAttachment()).ok, false)
  assert.equal(removed.mock.callCount(), 0)
  assert.equal(await fs.readFile(f.target, 'utf8'), 'original')
})

test('a save that fails while writing or closing keeps the old file and removes its helper after the close', async t => {
  for (const broken of ['writeFile', 'close']) {
    const f = await viewerSave(t), order = [], open = fs.open, rm = fs.rm
    const opened = t.mock.method(fs, 'open', async (...args) => {
      const handle = await open(...args), close = handle.close.bind(handle)
      const full = () => Object.assign(new Error('no space'), { code: 'ENOSPC' })
      if (broken === 'writeFile') handle.writeFile = async content => { await handle.write(content.subarray(0, 3)); throw full() }
      handle.close = async () => { await close(); order.push('close'); if (broken === 'close') throw full() }
      return handle
    })
    const removed = t.mock.method(fs, 'rm', async (...args) => { order.push('rm'); return rm(...args) })
    const outcome = await f.saveAttachment()
    opened.mock.restore(); removed.mock.restore()
    assert.deepEqual([outcome.ok, outcome.canceled, order, f.marks], [false, false, ['close', 'rm'], []], broken)
    assert.equal(await fs.readFile(f.target, 'utf8'), 'original')
    assert.deepEqual(await fs.readdir(f.root), ['saved.pdf'])
  }
})

test("the viewer's own Open says the same as Open in Brinq when an Office file can't be marked", async t => {
  const f = await viewerSave(t, NO_MARK)
  assert.equal((await f.openAttachment()).error, 'Brinq couldn’t open this file safely. Use Save As and choose a folder on this computer.')
})

test('without the mark, every Save As keeps passive files and refuses the rest, by the name the person chose', async t => {
  // The viewer's attachment is quote.xlsm and the other file is a PDF: neither name counts.
  for (const [targetName, kept] of [['saved.pdf', true], ['photo.PNG', true], ['notes.txt', true], ['call.mp3', true],
    ['saved.xlsm', false], ['saved.docx', false], ['saved.csv', false], ['mail.eml', false], ['mail.msg', false],
    ['setup.exe', false], ['saved.unknown', false], ['saved', false], ['saved.pdf.', false]]) {
    const f = await viewerSave(t, { ...NO_MARK, targetName })
    for (const save of [f.saveAttachment, () => f.save()]) {
      await fs.writeFile(f.target, 'original')
      const outcome = await save()
      assert.equal(outcome.ok, kept, targetName)
      assert.equal(outcome.error, kept ? undefined : NOT_SAVED)
      assert.deepEqual(await fs.readFile(f.target), kept ? PDF : Buffer.from('original'))
      assert.deepEqual(await fs.readdir(f.root), [targetName])
    }
  }
})

test('Open and View stay strict without the mark, whatever the type', async t => {
  for (const [mode, item] of [['open', { name: 'a.pdf', mime: 'application/pdf' }],
    ['open', { name: 'a.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }], ['view', EMAIL_CASES[0]]]) {
    const f = await fixture(t, NO_MARK)
    f.fetchWith(() => new Response(PDF, { headers: { 'content-type': item.mime, 'content-disposition': `attachment; filename="${item.name}"` } }))
    const outcome = await f[mode]()
    assert.equal(outcome.error, 'Brinq couldn’t open this file safely. Use Save As and choose a folder on this computer.')
    assert.deepEqual([f.opens, f.emailOpens, await f.tempFiles()], [[], [], []])
  }
})

test('fresh Brinq storage links are resolved on each action and fetched only through the local proxy', async t => {
  const f = await fixture(t)
  let link = 0
  f.fetchWith(url => url.includes('/api/files/') ? Response.json({ url: `https://sfo2.digitaloceanspaces.com/brinq/document?signature=${++link}` }) : pdf())
  const source = { kind: 'brinq-file', uid: 'file', filename: 'policy.pdf' }
  assert.equal((await f.open(source)).ok, true)
  assert.equal((await f.open(source)).ok, true)
  assert.equal(f.requests.length, 4)
  for (const [url] of f.requests) assert.equal(new URL(url).origin, BASE)
  assert.notEqual(f.requests[1][0], f.requests[3][0])
})

test('invalid links, malformed/oversized metadata, and redirects never produce a file', async t => {
  for (const response of [Response.json({ url: 'https://evil.test/secret' }), Response.json({ url: 'file:///tmp/a' }), Response.json({}),
    new Response('{broken', { headers: { 'content-type': 'application/json' } }),
    new Response('x'.repeat(65537), { headers: { 'content-type': 'application/json' } }),
    new Response('<html>login', { headers: { 'content-type': 'text/html' } }),
    new Response(null, { status: 302, headers: { location: 'https://evil.test' } })]) {
    const f = await fixture(t)
    f.fetchWith(() => response)
    assert.equal((await f.open({ kind: 'brinq-file', uid: 'one' })).ok, false)
    assert.equal(f.requests.length, 1)
    assert.equal(f.opens.length, 0)
    assert.deepEqual(await f.tempFiles(), [])
  }
  const f = await fixture(t)
  const redirected = pdf()
  Object.defineProperties(redirected, { redirected: { value: true }, url: { value: 'https://evil.test/secret' } })
  f.fetchWith(() => redirected)
  const result = await f.open()
  assert.equal(result.ok, false)
  assert.equal(result.error.includes('secret'), false)
})

test('expired, forbidden and removed files return useful distinct results', async t => {
  for (const [status, code] of [[401, 'session'], [403, 'permission'], [404, 'not-found'], [500, 'network']]) {
    const f = await fixture(t)
    f.fetchWith(() => new Response('private provider details', { status }))
    const result = await f.open()
    assert.equal(result.code, code)
    assert.equal(result.error.includes('private provider'), false)
    assert.equal(f.opens.length, 0)
  }
})

test('Open rejects unsafe extensions, conflicting MIME and renderer-only unknown-byte names', async t => {
  for (const headers of [
    { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="active.exe"' },
    { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="disguised.pdf"' },
    { 'content-type': 'image/png', 'content-disposition': 'attachment; filename="wrong.pdf"' },
    { 'content-type': 'application/octet-stream' },
  ]) {
    const f = await fixture(t)
    f.fetchWith(() => new Response(PDF, { headers }))
    assert.equal((await f.open()).code, 'unsupported')
    assert.equal(f.opens.length, 0)
    assert.deepEqual(await f.tempFiles(), [])
  }
})

test('extensionless AMS PDFs and DOCX get the MIME extension and preserve the server basename', async t => {
  for (const [mime, extension, bytes] of [['application/pdf', 'pdf', PDF], ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx', 'PK fixture']]) {
    const f = await fixture(t)
    f.fetchWith(() => new Response(bytes, { headers: { 'content-type': mime, 'content-disposition': 'attachment; filename="AMS policy"' } }))
    assert.equal((await f.open()).ok, true)
    assert.equal(f.opens[0].endsWith(`AMS policy.${extension}`), true)
  }
})

test('login/error responses are refused while intentional HTML and storage HTML remain Save As only', async t => {
  const f = await fixture(t)
  f.fetchWith(() => new Response('<html>login</html>', { headers: { 'content-type': 'text/html' } }))
  assert.equal((await f.save()).code, 'session')
  f.fetchWith(() => new Response('<html>login</html>', { headers: { 'content-type': 'application/pdf' } }))
  assert.equal((await f.open()).code, 'session')
  f.fetchWith(() => new Response('<html>saved page</html>', { headers: { 'content-type': 'text/html', 'content-disposition': 'attachment; filename="page.html"' } }))
  assert.equal((await f.open()).code, 'unsupported')
  assert.equal((await f.save()).ok, true)
  f.fetchWith(url => url.includes('/api/files/') ? Response.json({ url: 'https://sfo2.digitaloceanspaces.com/brinq/page.html' }) : new Response('<html>storage page</html>', { headers: { 'content-type': 'text/html' } }))
  const source = { kind: 'brinq-file', uid: 'file', filename: 'page.html' }
  assert.equal((await f.save(source)).ok, true)
  assert.equal((await f.open(source)).code, 'unsupported')
})

test('partial failures and incorrect lengths preserve an existing save target and remove staging', async t => {
  for (const response of [
    pdf({ 'content-length': String(PDF.length + 1) }), pdf({ 'content-length': '1' }),
    pdf({ 'content-length': '-1' }),
    new Response(new ReadableStream({ start(controller) { controller.enqueue(PDF); controller.error(new Error('private provider failure')) } }), { headers: { 'content-type': 'application/pdf' } }),
  ]) {
    const f = await fixture(t)
    await fs.writeFile(f.target, 'original')
    f.fetchWith(() => response)
    const result = await f.save()
    assert.equal(result.ok, false)
    assert.equal(result.error.includes('private provider'), false)
    assert.equal(await fs.readFile(f.target, 'utf8'), 'original')
    assert.deepEqual(await fs.readdir(f.root), ['saved.pdf'])
    assert.equal(f.opens.length, 0)
  }
})

test('canceled dialog cancels the response and leaves no output', async t => {
  let bodyCanceled = false
  const f = await fixture(t, { showSaveDialog: async () => ({ canceled: true }) })
  f.fetchWith(() => new Response(new ReadableStream({ cancel() { bodyCanceled = true } }), { headers: { 'content-type': 'application/pdf' } }))
  assert.equal((await f.save()).canceled, true)
  assert.equal(bodyCanceled, true)
  assert.deepEqual(await fs.readdir(f.root), [])
})

test('one active operation per window, cancel before headers, and another window cannot cancel it', async t => {
  const f = await fixture(t)
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  f.fetchWith((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
    started()
  }))
  const id = randomUUID()
  const operation = f.open(SOURCE, id)
  await startedPromise
  assert.equal((await f.open()).code, 'busy')
  assert.equal(f.actions.cancel(f.addWindow(), id), false)
  assert.equal(f.actions.cancel(f.event, randomUUID()), false)
  assert.equal(f.actions.cancel(f.event, id), true)
  assert.equal((await operation).canceled, true)
  assert.equal(f.actions.cancel(f.event, id), false)
  f.fetchWith(() => pdf())
  assert.equal((await f.open()).ok, true)
  assert.equal(f.event.sender.listenerCount('did-start-navigation'), 1)
})

test('midstream source replacement cancels writes and cleans partial files', async t => {
  const f = await fixture(t)
  const id = randomUUID()
  let pulls = 0
  f.fetchWith(() => new Response(new ReadableStream({ pull(controller) {
    controller.enqueue(PDF)
    if (++pulls === 3) f.actions.cancel(f.event, id)
  } }), { headers: { 'content-type': 'application/pdf' } }))
  assert.equal((await f.open(SOURCE, id)).canceled, true)
  assert.equal(f.opens.length, 0)
  assert.deepEqual(await f.tempFiles(), [])
})

test('navigation or window destruction aborts an in-flight request', async t => {
  for (const trigger of ['did-start-navigation', 'destroyed']) {
    const f = await fixture(t)
    f.fetchWith((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
      queueMicrotask(() => f.event.sender.emit(trigger, {}, `${BASE}/other`, false, true))
    }))
    assert.equal((await f.open()).canceled, true)
    assert.equal(f.opens.length, 0)
  }
})

test('a cancel or navigation while the email copy is made read-only still stops the open', async t => {
  const chmod = fs.chmod
  t.after(() => { fs.chmod = chmod })
  for (const interrupt of ['cancel', 'navigate']) {
    let f
    const id = randomUUID()
    fs.chmod = async (file, mode) => {
      if (mode === 0o444) {
        if (interrupt === 'cancel') f.actions.cancel(f.event, id)
        else f.event.sender.emit('did-start-navigation', {}, `${BASE}/emails`, false, true)
      }
      return chmod(file, mode)
    }
    f = await fixture(t)
    f.fetchWith(eml)
    assert.equal((await f.open(SOURCE, id)).canceled, true, interrupt)
    assert.equal(f.opens.length, 0, interrupt)
    assert.deepEqual(f.retained, [], interrupt)
    assert.deepEqual(await f.tempFiles(), [], interrupt)
  }
})

test('cancellation immediately before native open or save replacement prevents either side effect', async t => {
  for (const mode of ['open', 'save']) {
    let f
    const id = randomUUID()
    f = await fixture(t, { markOrigin: async () => { f.actions.cancel(f.event, id); return true } })
    await fs.writeFile(f.target, 'original')
    assert.equal((await f[mode](SOURCE, id)).canceled, true)
    assert.equal(await fs.readFile(f.target, 'utf8'), 'original')
    assert.equal(f.opens.length, 0)
    assert.deepEqual(await f.tempFiles(), [])
    assert.equal((await fs.readdir(f.root)).some(name => name.endsWith('.partial')), false)
  }
})

test('OS protection or native launch failures clean failed Open files and preserve save targets', async t => {
  for (const mode of ['open', 'save']) {
    const f = await fixture(t, { targetName: 'saved.xlsm', platform: 'win32', markOrigin: async () => { throw new Error('secret OS path') } })
    await fs.writeFile(f.target, 'original')
    assert.equal((await f[mode]()).code, 'protection')
    assert.equal(await fs.readFile(f.target, 'utf8'), 'original')
    assert.deepEqual(await f.tempFiles(), [])
  }
  for (const openPath of [async () => 'OS internal detail', async () => { throw new Error('OS internal detail') }]) {
    const f = await fixture(t, { openPath })
    const result = await f.open()
    assert.equal(result.code, 'os-open')
    assert.equal(result.error.includes('internal detail'), false)
    assert.deepEqual(await f.tempFiles(), [])
  }
})

test('untrusted frames and malformed operation IDs never fetch or open', async t => {
  const f = await fixture(t)
  const foreign = { ...f.event, senderFrame: { ...f.event.senderFrame } }
  assert.equal((await f.actions.open(foreign, SOURCE, randomUUID())).code, 'permission')
  assert.equal((await f.open(SOURCE, 'not-a-uuid')).code, 'invalid')
  assert.equal((await f.open({ ...SOURCE, url: 'file:///tmp/a' })).code, 'invalid')
  assert.equal(f.requests.length, 0)
})

function generatedResponse(size, onPull = () => {}, declared = true) {
  let sent = 0
  return new Response(new ReadableStream({ pull(controller) {
    onPull()
    if (sent === size) { controller.close(); return }
    const chunk = Buffer.alloc(Math.min(64 * 1024, size - sent), 0x20)
    if (sent === 0) PDF.copy(chunk)
    sent += chunk.length
    controller.enqueue(chunk)
  } }), { headers: { 'content-type': 'application/pdf', ...(declared ? { 'content-length': String(size) } : {}) } })
}

test('50 MiB Open boundary is streamed; larger Save As succeeds without buffering the file', async t => {
  const f = await fixture(t)
  const before = process.memoryUsage()
  let peakRss = before.rss, peakExternal = before.external
  const measure = () => { const value = process.memoryUsage(); peakRss = Math.max(peakRss, value.rss); peakExternal = Math.max(peakExternal, value.external) }
  f.fetchWith(() => generatedResponse(MAX_OPEN_BYTES, measure))
  assert.equal((await f.open()).ok, true)
  assert.equal((await fs.stat(f.opens[0])).size, MAX_OPEN_BYTES)
  f.fetchWith(() => generatedResponse(MAX_OPEN_BYTES + 1, measure))
  const declaredLimit = await f.open()
  assert.equal(declaredLimit.code, 'limit')
  assert.equal(declaredLimit.observedBytes, MAX_OPEN_BYTES + 1)
  f.fetchWith(() => generatedResponse(MAX_OPEN_BYTES + 1, measure, false))
  const streamedLimit = await f.open()
  assert.equal(streamedLimit.code, 'limit')
  assert.equal(streamedLimit.observedBytes, MAX_OPEN_BYTES + 1)
  assert.equal((await f.tempFiles()).length, 1)
  f.fetchWith(() => generatedResponse(MAX_OPEN_BYTES + 1024 * 1024, measure))
  assert.equal((await f.save()).ok, true)
  assert.equal((await fs.stat(f.target)).size, MAX_OPEN_BYTES + 1024 * 1024)
  assert.equal(f.opens.length, 1)
  t.diagnostic(`Generated 50 MiB Open / 51 MiB Save: peak RSS delta ${peakRss - before.rss} bytes; peak external-memory delta ${peakExternal - before.external} bytes. Streams used 64 KiB fixture chunks.`)
})

const ACTIVITY_SOURCE = { kind: 'ams360-activity-attachment', clientId: '42', activityId: 'transaction+id', ref: 'reference/id', refKind: 'attachment', filename: 'activity.pdf' }
const MARKETING_SOURCE = { kind: 'marketing-attachment', projectUid: 'project-uid', uid: 'attachment-uid', filename: 'marketing.pdf' }
const SMS_SOURCE = { kind: 'sms-attachment', uid: 'stored-sms-uid', filename: 'sms.pdf' }

test('activity detail and stored SMS issue one authenticated byte request for each explicit action', async t => {
  for (const source of [ACTIVITY_SOURCE, { ...ACTIVITY_SOURCE, refKind: 'data' }, SMS_SOURCE]) {
    const f = await fixture(t)
    assert.equal((await f.open(source)).ok, true)
    assert.equal((await f.save(source)).ok, true)
    assert.equal(f.requests.length, 2)
    const expected = source.kind === 'sms-attachment'
      ? `${BASE}/api/messaging/sms/attachments/stored-sms-uid/download`
      : `${BASE}/api/clients/42/ams360-activities/transaction%2Bid/attachments/reference%2Fid/data?kind=${source.refKind}`
    for (const [url, options] of f.requests) {
      assert.equal(url, expected)
      assert.equal(options.credentials, 'include')
      assert.equal(options.redirect, 'error')
    }
    assert.deepEqual(await fs.readFile(f.target), PDF)
  }
})

test('marketing reacquires a fresh project-scoped link after expiry and never uses the generic file owner', async t => {
  const f = await fixture(t)
  let links = 0
  f.fetchWith(url => {
    if (url === `${BASE}/api/marketing-projects/project-uid/attachments/attachment-uid/download`) return Response.json({ url: `https://sfo2.digitaloceanspaces.com/brinq/file?signature=${++links}` })
    return links === 1 ? new Response('expired signature', { status: 403 }) : pdf()
  })
  assert.equal((await f.open(MARKETING_SOURCE)).code, 'permission')
  assert.equal((await f.open(MARKETING_SOURCE)).ok, true)
  assert.equal((await f.save(MARKETING_SOURCE)).ok, true)
  assert.equal(links, 3)
  assert.equal(f.requests.length, 6)
  for (const [url] of f.requests) {
    assert.equal(new URL(url).origin, BASE)
    assert.equal(url.includes('/api/files/'), false)
  }
  assert.notEqual(f.requests[1][0], f.requests[3][0])
})

test('revoked access, removed marketing participants, and absent SMS storage never open or save error bytes', async t => {
  for (const source of [ACTIVITY_SOURCE, MARKETING_SOURCE, SMS_SOURCE]) {
    for (const [status, code] of [[401, 'session'], [403, 'permission'], [404, 'not-found']]) {
      const f = await fixture(t)
      f.fetchWith(() => Response.json({ detail: 'private provider data' }, { status }))
      for (const action of ['open', 'save']) {
        const result = await f[action](source)
        assert.equal(result.code, code)
        assert.equal(result.error.includes('private provider'), false)
      }
      assert.equal(f.requests.length, 2)
      assert.equal(f.opens.length, 0)
      assert.deepEqual(await f.tempFiles(), [])
      await assert.rejects(fs.stat(f.target), { code: 'ENOENT' })
    }
  }
})

test('legacy SMS URLs and cross-source descriptors are rejected before any request', async t => {
  const f = await fixture(t)
  for (const source of [
    { ...SMS_SOURCE, download_url: 'https://provider.test/old-file' },
    { ...SMS_SOURCE, uid: 'https://provider.test/old-file' },
    { ...ACTIVITY_SOURCE, documentId: 'DocAId' },
    { ...MARKETING_SOURCE, kind: 'brinq-file' },
  ]) assert.equal((await f.open(source)).code, 'invalid')
  assert.equal(f.requests.length, 0)
  assert.equal(f.opens.length, 0)
})

test('AMS provider errors use actionable controlled messages without reading raw details', async t => {
  for (const source of [SOURCE, { kind: 'ams360-attachment', clientId: '42', uid: 'stored' }, ACTIVITY_SOURCE]) {
    for (const [status, message] of [[400, /not configured/], [409, /reconnect/], [502, /Try again/]]) {
      const f = await fixture(t)
      f.fetchWith(() => new Response('secret token and provider details', { status }))
      const result = await f.open(source)
      assert.equal(result.code, 'provider')
      assert.match(result.error, message)
      assert.equal(result.error.includes('secret'), false)
      assert.equal(f.requests.length, 1)
      assert.equal(f.opens.length, 0)
    }
  }
})

test('stored SMS limit and storage failures retain corrective action without provider details', async t => {
  for (const status of [413, 503]) {
    const f = await fixture(t)
    f.fetchWith(() => new Response('private storage details', { status }))
    const result = await f.save(SMS_SOURCE)
    assert.equal(result.code, 'provider')
    assert.match(result.error, status === 413 ? /25 MiB.*RingCentral/ : /Try again later/)
    if (status === 413) assert.equal(result.limitBytes, 25 * 1024 * 1024)
    assert.equal(result.error.includes('private'), false)
    assert.equal(f.requests.length, 1)
    await assert.rejects(fs.stat(f.target), { code: 'ENOENT' })
  }
})
