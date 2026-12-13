const { contextBridge, ipcRenderer } = require('electron')

// A pop-out window's header only shows what main sends it: the page's title,
// the theme and the platform. It has no commands; the window buttons are
// native and the header itself is the window's drag area.
if (process.isMainFrame && location.protocol === 'file:') {
  contextBridge.exposeInMainWorld('brinqPopout', {
    onState(callback) {
      ipcRenderer.on('popout:state', (_event, state) => callback(state))
    },
  })
}
