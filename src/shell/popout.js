// Shows the title and theme main sends; nothing here talks back.
const root = document.documentElement
const title = document.querySelector('.popout-title')

function render(state) {
  if (!state || typeof state !== 'object') return
  if (state.theme === 'light' || state.theme === 'dark') root.dataset.theme = state.theme
  if (typeof state.platform === 'string') root.dataset.platform = state.platform
  if (typeof state.title === 'string') {
    title.textContent = state.title
    title.title = state.title
  }
}

// The window's theme comes with the address, so the first paint matches it.
const initial = location.hash.slice(1)
if (initial === 'light' || initial === 'dark') root.dataset.theme = initial

window.brinqPopout?.onState(render)
