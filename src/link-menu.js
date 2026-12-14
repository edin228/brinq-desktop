const { shareableUrl } = require('./tabs')

// Context menu for validated top-level app documents (tabs and pop-out windows).
// Non-app pages (unregistered, viewer, presentation) and subframes get no menu.
// Precedence:
// - Editable fields always get Cut, Copy, Paste and Select All (gated by
//   params.editFlags), even if inside a link, so Paste is never hidden.
// - Non-editable Brinq app links keep the link menu (Open in new tab, Copy link).
// - Non-editable text selections (outside app links) get Cut, Copy, Paste and
//   Select All gated by params.editFlags.
// Anything else keeps Electron's default (no menu).
function createLinkMenu({ security, Menu, clipboard, openTab, canOpenTab = () => true, windowFor }) {
  function show(contents, params) {
    if (!contents || !params || typeof params !== 'object') return false
    // Electron 44 may report no frame; only a click in the top document counts.
    if (!params.frame || params.frame !== contents.mainFrame) return false
    if (!security.validateSender({ sender: contents, senderFrame: params.frame })) return false
    // The page may navigate or close while the menu is open: each action
    // checks it is still the same document, then acts on this WebContents.
    const quietly = (action) => () => { try { Promise.resolve(action()).catch(() => {}) } catch {} }
    const popup = (template) => {
      Menu.buildFromTemplate(template).popup({ window: windowFor(contents) || undefined })
      return true
    }
    const flags = params.editFlags && typeof params.editFlags === 'object' ? params.editFlags : {}
    const showEditMenu = () => {
      const stillThere = security.captureSender({ sender: contents, senderFrame: params.frame })
      // Edit commands route to the currently focused frame: refuse if focus moved
      // to a subframe or left the frame while the menu was open.
      const stillFocused = () => stillThere() && contents.focusedFrame === params.frame
      const item = (label, accelerator, enabled, action) => ({
        label,
        accelerator,
        registerAccelerator: false,
        enabled,
        click: quietly(() => { if (enabled && stillFocused()) return action() }),
      })
      return popup([
        item('Cut', 'CmdOrCtrl+X', Boolean(flags.canCut), () => contents.cut()),
        item('Copy', 'CmdOrCtrl+C', Boolean(flags.canCopy), () => contents.copy()),
        item('Paste', 'CmdOrCtrl+V', Boolean(flags.canPaste), () => contents.paste()),
        { type: 'separator' },
        item('Select All', 'CmdOrCtrl+A', Boolean(flags.canSelectAll), () => contents.selectAll()),
      ])
    }
    if (params.isEditable === true) return showEditMenu()
    const link = typeof params.linkURL === 'string' ? params.linkURL : ''
    const shared = link ? shareableUrl(link, security.isAppUrl) : null
    if (shared) {
      const stillThere = security.captureSender({ sender: contents, senderFrame: params.frame })
      return popup([
        // Like Ctrl+click and a browser's "Open link in new tab": a background tab.
        { label: 'Open in new tab', enabled: canOpenTab(), click: quietly(() => { if (stillThere() && canOpenTab()) return openTab({ opener: contents, url: link, background: true }) }) },
        { label: 'Copy link', click: quietly(() => { if (stillThere()) return clipboard.writeText(shared) }) },
      ])
    }
    const hasSelection = typeof params.selectionText === 'string' && params.selectionText.length > 0
    if (hasSelection) return showEditMenu()
    return false
  }

  function attach(contents) {
    contents.on('context-menu', (_event, params) => { show(contents, params) })
  }

  return { attach, show }
}

module.exports = { createLinkMenu }
