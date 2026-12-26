const fs = require('fs')
const path = require('path')
const { randomUUID } = require('crypto')
const { Readable, Transform } = require('stream')
const { pipeline } = require('stream/promises')
const { SOURCE_KINDS, resolveSource, storageProxyUrl } = require('./file-sources')
const {
  responseFileInfo, ensurePrivateDirectory, markFileAsInternetOrigin,
  requiresInternetOriginProtection, readResponseWithLimit,
  isEmailFilename, isSafeOpenFilename, MAX_EMAIL_BYTES,
} = require('./attachment-files')

// Preserve the existing email Open envelope. Save As streams without this cap.
const MAX_OPEN_BYTES = 50 * 1024 * 1024
// The existing link owner returns one signed storage URL. 64 KiB gives that
// small JSON contract ample headroom while bounding malformed server responses.
const MAX_METADATA_BYTES = 64 * 1024
// viewInBrinq: email files can also be opened in Brinq's own viewer (`view`).
const CAPABILITIES = Object.freeze({ version: 1, sourceKinds: SOURCE_KINDS, cancellation: true, viewInBrinq: true })
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

class FileFailure extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra }
}
const fail = (code, message, extra) => { throw new FileFailure(code, message, extra) }
const canceled = () => fail('canceled', 'File operation canceled.')

async function cancelBody(response) {
  try { await response?.body?.cancel() } catch { /* Pipeline may already own or close the body. */ }
}

// `log(fields)` receives one line per operation: phase durations, source kind,
// file extension, size and outcome code. Never names, identifiers or URLs.
function createFileActions({ baseUrl, security, tempDir, showSaveDialog, openPath, openEmailFile,
  markOrigin = markFileAsInternetOrigin, platform = process.platform,
  scheduleCleanup, log = () => {}, now = () => performance.now(),
}) {
  const active = new Map()
  const origin = new URL(baseUrl).origin

  // `saving`: a disk that can't hold the mark (FAT32, exFAT, some network drives) still gets passive files
  // (PDF, pictures, text, audio). `filename` is then the name the person chose: its ending decides what opens it.
  async function protect(file, filename, saving = false) {
    const needed = requiresInternetOriginProtection(filename, platform)
    try { if (await markOrigin(file, origin) || !needed) return } catch {
      if (saving && !needed && isSafeOpenFilename(filename) && !isEmailFilename(filename)) return
    }
    fail('protection', saving ? 'Brinq couldn’t mark this file as coming from the internet, so it wasn’t saved. Choose a folder on this computer.'
      : 'Brinq couldn’t open this file safely. Use Save As and choose a folder on this computer.')
  }

  // An attachment inside an email shown in the viewer: the same rule as `save`, without a download.
  async function saveAttachment(target, content, stillAuthorized) {
    const stagingPath = stagingBeside(target)
    let created = false
    try {
      if (!stillAuthorized()) canceled()
      const handle = await fs.promises.open(stagingPath, 'wx', 0o600)
      created = true
      try { await handle.writeFile(content) } finally { await handle.close() }
      await protect(stagingPath, target, true)
      if (!stillAuthorized()) canceled()
      await fs.promises.rename(stagingPath, target)
      return { ok: true, code: 'ok', canceled: false, unsafe: false }
    } catch (error) {
      try { if (created) await fs.promises.rm(stagingPath, { force: true }) } catch { return cleanupFailure() }
      return failure(error)
    }
  }

  function cancel(event, operationId) {
    if (!security.validateSender(event)) return false
    const operation = active.get(event.sender)
    if (!operation || operation.id !== operationId || operation.frame !== event.senderFrame) return false
    operation.controller.abort()
    return true
  }

  async function perform(event, source, operationId, mode) {
    const started = now()
    const ms = {}
    // Only a known kind is logged; anything else could be renderer text.
    const facts = { mode, kind: SOURCE_KINDS.includes(source?.kind) ? source.kind : 'invalid' }
    const timed = async (phase, work) => {
      const at = now()
      try { return await work() } finally { ms[phase] = Math.round((ms[phase] || 0) + now() - at) }
    }
    const outcome = await performTimed(event, source, operationId, mode, { ms, facts, timed, started })
    try {
      log({ ...facts, outcome: outcome.code, ms: { ...ms, total: Math.round(now() - started) } })
    } catch { /* Diagnostics never change a file result. */ }
    return outcome
  }

  async function performTimed(event, source, operationId, mode, { ms, facts, timed, started }) {
    if (!security.validateSender(event)) return result('permission', 'This window cannot access native files.')
    const resolved = resolveSource(baseUrl, source)
    if (!resolved || !UUID.test(operationId)) return result('invalid', 'Invalid file request. Refresh the page and try again.')
    if (active.has(event.sender)) return result('busy', 'A file operation is in progress in this window. Try again when it finishes.')
    const operation = { id: operationId, frame: event.senderFrame, controller: new AbortController() }
    active.set(event.sender, operation)
    const signal = operation.controller.signal
    const stillAuthorized = security.captureSender(event)
    const check = () => { if (signal.aborted || !stillAuthorized()) canceled() }
    const abort = () => operation.controller.abort()
    const navigate = (_event, _url, sameDocument, mainFrame) => { if (mainFrame && !sameDocument) abort() }
    event.sender.on('destroyed', abort)
    event.sender.on('did-start-navigation', navigate)
    let response
    let stagingPath
    let stageCreated = false
    let retained = false

    async function fetchResponse(url) {
      check()
      const value = await event.sender.session.fetch(url, { credentials: 'include', redirect: 'error', signal })
      response = value
      check()
      if (value.redirected || (value.url && new URL(value.url).origin !== origin)) fail('network', 'The file request was redirected. Refresh and try again.')
      if (!value.ok) {
        if (value.status === 401) fail('session', 'Your session expired. Sign in and try again.')
        if (value.status === 403) fail('permission', 'You no longer have access to this file. Refresh the page or contact your administrator.')
        let body = null
        if ((value.status === 429 || (value.status === 404 && source.kind === 'ams360-document')) && (value.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
          try { body = JSON.parse((await readResponseWithLimit(value, MAX_METADATA_BYTES)).toString('utf8')) } catch { body = null }
          check()
        }
        if (value.status === 404) fail('not-found', documentMissMessage(body) || 'This file is no longer available. Refresh the page and try again.')
        if (value.status === 429) fail('rate-limit', rateLimitMessage(body))
        // The stored SMS owner enforces the existing 25 MiB upload/download cap.
        if (source.kind === 'sms-attachment' && value.status === 413) fail('provider', 'SMS attachment exceeds the 25 MiB (26,214,400 byte) download limit. Ask the sender for a smaller file or download it in RingCentral.', { limitBytes: 25 * 1024 * 1024 })
        if (source.kind === 'sms-attachment' && value.status === 503) fail('provider', 'The SMS attachment storage is unavailable. Try again later.')
        if (['ams360-attachment', 'ams360-document', 'ams360-activity-attachment'].includes(source.kind)) {
          const message = {
            400: 'AMS360 is not configured for this file. Ask your agency administrator to check the EMS integration and AMS360 web login in Agency settings, then retry.',
            409: 'AMS360 cannot provide this file yet. Ask your agency administrator to reconnect the AMS360 web login and check that this client is linked. Then retry; some attachments have no downloadable data.',
            502: 'AMS360 could not provide the file. Try again. If this continues, ask your agency administrator to check the AMS360 connection.',
          }[value.status]
          if (message) fail('provider', message)
        }
        fail('network', 'The file could not be downloaded. Try again.')
      }
      return value
    }

    try {
      // Validation and window checks before the first request.
      ms.prepare = Math.round(now() - started)
      if (resolved.storageLink) await timed('metadata', () => fetchResponse(resolved.url))
      else await timed('server', () => fetchResponse(resolved.url))
      if (resolved.storageLink) {
        if (!(response.headers.get('content-type') || '').toLowerCase().includes('application/json')) fail('session', 'The file link is unavailable. Sign in again and retry.')
        const declared = Number(response.headers.get('content-length') || 0)
        if (declared > MAX_METADATA_BYTES) fail('metadata', 'The file link response exceeds the 64 KiB metadata limit. Refresh and try again.', { limitBytes: MAX_METADATA_BYTES, observedBytes: declared })
        let metadata
        try { metadata = JSON.parse((await timed('metadata', () => readResponseWithLimit(response, MAX_METADATA_BYTES))).toString('utf8')) }
        catch (error) { check(); fail('metadata', 'The file link response is invalid or exceeds the 64 KiB metadata limit. Refresh and try again.', { limitBytes: MAX_METADATA_BYTES, ...(error.observedBytes ? { observedBytes: error.observedBytes } : {}) }) }
        const proxyUrl = storageProxyUrl(baseUrl, metadata?.url)
        if (!proxyUrl) fail('metadata', 'The file link is invalid. Refresh the page and try again.')
        await timed('server', () => fetchResponse(proxyUrl))
      }
      const info = responseFileInfo(response.headers, resolved.filename)
      const serverPhases = serverTiming(response.headers.get('server-timing'))
      if (serverPhases) facts.server = serverPhases
      // Only a known file type is logged: any other extension is part of a
      // name the user or a client chose (`report.client123`), so it is `other`.
      const extension = path.extname(info.filename).toLowerCase()
      facts.type = !extension ? 'none' : isSafeOpenFilename(info.filename) ? extension : 'other'
      const emailFile = isEmailFilename(info.filename)
      // Email files open in the OS default app like any other file; `view`
      // shows them in Brinq's viewer, which parses the whole file in memory.
      const local = mode !== 'save'
      if (mode === 'view' && !emailFile) fail('unsupported', 'Only .eml and .msg email files can be viewed in Brinq. Use Open or Save As.')
      const openLimit = mode === 'view' ? MAX_EMAIL_BYTES : MAX_OPEN_BYTES
      const activeMime = info.mime === 'text/html' || info.mime === 'application/xhtml+xml' || info.mime === 'application/json' || info.mime.endsWith('+json')
      if (!resolved.storageLink && activeMime && !info.attachment) fail('session', 'The server returned a page instead of a file. Sign in and try again.')
      if (local && !info.canOpen) fail('unsupported', 'This file type cannot be opened directly. Use Save As to save this file.')
      if (!response.body) fail('network', 'The file response was empty. Try again.')
      const headerLength = response.headers.get('content-length')
      const declared = headerLength === null ? null : Number(headerLength)
      if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) fail('network', 'The file size was invalid. Try again.')
      if (local && declared > openLimit) limit(declared, openLimit)
      let target
      if (mode === 'save') {
        const selection = await showSaveDialog(event.sender, { defaultPath: info.filename })
        check()
        if (selection.canceled || !selection.filePath) canceled()
        target = selection.filePath
        stagingPath = stagingBeside(target)
      } else {
        await ensurePrivateDirectory(tempDir)
        check()
        stagingPath = path.join(tempDir, `${randomUUID()}-${info.filename}`)
      }
      // Open exclusively before streaming so cleanup never deletes someone else's file.
      const handle = await fs.promises.open(stagingPath, 'wx', 0o600)
      stageCreated = true
      let total = 0
      let prefix = Buffer.alloc(0)
      const measure = new Transform({
        transform(chunk, _encoding, callback) {
          total += chunk.length
          if (prefix.length < 512) prefix = Buffer.concat([prefix, chunk.subarray(0, 512 - prefix.length)])
          if (local && total > openLimit) {
            callback(new FileFailure('limit', limitMessage(openLimit, total), { limitBytes: openLimit, observedBytes: total }))
          } else callback(null, chunk)
        },
      })
      await timed('download', () => pipeline(Readable.fromWeb(response.body), measure, handle.createWriteStream(), { signal }))
      facts.bytes = total
      check()
      // Fetch transparently decompresses encoded responses; their wire length is
      // not the decoded file length. Compare only identity-encoded responses.
      if (!response.headers.get('content-encoding') && declared !== null && total !== declared) fail('network', 'The file download was incomplete. Try again.')
      const text = prefix.toString('utf8').trimStart()
      if (!resolved.storageLink && (!info.attachment || !activeMime) && /^(?:<!doctype\s+html|<html\b|<body\b|\{\s*"(?:error|detail)"\s*:)/i.test(text)) fail('session', 'The server returned an error instead of a file. Sign in and try again.')
      if (local && /^(?:<!doctype\s+html|<html\b|<body\b|\{\s*"(?:error|detail)"\s*:)/i.test(text)) fail('unsupported', 'The downloaded content cannot be opened directly. Use Save As to save this file.')
      await timed('protect', () => local ? protect(stagingPath, info.filename) : protect(stagingPath, target, true))
      // Classic Outlook asks "save changes?" when it closes a writable .msg it
      // opened from disk; a read-only copy opens, forwards and closes without
      // it (USER check, Windows with classic Outlook, 2026-11-06). Best effort,
      // and before the last authority check, so a cancel or navigation during
      // it still stops the open.
      if (mode === 'open' && emailFile) await fs.promises.chmod(stagingPath, 0o444).catch(() => {})
      check()
      if (local) {
        const viewInBrinq = async () => {
          if (total > MAX_EMAIL_BYTES) limit(total, MAX_EMAIL_BYTES)
          let outcome
          try { outcome = await timed('viewer', () => openEmailFile(stagingPath, () => !signal.aborted && stillAuthorized())) }
          catch { /* Keep parser details out of the renderer. */ }
          if (outcome?.timings) Object.assign(ms, outcome.timings)
          if (signal.aborted || !stillAuthorized()) {
            outcome?.close?.()
            canceled()
          }
          if (outcome?.code === 'viewer-limit') fail('viewer-limit', outcome.error, { limit: outcome.limit, observed: outcome.observed })
          if (!outcome?.ok) fail('email-open', 'Brinq could not open this email file. Try again or use Save As to save it.')
          return { ok: true, code: 'ok', canceled: false, unsafe: false }
        }
        if (mode === 'view') {
          facts.handler = 'viewer'
          return await viewInBrinq()
        }
        // Email files go to whatever app the user set for them, like any other
        // file: Windows decides. With Brinq as that app, the file comes back
        // through the single-instance handoff; with none, Windows shows its
        // own picker. USER decision DEFAULT-APP (a), 2026-11-04.
        let error
        try { error = await timed('os_open', () => openPath(stagingPath)) } catch { error = true }
        if (error && emailFile) {
          // No mail app could take it; Brinq can still show it.
          facts.handler = 'viewer-fallback'
          check()
          return await viewInBrinq()
        }
        facts.handler = 'os'
        if (error) fail('os-open', 'No application could open this file. Install an application for this file type or use Save As.')
        retained = true
        scheduleCleanup(stagingPath)
      } else {
        await fs.promises.rename(stagingPath, target)
        retained = true
      }
      return { ok: true, code: 'ok', canceled: false, unsafe: false }
    } catch (error) {
      if (signal.aborted || !stillAuthorized()) return result('canceled', 'File operation canceled.')
      return failure(error)
    } finally {
      await cancelBody(response)
      let cleanupFailed = false
      if (stageCreated && !retained) {
        // Windows refuses to delete a read-only file (an email copy above).
        await fs.promises.chmod(stagingPath, 0o600).catch(() => {})
        await fs.promises.rm(stagingPath, { force: true }).catch(() => { cleanupFailed = true })
      }
      event.sender.removeListener('destroyed', abort)
      event.sender.removeListener('did-start-navigation', navigate)
      active.delete(event.sender)
      if (cleanupFailed) return cleanupFailure()
    }
  }
  return {
    open: (event, source, id) => perform(event, source, id, 'open'),
    view: (event, source, id) => perform(event, source, id, 'view'),
    save: (event, source, id) => perform(event, source, id, 'save'),
    saveAttachment,
    cancel,
  }
}

// AMS360 file routes report their own phases (backend app/core/server_timing.py).
// Keep only those fixed names with finite millisecond values.
const SERVER_PHASES = new Set(['ems_pre', 'ems_data', 'encode'])
function serverTiming(header) {
  if (typeof header !== 'string' || header.length > 512) return null
  const phases = {}
  for (const part of header.split(',')) {
    const match = part.trim().match(/^([a-z_]+);dur=(\d{1,9}(?:\.\d+)?)$/)
    if (match && SERVER_PHASES.has(match[1])) phases[match[1]] = Math.round(Number(match[2]))
  }
  return Object.keys(phases).length ? phases : null
}

// The backend's 429 body names the limit and the retry time, as the web
// downloader shows it (frontend utils/downloadFile.ts rateLimitMessage).
const RATE_LIMIT_PREFIX = 'Rate limit exceeded: '
function rateLimitMessage(body) {
  const fallback = 'Download limit reached. Try again shortly.'
  if (!body || typeof body !== 'object') return fallback
  const limit = typeof body.error === 'string' && body.error.startsWith(RATE_LIMIT_PREFIX)
    ? body.error.slice(RATE_LIMIT_PREFIX.length).trim().slice(0, 80) : ''
  const seconds = Number.isInteger(body.retry_after_seconds) && body.retry_after_seconds > 0 ? body.retry_after_seconds : null
  if (seconds === null) return limit ? `Download limit reached (${limit}). Try again shortly.` : fallback
  const wait = seconds < 90 ? (seconds === 1 ? '1 second' : `${seconds} seconds`) : `${Math.ceil(seconds / 60)} minutes`
  return `${limit ? `Download limit reached (${limit}).` : 'Download limit reached.'} Try again in ${wait}.`
}

// An AMS360 document that wasn't found: the server says whether it is gone, lies beyond the documents it can search, or
// couldn't be looked for to the end, and what to do (`DocumentSearch.miss_message`). Only those sentences are shown, no other
// detail (brinq-mono #1913).
function documentMissMessage(body) {
  const detail = body?.detail
  return typeof detail === 'string' && /^We couldn't [\x20-\x7e]{1,280}$/.test(detail) ? detail : null
}

function result(code, error, extra = {}) {
  return { ok: false, code, error, canceled: code === 'canceled', unsafe: code === 'unsupported', ...extra }
}
function failure(error) {
  if (error instanceof FileFailure) return result(error.code, error.message, error.extra)
  if (['EACCES', 'EPERM', 'EROFS'].includes(error?.code)) return result('permission', 'The file could not be written. Choose a writable folder and try again.')
  return result('network', 'The file could not be downloaded or saved. Check your connection and available disk space, then try again.')
}
function cleanupFailure() {
  return result('cleanup', 'The incomplete local copy could not be removed. Close applications using this file and try again.')
}
function stagingBeside(target) {
  return path.join(path.dirname(target), `.brinq-${randomUUID()}.partial`)
}
function limitMessage(limitBytes, observedBytes) {
  return `This file is ${observedBytes.toLocaleString('en-US')} bytes and exceeds the ${limitBytes / (1024 * 1024)} MiB (${limitBytes.toLocaleString('en-US')} byte) Open limit. Use Save As to save this file.`
}
function limit(observedBytes, limitBytes) {
  fail('limit', limitMessage(limitBytes, observedBytes), { limitBytes, observedBytes })
}

module.exports = { createFileActions, CAPABILITIES, MAX_OPEN_BYTES }
