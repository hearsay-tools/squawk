import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { resolveBuildApiBase } from './lib/build-env'
import { captureGithubAppReturn } from './lib/github-app-return'
import { initHostContext } from './lib/host-context'
import { App } from './app'
import './styles/index.css'
// Import-map consumers load only the kit JavaScript. Link its extracted CSS from the shell.
import './plugin-kit/list-detail-screen.css'
import './styles/accessibility.css'

// First of all: nothing may read or save an address that has the code of a new GitHub App.
captureGithubAppReturn()

/**
 * Where the API lives, resolved before anything can fetch.
 *
 * Empty — same origin — is the bundled cockpit's case and the default: the service serves this
 * page and owns `/api/v1/*` under the same authority. The two overrides exist for the case this
 * whole split was for, a cockpit talking to a service somewhere else:
 *
 * - `VITE_HSQ_API_BASE` bakes it in at build time, for a bundle shipped separately.
 * - `<meta name="hsq-api-base" content="…">` sets it at RUN time, so an operator can point a
 *   deployed bundle at a different service without rebuilding it. It wins, because the HTML is
 *   served per deployment while the bundle is baked once.
 *
 * Under `/h/<hostId>/…`, `initHostContext` appends `/api/v1/hosts/<hostId>` to that base and
 * sets the router basename to `/h/<hostId>` (spec § Architecture 4, hearsay-tools/squawk#4540).
 */
const apiMeta = document.querySelector('meta[name="hsq-api-base"]')?.getAttribute('content')
const mainApiBase = resolveBuildApiBase(apiMeta, import.meta.env.VITE_HSQ_API_BASE)
initHostContext({ pathname: window.location.pathname, mainApiBase })

const container = document.getElementById('root')
if (!container) throw new Error(`Squawk: #root container is missing from index.html`)

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// Tower is the first page of every project. Load its files once the open page is done, so the first
// switch does not wait for them. A failed load is tried again by the route itself.
window.setTimeout(() => { void import('./routes/needs-you/page').catch(() => undefined) }, 2_000)
