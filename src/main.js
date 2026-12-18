const {
  app,
  BrowserWindow,
  WebContentsView,
  Tray,
  Menu,
  Notification,
  ipcMain,
  shell,
  dialog,
  screen,
  clipboard,
  powerMonitor,
  nativeImage,
} = require('electron')
const { randomUUID } = require('crypto')
const fs = require('fs')
const path = require('path')
const { pathToFileURL } = require('url')
const { autoUpdater } = require('electron-updater')
const config = require('./config')
const { isMode, modeUrl, visibleBounds, nextWindowBounds, boundsAtPoint, parseProtocolUrl, incomingNavigationUrl, createNavigationQueue } = require('./window-state')
const { createWindowSecurity } = require('./window-security')
const {
  isSafeOpenFilename,
  sanitizeDownloadName,
  truncateFilenameBytes,
  profileTempDir,
  ensurePrivateDirectory,
  cleanupProfileTemp,
  markFileAsInternetOrigin,
  requiresInternetOriginProtection,
  isEmailFilename,
  MAX_EMAIL_BYTES,
} = require('./attachment-files')
const { createFileActions, CAPABILITIES } = require('./file-actions')
const { createEmailDrag } = require('./email-drag')
const { parseEmailFile } = require('./email-file')
const { createUpdateStatus, headerView } = require('./update-status')
const { createUpdateSchedule } = require('./update-schedule')
const { sanitizedLogger } = require('./update-log')
const { guardWindowUnload } = require('./unload-guard')
const { createTabWindow } = require('./tab-window')
const { createTabWindows } = require('./tab-windows')
const { createPopoutWindows } = require('./popout-window')
const { createLinkMenu } = require('./link-menu')
const { createNativeNotifier } = require('./native-notifications')
const { installBrowserSignIn } = require('./browser-sign-in')
const { quitApp, installQuitApp, installQuitGuard, OTHER_WINDOWS_NOTICE } = require('./quit-app')
const { installStartupTabs } = require('./startup-tabs')

// Windows: set App User Model ID so notifications show "Brinq" not "electron.app.brinq"
if (process.platform === 'win32') {
  app.setAppUserModelId('Brinq')
}

// GPU / rendering flags
app.commandLine.appendSwitch('ignore-gpu-blocklist')
app.commandLine.appendSwitch('enable-gpu-rasterization')
app.commandLine.appendSwitch('enable-zero-copy')
app.commandLine.appendSwitch('enable-features', 'BackdropFilter')

const PRELOAD_PATH = path.join(__dirname, 'preload.js')
const SHELL_PRELOAD_PATH = path.join(__dirname, 'shell-preload.js')
const SHELL_URL = pathToFileURL(path.join(__dirname, 'shell', 'shell.html')).href
const POPOUT_PRELOAD_PATH = path.join(__dirname, 'popout-preload.js')
const POPOUT_HEADER_URL = pathToFileURL(path.join(__dirname, 'shell', 'popout.html')).href
// Windows loads the matching ICO frame for each title bar and taskbar size;
// a PNG window icon would be downscaled from 1024 px by the OS instead.
const WINDOW_ICON_PATH = path.join(
  __dirname,
  '../assets',
  process.platform === 'win32' ? 'icon.ico' : 'icon.png',
)
const BASE_URL = config.getBaseUrl()
const BASE_ORIGIN = new URL(BASE_URL).origin
const windowSecurity = createWindowSecurity({
  baseUrl: BASE_URL,
  preloadPath: PRELOAD_PATH,
  openExternal: (url) => shell.openExternal(url),
  BrowserWindow,
  screen,
})

// The main window hosts the tab strip; Home is its permanent base tab.
// tabWindow is that window; tabWindows also holds the secondary windows
// tabs were moved to, and routes each request to the window it belongs to.
let mainWindow = null
let tabWindow = null
let tray = null
const navigationQueue = createNavigationQueue()
let createTabWindowWith = null
const tabWindows = createTabWindows({
  create: (options) => createTabWindowWith(options),
  placement: (source, open) => {
    const displays = screen.getAllDisplays().map((display) => display.workArea)
    return nextWindowBounds({
      saved: config.getSecondaryWindowBounds(), source, open, workAreas: displays,
      primaryArea: screen.getPrimaryDisplay().workArea,
    })
  },
  onTabsChanged: (state) => startupTabs.onTabsChanged(state),
  isQuitting: () => !!app.isQuitting,
  // A tab with a Save As dialog open stays in its window.
  canMove: (contents) => !saveDialogs.has(contents),
  // Dropping a dragged tab: main reads the pointer itself. A window made
  // by a drop opens on the monitor the pointer is on; a window with a Save
  // As dialog open takes no dropped tab.
  cursorPoint: () => screen.getCursorScreenPoint(),
  placeAt: (source, point) => boundsAtPoint({ size: source, point, workArea: screen.getDisplayNearestPoint(point).workArea }),
  canReceive: (window) => !saveDialogOwners.has(window),
})
windowSecurity.setTabHost(tabWindows)
// App pop-out windows (activity, email pop-outs) get the main window's
// themed frame and a Desktop header; their page sits below it.
const popouts = createPopoutWindows({
  electron: { BrowserWindow, WebContentsView, screen },
  icon: WINDOW_ICON_PATH,
  headerPreloadPath: POPOUT_PRELOAD_PATH,
  headerUrl: POPOUT_HEADER_URL,
  theme: () => config.getTheme(),
  // As for every other window's page (browser-window-created below).
  guardUnload: (contents, window, stayed) => guardWindowUnload({
    window, contents, dialog, onStay: () => { stayed(); updates.cancelQuit(); startupTabs.resume() },
  }),
  isQuitting: () => !!app.isQuitting,
  requestQuit: () => app.quit(),
  // App pop-outs are children of the main window (brinq-mono #4113).
  parent: () => mainWindow,
})
windowSecurity.setPopoutHost(popouts)
// Brinq quits only from its main window: while another Brinq window has
// tabs, the quit is refused with a notice. Installed before the updater's
// and startup tabs' before-quit listeners, so a refused quit saves nothing.
installQuitGuard({
  app,
  blocked: () => tabWindows.blocksQuit(),
  onRefused: () => {
    // An update restart refused here (its own check passed a moment
    // before) is postponed now, not when its watchdog gives up.
    updates.cancelQuit()
    showMainWindow()
    const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined
    Promise.resolve(owner ? dialog.showMessageBox(owner, OTHER_WINDOWS_NOTICE) : dialog.showMessageBox(OTHER_WINDOWS_NOTICE)).catch(() => {})
  },
})
// Pages with a Save As dialog open; such a tab stays in its window until the
// dialog closes, since the dialog belongs to that window.
const saveDialogs = new Map()
// The windows those dialogs belong to.
const saveDialogOwners = new Map()
const countUp = (map, key) => map.set(key, (map.get(key) || 0) + 1)
const countDown = (map, key) => {
  const left = (map.get(key) || 0) - 1
  if (left > 0) map.set(key, left)
  else map.delete(key)
}

// Right-click on a Brinq link (sidebar navigation included): Open in new tab
// or Copy link. Pages are checked when the menu is requested, not at creation.
const linkMenu = createLinkMenu({
  security: windowSecurity,
  Menu,
  clipboard,
  openTab: (args) => tabWindows.openTab(args),
  canOpenTab: () => tabWindows.canOpenTab(),
  windowFor: (contents) => tabWindows.windowFor(contents) || popouts.windowFor(contents) || BrowserWindow.fromWebContents(contents),
})
app.on('web-contents-created', (_event, contents) => linkMenu.attach(contents))

let recoveryWindow = null
let intendedAppUrl = null
let recoveryRetry = null
// Home could not load; the recovery window explains it until a load succeeds.
let homeUnavailable = false
const RECOVERY_URL = pathToFileURL(path.join(__dirname, 'offline.html')).href
// Update records stay in the local log only, without URLs' queries or feeds.
const updateLog = sanitizedLogger(require('electron-log'))
const logUpdate = (event, fields) => updateLog.info(`[update] ${event} ${JSON.stringify(fields)}`)
// One line per native file operation. file-actions.js emits only fixed fields
// (kind, extension, size, outcome, phase ms), so the update sanitizer's
// 300-character cut is not applied.
const logFile = (fields) => require('electron-log').info(`[file] ${fields.mode} ${JSON.stringify(fields)}`)
const updates = createUpdateStatus({
  app, updater: autoUpdater, log: logUpdate,
  onCheckEnd: (result) => updateSchedule.record(result),
  // Other Brinq windows with tabs postpone the restart before anything closes.
  restartBlocked: () => tabWindows.blocksQuit(),
  abandonClose: () => {
    tabWindows.abandonQuit()
    startupTabs.resume()
  },
  onChange: (state) => {
    if (tray) updateTrayMenu()
    tabWindows.refreshUpdate()
    // Every validated app page, whether a tab or a pop-out window.
    for (const contents of windowSecurity.appContents()) contents.send('update-status', state)
  },
  restoreWindow: () => {
    if (!mainWindow || mainWindow.isDestroyed()) createWindow({ initialUrl: intendedAppUrl })
    showMainWindow()
    startupTabs.resume()
  },
})
const updateSchedule = createUpdateSchedule({ check: () => updates.check(), log: logUpdate })

// A window whose page holds unsaved work asks before closing; Stay also
// stops a quit or update restart. Tabs ask through the tab window.
app.on('browser-window-created', (_event, window) => {
  guardWindowUnload({ window, dialog, onStay: () => { updates.cancelQuit(); startupTabs.resume(); popouts.adoptAll() } })
})

// ---------------------------------------------------------------------------
// EML File Viewer — in-memory store and parser
// ---------------------------------------------------------------------------
const MAX_CONCURRENT_VIEWERS = 10
const fileViewerStore = new Map()
let pendingViewerCount = 0
let viewerCapErrorShown = false

// ---------------------------------------------------------------------------
// EML File Viewer — IPC validation and URL helpers
// ---------------------------------------------------------------------------
function validateFileViewerSender(event, viewerId) {
  return windowSecurity.validateViewerSender(event, fileViewerStore.get(viewerId))
}

// ---------------------------------------------------------------------------
// EML File Viewer — static IPC handlers (registered once at startup)
// ---------------------------------------------------------------------------
ipcMain.handle('get-file-email', (event, viewerId) => {
  if (
    typeof viewerId !== 'string' ||
    !validateFileViewerSender(event, viewerId)
  )
    return null
  return fileViewerStore.get(viewerId)?.metadata || null
})

ipcMain.handle(
  'save-file-attachment',
  async (event, viewerId, attachmentIndex) => {
    const stillAuthorized = windowSecurity.captureSender(event, ['viewer'])
    if (
      typeof viewerId !== 'string' ||
      !validateFileViewerSender(event, viewerId)
    ) {
      return { ok: false, canceled: false, error: 'Unauthorized sender.' }
    }

    if (
      typeof attachmentIndex !== 'number' ||
      !Number.isInteger(attachmentIndex) ||
      attachmentIndex < 0
    ) {
      return { ok: false, canceled: false, error: 'Invalid attachment index.' }
    }

    const stored = fileViewerStore.get(viewerId)
    const att = stored?.rawAttachments?.[attachmentIndex]
    if (!att) {
      return { ok: false, canceled: false, error: 'Attachment not found.' }
    }

    const viewer = BrowserWindow.fromWebContents(event.sender)
    if (!viewer || viewer.isDestroyed()) {
      return { ok: false, canceled: false, error: 'Viewer window closed.' }
    }

    const { canceled, filePath: savePath } = await dialog.showSaveDialog(
      viewer,
      {
        defaultPath: sanitizeDownloadName(att.filename, attachmentIndex),
      },
    )
    if (canceled || !savePath) {
      return { ok: false, canceled: true }
    }

    try {
      if (!stillAuthorized()) {
        return { ok: false, canceled: true, error: 'Window navigated or closed.' }
      }
      await fs.promises.writeFile(savePath, att.content)
      return { ok: true, canceled: false }
    } catch (err) {
      return {
        ok: false,
        canceled: false,
        error: err?.message || 'Failed to save attachment.',
      }
    }
  },
)

const BRINQ_TEMP_DIR = profileTempDir(app.getPath('temp'), app.getPath('userData'))

function ensurePrivateTempDir() {
  return ensurePrivateDirectory(BRINQ_TEMP_DIR)
}

// Opened attachments and dragged emails share one retention owner (temp-cleanup.js).
const { scheduleTempCleanup: scheduleSyncedAttachmentCleanup, retryUnlink } = require('./temp-cleanup')

ipcMain.handle(
  'open-file-attachment',
  async (event, viewerId, attachmentIndex) => {
    const stillAuthorized = windowSecurity.captureSender(event, ['viewer'])
    if (
      typeof viewerId !== 'string' ||
      !validateFileViewerSender(event, viewerId)
    ) {
      return { ok: false, error: 'Unauthorized sender.', unsafe: false }
    }

    if (
      typeof attachmentIndex !== 'number' ||
      !Number.isInteger(attachmentIndex) ||
      attachmentIndex < 0
    ) {
      return { ok: false, error: 'Invalid attachment index.', unsafe: false }
    }

    const stored = fileViewerStore.get(viewerId)
    const att = stored?.rawAttachments?.[attachmentIndex]
    if (!att) {
      return { ok: false, error: 'Attachment not found.', unsafe: false }
    }

    const safeName = sanitizeDownloadName(att.filename, attachmentIndex)
    const ext = path.extname(safeName).toLowerCase()

    if (!isSafeOpenFilename(safeName)) {
      return {
        ok: false,
        unsafe: true,
        error: `Cannot open .${ext.slice(1)} files directly. Use "Save As" instead.`,
      }
    }

    let tempPath
    let tempCreated = false
    try {
      await ensurePrivateTempDir()
      tempPath = path.join(
        BRINQ_TEMP_DIR,
        `${randomUUID()}-${truncateFilenameBytes(safeName, 180)}`,
      )
      const handle = await fs.promises.open(tempPath, 'wx', 0o600)
      tempCreated = true
      try {
        await handle.writeFile(att.content)
      } finally {
        await handle.close()
      }

      try {
        const protectedByOs = await markFileAsInternetOrigin(
          tempPath,
          BASE_ORIGIN,
        )
        if (!protectedByOs && requiresInternetOriginProtection(safeName)) {
          retryUnlink(tempPath, 1)
          return {
            ok: false,
            unsafe: true,
            error: 'This file type must be saved before it can be opened.',
          }
        }
      } catch (err) {
        if (requiresInternetOriginProtection(safeName)) {
          retryUnlink(tempPath, 1)
          return {
            ok: false,
            unsafe: true,
            error: 'Could not apply OS security protections. Use "Save As" instead.',
          }
        }
        console.warn('Could not mark attachment as Internet-originated:', err)
      }

      // A read-only copy, so classic Outlook does not ask to save changes when
      // the email closes (see file-actions.js); before the authority check.
      if (isEmailFilename(safeName)) await fs.promises.chmod(tempPath, 0o444).catch(() => {})
      if (!stillAuthorized()) {
        retryUnlink(tempPath, 1)
        return { ok: false, unsafe: false, error: 'Window navigated or closed.' }
      }
      // Attached emails open in the user's default mail app like other files:
      // Windows decides, showing its picker when none is set. The Brinq
      // viewer shows them only when no app could open them.
      const errorMessage = await shell.openPath(tempPath)
      if (!errorMessage) {
        // The other app may still be starting, or keep the file open, after
        // this viewer closes: keep the copy as long as any native Open's.
        scheduleSyncedAttachmentCleanup(tempPath)
        return { ok: true }
      }
      if (!isEmailFilename(safeName)) {
        retryUnlink(tempPath, 1)
        return { ok: false, error: 'No application could open this file. Use Save As instead.', unsafe: false }
      }
      if (att.content.length > MAX_EMAIL_BYTES) {
        retryUnlink(tempPath, 1)
        return { ok: false, unsafe: false, error: `This email file is ${att.content.length.toLocaleString('en-US')} bytes and exceeds the ${MAX_EMAIL_BYTES / (1024 * 1024)} MiB (${MAX_EMAIL_BYTES.toLocaleString('en-US')} byte) Brinq viewer limit. Use Save As instead.` }
      }
      const outcome = await openEmailFile(tempPath, { showError: false, stillAuthorized })
      retryUnlink(tempPath, 1)
      if (!stillAuthorized()) {
        outcome.close?.()
        return { ok: false, unsafe: false, error: 'Window navigated or closed.' }
      }
      if (outcome.code === 'viewer-limit') return { ok: false, unsafe: false, error: outcome.error }
      return outcome.ok ? { ok: true } : { ok: false, unsafe: false, error: 'Brinq could not open this email file. Use Save As instead.' }
    } catch (err) {
      if (tempCreated) retryUnlink(tempPath, 1)
      return {
        ok: false,
        unsafe: false,
        error: err?.message || 'Failed to open attachment.',
      }
    }
  },
)

// Authenticated remote files share one cancellable streaming owner.
const fileActions = createFileActions({
  baseUrl: BASE_URL,
  security: windowSecurity,
  tempDir: BRINQ_TEMP_DIR,
  showSaveDialog: async (contents, options) => {
    // A tab or pop-out page belongs to its window, which fromWebContents
    // cannot see.
    const owner = tabWindows.windowFor(contents) || popouts.windowFor(contents) || BrowserWindow.fromWebContents(contents)
    if (!owner || owner.isDestroyed()) return { canceled: true }
    countUp(saveDialogs, contents)
    countUp(saveDialogOwners, owner)
    try {
      return await dialog.showSaveDialog(owner, options)
    } finally {
      countDown(saveDialogs, contents)
      countDown(saveDialogOwners, owner)
    }
  },
  openPath: (file) => shell.openPath(file),
  openEmailFile: (file, stillAuthorized) => openEmailFile(file, { showError: false, stillAuthorized }),
  scheduleCleanup: scheduleSyncedAttachmentCleanup,
  log: logFile,
})
ipcMain.handle('open-file', (event, source, id) => fileActions.open(event, source, id))
ipcMain.handle('view-file', (event, source, id) => fileActions.view(event, source, id))
ipcMain.handle('save-file-as', (event, source, id) => fileActions.save(event, source, id))
ipcMain.handle('cancel-file-operation', (event, id) => fileActions.cancel(event, id))
ipcMain.handle('file-capabilities', (event) => validateSender(event) ? CAPABILITIES : null)

// Drag the open email out as an .eml file (Windows). The icon loads once; an
// empty image keeps the page's grip from ever reporting ready.
let emailDragIcon = null
const emailDrag = createEmailDrag({
  baseUrl: BASE_URL,
  security: windowSecurity,
  tempDir: BRINQ_TEMP_DIR,
  scheduleCleanup: scheduleSyncedAttachmentCleanup,
  // Loaded on first use (after app ready), then reused.
  icon: () => (emailDragIcon ??= nativeImage.createFromPath(path.join(__dirname, '../assets/drag-email.png'))),
  log: (fields) => logFile({ mode: 'drag', ...fields }),
})
ipcMain.handle('email-drag-prepare', (event, uid) => emailDrag.prepare(event, uid))
// startDrag runs synchronously inside this handler, while the renderer's dragstart is still current.
ipcMain.handle('email-drag-start', (event, uid) => emailDrag.start(event, uid))

// Old frontend versions retain their result fields and fixed email methods.
for (const [channel, action] of [['open-email-attachment', 'open'], ['save-email-attachment', 'save']]) {
  ipcMain.handle(channel, (event, emailUid, attachmentId, filename) =>
    fileActions[action](event, { kind: 'synced-email-attachment', emailUid, attachmentId, filename }, randomUUID()))
}

// ---------------------------------------------------------------------------
// EML File Viewer — open file in popup window
// ---------------------------------------------------------------------------
async function openEmailFile(filePath, { showError = true, stillAuthorized = () => true } = {}) {
  if (fileViewerStore.size + pendingViewerCount >= MAX_CONCURRENT_VIEWERS) {
    const observed = fileViewerStore.size + pendingViewerCount
    const error = `There are ${observed} email viewers open or loading (limit ${MAX_CONCURRENT_VIEWERS}). Close an email viewer and try again.`
    if (showError && !viewerCapErrorShown) {
      viewerCapErrorShown = true
      dialog.showErrorBox('Too many viewers open', error)
      process.nextTick(() => { viewerCapErrorShown = false })
    }
    return { ok: false, code: 'viewer-limit', error, limit: MAX_CONCURRENT_VIEWERS, observed }
  }

  pendingViewerCount++
  let viewer = null
  let viewerId = null
  let registered = false

  // Phase durations for the file-open log line (no content).
  const timings = {}
  try {
    const parseStarted = performance.now()
    const result = await parseEmailFile(filePath)
    timings.parse = Math.round(performance.now() - parseStarted)
    if (!stillAuthorized()) throw new Error('File operation canceled.')
    viewerId = randomUUID()
    const windowStarted = performance.now()

    viewer = new BrowserWindow({
      width: 1100,
      height: 700,
      title: result.metadata.subject,
      autoHideMenuBar: true,
      icon: WINDOW_ICON_PATH,
      backgroundColor: '#0a0a0f',
      show: false,
      webPreferences: {
        preload: PRELOAD_PATH,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })

    fileViewerStore.set(viewerId, {
      ...result,
      windowId: viewer.webContents.id,
    })
    pendingViewerCount--
    registered = true

    let ready = false
    let loaded = false
    viewer.once('ready-to-show', () => {
      ready = true
      if (loaded) viewer.show()
    })

    // Keyboard shortcuts for document viewer
    viewer.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return
      const isAccel = input.control || input.meta
      if (!isAccel) return

      const key = input.key.toLowerCase()
      if (key === 'w') {
        event.preventDefault()
        viewer.close()
      } else if (key === 'p') {
        event.preventDefault()
        viewer.webContents.print()
      }
    })

    const viewerUrl = `${BASE_URL}/email/file-viewer?viewerId=${viewerId}`

    windowSecurity.register(viewer.webContents, 'viewer', viewerUrl, viewer)

    try {
      await viewer.loadURL(viewerUrl)
    } catch (loadErr) {
      // ERR_ABORTED (-3) means our will-navigate handler blocked a navigation.
      // This can only happen AFTER the page's JavaScript ran (triggering the
      // redirect we blocked), so the page loaded successfully. Non-abort errors
      // (ERR_CONNECTION_REFUSED, ERR_NAME_NOT_RESOLVED, etc.) indicate real
      // failures where the page never loaded.
      const isAbort =
        loadErr &&
        (String(loadErr.message || '').includes('ERR_ABORTED') ||
          String(loadErr.code) === '-3')
      if (!isAbort) throw loadErr
    }

    if (!stillAuthorized()) throw new Error('File operation canceled.')
    timings.window = Math.round(performance.now() - windowStarted)
    loaded = true
    if (ready) viewer.show()

    viewer.once('closed', () => {
      fileViewerStore.delete(viewerId)
      maybeQuitAfterFileViewerClose()
    })
    return { ok: true, timings, close: () => { if (!viewer.isDestroyed()) viewer.destroy() } }
  } catch (err) {
    if (!registered) pendingViewerCount--
    if (viewerId) fileViewerStore.delete(viewerId)
    if (viewer && !viewer.isDestroyed()) viewer.destroy()
    if (showError) {
      dialog.showErrorBox(
        'Could not open email file',
        err.message || 'Unknown error.',
      )
    }
    return { ok: false, code: 'email-open' }
  }
}

// ---------------------------------------------------------------------------
// EML File Viewer — OS file-open event wiring
// ---------------------------------------------------------------------------
const pendingEmailFiles = []
const pendingEmailFileSet = new Set()
let launchedForFileViewerOnly = false

function normalizeEmailFilePath(candidate) {
  if (!candidate || typeof candidate !== 'string') return null
  const resolved = path.resolve(candidate)
  const ext = path.extname(resolved).toLowerCase()
  if (ext !== '.eml' && ext !== '.msg') return null
  try {
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile())
      return null
  } catch {
    return null
  }
  return resolved
}

function extractEmailFilesFromArgv(argv) {
  return [...new Set(argv.map(normalizeEmailFilePath).filter(Boolean))]
}

function queueEmailFiles(filePaths) {
  for (const filePath of filePaths) {
    if (pendingEmailFileSet.has(filePath)) continue
    pendingEmailFileSet.add(filePath)
    pendingEmailFiles.push(filePath)
  }
}

function maybeQuitAfterFileViewerClose() {
  if (!launchedForFileViewerOnly) return
  if (fileViewerStore.size > 0) return
  if (mainWindow && mainWindow.isVisible()) return
  app.quit()
}

// Check for .eml file paths in argv before app is ready
const startupFiles = extractEmailFilesFromArgv(process.argv)
if (startupFiles.length > 0) {
  launchedForFileViewerOnly = true
  queueEmailFiles(startupFiles)
}

// macOS: open-file event — register before app.on('ready'), just like open-url
app.on('open-file', (event, filePath) => {
  event.preventDefault()
  const normalized = normalizeEmailFilePath(filePath)
  if (!normalized) return
  if (app.isReady()) {
    openEmailFile(normalized)
  } else {
    launchedForFileViewerOnly = true
    queueEmailFiles([normalized])
  }
})

// ---------------------------------------------------------------------------
// Single instance lock
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    // Check for .eml file paths first — open viewers without showing main window
    const emlFiles = extractEmailFilesFromArgv(argv)
    if (emlFiles.length > 0) {
      for (const fp of emlFiles) openEmailFile(fp)
      return
    }

    // Windows: protocol URLs arrive via argv on second instance
    const protocolArg = argv.find(
      (a) => a.startsWith('mailto:') || a.startsWith('brinq:'),
    )
    if (protocolArg) handleProtocolUrl(protocolArg)
    if (mainWindow) {
      launchedForFileViewerOnly = false
      showMainWindow()
    }
  })
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function getModeUrl() {
  return modeUrl(BASE_URL, config.getMode())
}

// Home owns every single-page duty: mail links, notifications, mode, recovery.
function homeContents() {
  const contents = tabWindow?.available() ? tabWindow.home : null
  return contents && !contents.isDestroyed() ? contents : null
}

function isOnEmailsRoute() {
  const home = homeContents()
  if (!home) return false
  try {
    const current = new URL(home.getURL())
    return current.pathname === '/emails'
  } catch {
    return false
  }
}

function isOnLoginPage() {
  const home = homeContents()
  if (!home) return false
  try {
    const current = new URL(home.getURL())
    return current.pathname === '/login'
  } catch {
    return false
  }
}

function drainPendingPayloads() {
  const contents = homeContents()
  if (!contents || navigationQueue.isNavigating() || !isOnEmailsRoute()) return
  const frame = contents.mainFrame
  if (!windowSecurity.validateSender({ sender: contents, senderFrame: frame }, ['main'])) return
  navigationQueue.drain(frame, (channel, data) => contents.send(channel, data))
}

function routePendingPayloads() {
  const home = homeContents()
  if (!home || navigationQueue.isNavigating() || !navigationQueue.hasPending()) return
  const target = incomingNavigationUrl(home.getURL(), BASE_URL, config.getMode())
  if (target) home.loadURL(target).catch(() => {})
  else drainPendingPayloads()
}

// Mail links and notification clicks land on Home, so show it.
function queuePayload(channel, data) {
  navigationQueue.push(channel, data)
  tabWindow?.selectHome()
  routePendingPayloads()
}

// Protocols activate Brinq or compose email; they never select an arbitrary URL.
function handleProtocolUrl(url) {
  const payload = parseProtocolUrl(url)
  if (!payload) return
  if (mainWindow) {
    launchedForFileViewerOnly = false
    showMainWindow()
  }
  if (payload.type === 'mailto') queuePayload('mailto', payload.data)
  if (payload.type === 'browser-sign-in') browserSignIn?.receive(payload.data)
}

// Register Brinq-owned deep links only. Do not register as the system
// mailto: handler; Outlook and AMS360 depend on that association.
app.setAsDefaultProtocolClient('brinq')

// Versions before 1.2.4 claimed mailto: and uninstalling never removed it.
// Electron only deletes the per-user key while it still points at this exe,
// so a user's own choice or a vendor repair to Outlook is left alone.
if (process.platform === 'win32') app.removeAsDefaultProtocolClient('mailto')

// macOS: protocol URLs arrive via open-url event
app.on('open-url', (event, url) => {
  event.preventDefault()
  handleProtocolUrl(url)
})

// ---------------------------------------------------------------------------
// Window creation
// ---------------------------------------------------------------------------
// Recovery owns a local window and only retries the last approved app route.
function approvedAppUrl(value) {
  try {
    const url = new URL(value)
    return url.origin === BASE_ORIGIN && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
  } catch { return false }
}

function showMainWindow() {
  // A quit stopped by another window can leave no main window; rebuild it.
  if (!recoveryWindow && (!mainWindow || mainWindow.isDestroyed()) && app.isReady()) {
    createWindow({ initialUrl: intendedAppUrl })
  }
  tabWindow?.ensureHome()
  const window = recoveryWindow && !recoveryWindow.isDestroyed() ? recoveryWindow : mainWindow
  if (!window || window.isDestroyed()) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

function showRecovery() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  homeUnavailable = true
  mainWindow.hide()
  if (recoveryWindow && !recoveryWindow.isDestroyed()) { showMainWindow(); return }
  const window = new BrowserWindow({
    width: 520, height: 340, show: false, autoHideMenuBar: true, title: 'Brinq',
    webPreferences: {
      preload: path.join(__dirname, 'recovery-preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  })
  recoveryWindow = window
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  window.webContents.on('will-redirect', (event) => event.preventDefault())
  window.once('ready-to-show', () => window.show())
  window.on('close', (event) => {
    if (!app.isQuitting) { event.preventDefault(); window.hide() }
  })
  window.once('closed', () => {
    if (recoveryWindow === window) recoveryWindow = null
  })
  window.loadURL(RECOVERY_URL).catch(() => {})
  if (tray) updateTrayMenu()
}

function validateRecoverySender(event) {
  try {
    const contents = recoveryWindow?.webContents
    const frame = event.senderFrame
    return !!contents && !recoveryWindow.isDestroyed() && !contents.isDestroyed() &&
      event.sender === contents && frame === contents.mainFrame && !frame.detached &&
      frame.parent === null && frame.url === RECOVERY_URL && contents.getURL() === RECOVERY_URL
  } catch { return false }
}

function retryMainWindow() {
  if (recoveryRetry) return recoveryRetry
  const home = homeContents()
  if (!home || !approvedAppUrl(intendedAppUrl)) {
    return Promise.resolve({ ok: false, error: 'Brinq could not reconnect. Reopen the app and try again.' })
  }
  recoveryRetry = home.loadURL(intendedAppUrl)
    .then(() => ({ ok: true }))
    .catch(() => ({ ok: false, error: 'Still unable to connect. Check your connection and try again.' }))
    .finally(() => { recoveryRetry = null })
  return recoveryRetry
}

ipcMain.handle('retry-app-load', (event) => {
  if (!validateRecoverySender(event)) return { ok: false, error: 'Unauthorized sender.' }
  return retryMainWindow()
})

// Home's page keeps the single-window duties it had before tabs existed.
function attachHome(contents, target) {
  contents.on('did-start-navigation', (_event, url, inPlace, isMainFrame) => {
    if (isMainFrame && !inPlace) {
      navigationQueue.navigationStarted()
      if (approvedAppUrl(url)) intendedAppUrl = url
    }
  })
  contents.on('did-frame-navigate', (_event, _url, _code, _text, isMainFrame) => {
    if (isMainFrame) navigationQueue.navigationCommitted()
  })
  // A navigation that never commits (a mailto:, tel: or download link) ends
  // without did-frame-navigate; Home keeps its page and listeners, so resume.
  contents.on('did-stop-loading', () => {
    if (navigationQueue.navigationEnded()) routePendingPayloads()
  })
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) {
      if (approvedAppUrl(url)) intendedAppUrl = url
      routePendingPayloads()
    }
  })
  contents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || url !== intendedAppUrl || !approvedAppUrl(url)) return
    navigationQueue.navigationEnded()
    showRecovery()
  })
  contents.on('render-process-gone', () => {
    navigationQueue.navigationEnded()
    showRecovery()
  })
  contents.on('did-finish-load', () => {
    if (!validateSender({ sender: contents, senderFrame: contents.mainFrame })) return
    homeUnavailable = false
    if (recoveryWindow) {
      recoveryWindow.destroy()
      recoveryWindow = null
      if (tray) updateTrayMenu()
      showMainWindow()
    }
    if (isOnLoginPage()) clearBadge()
    routePendingPayloads()
  })
  intendedAppUrl = target
  contents.loadURL(target).catch(() => {})
}

function createWindow({ showOnReady = true, initialUrl = null } = {}) {
  const bounds = visibleBounds(config.getWindowBounds(), screen.getAllDisplays().map((display) => display.workArea), screen.getPrimaryDisplay().workArea)
  let firstHomeUrl = approvedAppUrl(initialUrl) ? initialUrl : navigationQueue.hasPending() ? modeUrl(BASE_URL, config.getMode(), true) : getModeUrl()

  // Every tab window shares these settings; only the main one has Home.
  createTabWindowWith = (options) => {
    const created = buildTabWindow(options)
    // A secondary window's place is remembered for the next one.
    if (!options.primary) {
      const save = () => {
        const host = created.window
        if (!host.isDestroyed() && !host.isMinimized() && !host.isMaximized() && !host.isFullScreen()) {
          config.setSecondaryWindowBounds(host.getBounds())
        }
      }
      created.window.on('resize', save)
      created.window.on('move', save)
    }
    return created
  }
  const buildTabWindow = ({
    primary, bounds: windowBounds, theme, onNewWindow, onCloseWindow, beforeQuitClose, canMove, movesHeld, onTabsChanged, onDragEnd,
  }) => createTabWindow({
    electron: { BrowserWindow, WebContentsView, dialog, Menu, clipboard },
    security: windowSecurity,
    bounds: windowBounds,
    icon: WINDOW_ICON_PATH,
    preloadPath: PRELOAD_PATH,
    shellPreloadPath: SHELL_PRELOAD_PATH,
    shellUrl: SHELL_URL,
    openExternal: (url) => shell.openExternal(url),
    theme,
    primary,
    onNewWindow,
    onCloseWindow,
    beforeQuitClose,
    canMove,
    movesHeld,
    onDragEnd,
    // + and Ctrl+T open the page Home is showing, in any window.
    newTabUrl: () => {
      const home = homeContents()
      const url = home ? home.getURL() : ''
      return approvedAppUrl(url) ? url : getModeUrl()
    },
    onTheme: (value) => config.setTheme(value),
    onHome: (contents, lastUrl) => {
      const target = approvedAppUrl(lastUrl) ? lastUrl : firstHomeUrl || getModeUrl()
      firstHomeUrl = null
      browserSignIn?.watchHome(contents)
      attachHome(contents, target)
    },
    isQuitting: () => !!app.isQuitting,
    requestQuit: () => app.quit(),
    updateView: () => headerView(updates.getState()),
    // Fixed commands from the validated strip; the owner checks readiness.
    onUpdateCommand: (command) => {
      if (command === 'restart-update') updates.restart()
      else updates.check({ manual: true })
    },
    // Startup tabs record every window's tabs (addresses only), through
    // tabWindows, for next launch.
    onTabsChanged,
    onQuitStopped: () => {
      updates.cancelQuit()
      startupTabs.resume()
      // A quit's closes can part pop-outs from the main window (macOS).
      popouts.adoptAll()
      // Quitting closed the recovery window; bring it back if Home still
      // cannot load, rather than showing Home's error page.
      if (homeUnavailable) showRecovery()
      else showMainWindow()
    },
  })
  tabWindow = tabWindows.addPrimary({ bounds, theme: config.getTheme() })
  const window = tabWindow.window
  mainWindow = window
  // Watched from before it shows; pop-outs left without a parent (a quit
  // closed the last main window) become its children once it shows
  // (brinq-mono #4113).
  popouts.adoptAll()

  tabWindow.onceReady(() => {
    if (showOnReady && !recoveryWindow && !window.isDestroyed()) window.show()
  })

  // Save window bounds on move/resize
  const saveBounds = () => {
    if (!window.isMinimized() && !window.isMaximized()) {
      config.setWindowBounds(window.getBounds())
    }
  }
  window.on('resize', saveBounds)
  window.on('move', saveBounds)

  window.once('closed', () => {
    if (mainWindow === window) {
      mainWindow = null
      tabWindow = null
    }
  })
}

// View menu actions act on the selected tab in the main window and on the
// focused window anywhere else (email pop-outs, viewers).
function buildAppMenu() {
  const run = (action, apply) => (_item, window) => {
    const owner = window ? tabWindows.forHost(window) : null
    if (owner) return owner.dispatch(action)
    // A pop-out window's page is a view; its own page is empty.
    const contents = (window && popouts.pageFor(window)) || window?.webContents
    if (contents && !contents.isDestroyed()) apply(contents)
  }
  const zoom = (delta) => (contents) => contents.setZoomLevel(delta === 0 ? 0 : contents.getZoomLevel() + delta)
  return Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: run('reload', (c) => c.reload()) },
        { label: 'Force Reload', accelerator: 'CmdOrCtrl+Shift+R', click: run('reload-hard', (c) => c.reloadIgnoringCache()) },
        { label: 'Toggle Developer Tools', accelerator: process.platform === 'darwin' ? 'Alt+Cmd+I' : 'Ctrl+Shift+I', click: run('devtools', (c) => c.toggleDevTools()) },
        { type: 'separator' },
        { label: 'Actual Size', accelerator: 'CmdOrCtrl+0', click: run('zoom-reset', zoom(0)) },
        { label: 'Zoom In', accelerator: 'CmdOrCtrl+=', click: run('zoom-in', zoom(0.5)) },
        { label: 'Zoom Out', accelerator: 'CmdOrCtrl+-', click: run('zoom-out', zoom(-0.5)) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ])
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------
function createTray() {
  // Pass the ICO path unresized so Windows picks the hand-tuned frame for
  // the current tray size and DPI.
  const iconFile =
    process.platform === 'win32' ? 'icon.ico' : 'tray-icon.png'
  tray = new Tray(path.join(__dirname, '../assets', iconFile))
  tray.setToolTip('Brinq Mail')

  updateTrayMenu()
}

function updateTrayMenu() {
  const currentMode = config.getMode()
  const update = updates.getState()
  const restarting = update.phase === 'restarting'
  const updateLabel = restarting ? 'Updating… Brinq will reopen' : {
    idle: 'Check for updates', checking: 'Checking for updates…',
    'up-to-date': 'Brinq is up to date. Check again',
    downloading: `Downloading update (${Math.round(update.percent || 0)}%)`,
    ready: 'Update ready to install', error: 'Update failed. Check again',
    unavailable: 'Updates require an installed app',
  }[update.status]
  const menu = Menu.buildFromTemplate([
    {
      label: 'Open Brinq',
      click: () => {
        launchedForFileViewerOnly = false
        showMainWindow()
      },
    },
    { type: 'separator' },
    {
      label: 'Mail Mode',
      type: 'radio',
      checked: currentMode === 'email',
      click: () => switchMode('email'),
    },
    {
      label: 'Full App Mode',
      type: 'radio',
      checked: currentMode === 'full',
      click: () => switchMode('full'),
    },
    { type: 'separator' },
    {
      label: `Version ${app.getVersion()}`,
      enabled: false,
    },
    ...(recoveryWindow ? [{ label: 'Retry connection', click: () => retryMainWindow() }] : []),
    {
      label: updateLabel,
      enabled: ['idle', 'up-to-date', 'error'].includes(update.status),
      click: () => updates.check({ manual: true }),
    },
    {
      label: 'Restart to update (Brinq reopens)',
      enabled: update.status === 'ready' && !restarting,
      click: () => updates.restart(),
    },
    {
      label: 'Quit',
      click: () => quitApp(app),
    },
  ])
  tray.setContextMenu(menu)
}

function desktopState() {
  return { mode: config.getMode(), version: app.getVersion(), startup: config.getStartup() }
}

let modeChangeInProgress = false

async function switchMode(mode) {
  if (!isMode(mode)) return { ok: false, error: 'Choose Mail Mode or Full App Mode.' }
  if (modeChangeInProgress) {
    return { ok: false, state: desktopState(), error: 'A mode change is already in progress. Please try again after it finishes.' }
  }
  const previousMode = config.getMode()
  modeChangeInProgress = true
  try {
    // The destination reads Desktop state while mounting, before loadURL resolves.
    config.setMode(mode)
    updateTrayMenu()
    const home = homeContents()
    if (!home) throw new Error('Brinq is not open.')
    tabWindow.selectHome()
    await home.loadURL(modeUrl(BASE_URL, mode))
    return { ok: true, state: desktopState() }
  } catch {
    config.setMode(previousMode)
    updateTrayMenu()
    return { ok: false, state: desktopState(), error: 'Could not open the selected mode. Please try again.' }
  } finally {
    modeChangeInProgress = false
  }
}

// ---------------------------------------------------------------------------
// IPC handlers (with sender origin validation)
// ---------------------------------------------------------------------------
function validateSender(event) {
  return windowSecurity.validateSender(event)
}

// Browser sign-in is Windows-only: Desktop ships no brinq: registration elsewhere.
const browserSignIn = process.platform === 'win32'
  ? installBrowserSignIn({
    ipcMain,
    security: windowSecurity,
    homeContents: () => homeContents(),
    selectHome: () => tabWindow?.selectHome(),
    baseUrl: BASE_URL,
    openExternal: (url) => shell.openExternal(url),
  })
  : null

const notifyNewEmail = createNativeNotifier({
  Notification,
  // Any Brinq window: the main tabs, an email popout or a file viewer.
  appFocused: () => BrowserWindow.getFocusedWindow() !== null,
  icon: path.join(__dirname, '../assets/icon.png'),
  onClick: (uid) => {
    launchedForFileViewerOnly = false
    showMainWindow()
    if (uid) queuePayload('navigate-email', uid)
  },
})

ipcMain.on('notify', (event, title, body, data) => {
  if (!validateSender(event)) return
  notifyNewEmail(title, body, data)
})

ipcMain.handle('update-status', (event) => validateSender(event) ? updates.getState() : null)
ipcMain.handle('check-for-updates', (event) => validateSender(event) ? updates.check({ manual: true }) : { ok: false, error: 'Unauthorized sender.' })
ipcMain.handle('restart-to-update', (event) => validateSender(event) ? updates.restart() : { ok: false, error: 'Unauthorized sender.' })

installQuitApp({ ipcMain, app, security: windowSecurity })

// Registered after the updater, so its blocked-installer quit is already
// prevented when the recorder decides whether this quit saves the tabs.
const startupTabs = installStartupTabs({
  ipcMain, app, security: windowSecurity, config, tabWindow: () => tabWindows, baseUrl: BASE_URL,
  desktopState: () => desktopState(),
  log: (category) => require('electron-log').warn(`[startup-tabs] ${category}`),
})

ipcMain.handle('desktop-state', (event) => validateSender(event) ? desktopState() : null)
ipcMain.handle('change-mode', (event, mode) => {
  if (!validateSender(event)) return { ok: false, error: 'Unauthorized sender.' }
  return switchMode(mode)
})
ipcMain.on('email-listener-state', (event, channel, active) => {
  if (!windowSecurity.validateSender(event, ['main']) || typeof active !== 'boolean') return
  navigationQueue.subscribe(channel, event.senderFrame, active)
  drainPendingPayloads()
})

// The app preload reports Brinq's theme; only the selected tab's report
// repaints the header. A pop-out window follows its own page. The strip's own commands are checked in tab-window.
ipcMain.on('theme-changed', (event, theme) => {
  if (!validateSender(event)) return
  tabWindows.reportTheme(event.sender, theme)
  popouts.reportTheme(event.sender, theme)
})
// A page names the tab its Ctrl/middle-click or Ctrl+Enter is about to open.
// The page waits for this reply, so always answer, even on errors.
ipcMain.on('link-label', (event, payload) => {
  let stored = false
  try {
    stored = !!tabWindows.linkLabel(event, payload)
  } catch {
    stored = false
  } finally {
    event.returnValue = stored
  }
})
// Each strip commands only its own window's tabs.
ipcMain.on('tabs:command', (event, command, id, options) => {
  tabWindows.stripCommand(event, command, id, options)
})
ipcMain.handle('tabs:state', (event) => tabWindows.stripState(event))

ipcMain.on('set-mode', (event, mode) => {
  if (!validateSender(event)) return
  if (isMode(mode)) {
    config.setMode(mode)
    updateTrayMenu()
  }
})

ipcMain.on('badge-count', (event, count) => {
  if (!validateSender(event)) return
  const n =
    typeof count === 'number'
      ? Math.max(0, Math.min(Math.floor(count), 9999))
      : 0

  if (process.platform === 'darwin' && app.dock) {
    app.dock.setBadge(n > 0 ? String(n) : '')
  }
  if (tray) {
    tray.setToolTip(
      n > 99
        ? 'Brinq Mail \u2014 99+ unread'
        : n > 0
          ? `Brinq Mail \u2014 ${n} unread`
          : 'Brinq Mail',
    )
  }
})

function clearBadge() {
  if (process.platform === 'darwin' && app.dock) {
    app.dock.setBadge('')
  }
  if (tray) {
    tray.setToolTip('Brinq Mail')
  }
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
app.on('ready', async () => {
  if (!gotLock) return
  try {
    await cleanupProfileTemp(BRINQ_TEMP_DIR, gotLock)
  } catch (err) {
    console.warn('Could not clean attachment temp directory:', err)
  }
  Menu.setApplicationMenu(buildAppMenu())
  createWindow({ showOnReady: !launchedForFileViewerOnly })
  createTray()

  // Drain any .eml files queued before app was ready
  for (const fp of pendingEmailFiles.splice(0)) {
    pendingEmailFileSet.delete(fp)
    openEmailFile(fp)
  }

  // Check for protocol URLs passed via argv on cold start (Windows)
  const protocolArg = process.argv.find(
    (a) => a.startsWith('mailto:') || a.startsWith('brinq:'),
  )
  if (protocolArg) handleProtocolUrl(protocolArg)

  autoUpdater.logger = updateLog
  // Only Windows builds publish an update feed. Elsewhere the installed app
  // checks once at launch, as before.
  if (app.isPackaged && process.platform === 'win32') {
    updateSchedule.start()
    powerMonitor.on('resume', () => updateSchedule.resume())
  } else updates.checkOnLaunch()
})

// macOS: re-show window when dock icon clicked
app.on('activate', () => {
  if (mainWindow) {
    launchedForFileViewerOnly = false
    showMainWindow()
  }
})

app.on('before-quit', (event) => {
  if (!event.defaultPrevented) app.isQuitting = true
})

app.on('quit', () => updateSchedule.stop())

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
