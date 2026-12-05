// Boots the React root into #root, in StrictMode, after the settings store, the one-off import of
// the old webview profile and the secret store.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { logger } from './lib/logger/logger'
import { initPrefs } from './lib/storage/prefs'
import { hydrateSettings } from './lib/storage/settingsStore'
import { initSecretStore } from './lib/platform/secretStore'

const bootLog = logger.scope('APP')

function showBootFailure(): void {
  const root = document.getElementById('root')
  if (!root) return
  root.replaceChildren()

  const panel = document.createElement('div')
  panel.setAttribute('role', 'alert')
  panel.style.cssText =
    'min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;' +
    'gap:16px;padding:32px;background:#09090b;color:#f4f4f5;font:14px/1.5 Inter,system-ui,sans-serif;text-align:center'

  const title = document.createElement('div')
  title.textContent = 'Не удалось открыть защищённое хранилище'
  title.style.cssText = 'font-size:16px;font-weight:600'

  const hint = document.createElement('div')
  hint.textContent =
    'Ключи синхронизации остались на месте и не потеряны. Разблокируйте системную связку ключей и повторите.'
  hint.style.cssText = 'max-width:420px;color:#a1a1aa'

  const retry = document.createElement('button')
  retry.type = 'button'
  retry.textContent = 'Повторить'
  retry.style.cssText =
    'padding:8px 16px;border:1px solid rgba(255,255,255,.14);border-radius:8px;background:#1f1f1f;color:#f4f4f5;cursor:pointer'
  retry.addEventListener('click', () => {
    retry.disabled = true
    void boot()
  })

  panel.append(title, hint, retry)
  root.append(panel)
}

async function boot(): Promise<void> {
  try {
    // Settings before the shell: every reader below expects them in memory, synchronously.
    await initPrefs()
    await initSecretStore()
    // The one-off move off the webview profile: an older build kept the settings and the vault's
    // drafts, chat, memory and workspace there, and the files this build reads would open empty.
    // It has to finish before the storage service is created — that constructor hydrates its
    // settings snapshot from `state.json` and would read the sections before they were written.
    const { importLegacyProfile } = await import('./lib/storage/legacyProfile')
    await importLegacyProfile()
    // The vault's own small state — drafts, chat, memory, workspace — now lives in its
    // `state.json`, and the same rule applies: the first render reads it synchronously, so the
    // snapshot has to be here before the shell. On the browser build there is no file and this
    // returns at once; the old keys keep answering.
    const { storage } = await import('./lib/storage')
    // Load the shell code while the local scan and settings hydration are still in flight.
    // Mount only after hydration so synchronous settings readers get the saved snapshot.
    const settingsReady = storage.prepareSharedWrites()
      .catch((error: unknown) => bootLog.error('Shared registry enrollment could not be read; shared writes are blocked', error))
      .then(() => hydrateSettings(storage))
    const [{ default: App }] = await Promise.all([import('./App'), settingsReady])
    const root = document.getElementById('root')!
    root.replaceChildren()
    createRoot(root).render(
      <StrictMode>
        <App />
      </StrictMode>,
    )
  } catch (error) {
    bootLog.error('Boot failed', error)
    showBootFailure()
  }
}

void boot()
