import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** A host plugin, not a browser module. Settings remain in the plugin between page loads. */
export function writeSettingsPlugin(plugins: string) {
  const dir = join(plugins, 'sample-settings')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.mjs'), `export default function setup(api) {
    for (const scope of ['project', 'global']) {
      const project = scope === 'project'
      const id = project ? 'review-options' : 'review-policy'
      const readRoute = project ? '/api/v1/p/:projectId/review-options' : '/api/v1/review-policy'
      const writeRoute = readRoute + '/save'
      const records = new Map()
      const defaults = { enabled: false, limit: 3, priority: 'normal', note: '' }
      api.registerHttpRoute({ id: id + '-read', path: readRoute, method: 'GET', handle(request) {
        return Response.json({ values: records.get(new URL(request.url).pathname) ?? defaults })
      } })
      api.registerHttpRoute({ id: id + '-save', path: writeRoute, method: project ? 'PATCH' : 'PUT', async handle(request) {
        const key = new URL(request.url).pathname.slice(0, -5)
        records.set(key, { ...defaults, ...records.get(key), ...(await request.json()).values })
        return Response.json({ ok: true })
      } })
      if (project) {
        const noteRoute = readRoute + '/note'
        api.registerHttpRoute({ id: 'read-note', path: noteRoute, method: 'GET', handle(request) {
          const key = new URL(request.url).pathname.slice(0, -5)
          return Response.json({ values: { note: records.get(key)?.note ?? '' } })
        } })
        api.registerCockpitSettingsField({
          id, section: 'project-general', kind: 'fields', order: 10, readRoute: noteRoute, writeRoute,
          fields: [{ id: 'note', type: 'text', label: 'Review note', hint: 'Include a note.', placeholder: 'Review note', maxLength: 200 }],
        })
      }
      api.registerCockpitSettingsSection({
        id, scope, kind: 'fields', title: project ? 'Review options' : 'Review policy', order: 20, icon: 'file-text',
        description: 'Choose when to request a review.', requiresSettingsAdmin: !project, readRoute, writeRoute,
        fields: [
          { id: 'enabled', type: 'toggle', label: 'Request reviews', hint: 'Ask for a review when a task finishes.' },
          { id: 'limit', type: 'number', label: 'Review limit', hint: 'Maximum reviews per task.', min: 1, max: 10, integer: true, required: true },
          { id: 'priority', type: 'select', label: 'Priority', hint: 'Choose which requests go first.', options: [{ value: 'normal', label: 'Normal' }, { value: 'high', label: 'High' }] },
          { id: 'note', type: 'text', label: 'Review note', hint: 'Include this note in each request.', advanced: true, maxLength: 200 },
        ],
      })
    }
  }`)
}

export function installComponents(plugins: string, origin: 'main' | 'remote') {
  const dir = join(plugins, 'notes')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.mjs'), `export default function setup(api) {
    const shared = { id: 'notes', place: 'settings-field', title: 'Notes',
      entryPath: import.meta.dirname + '/components.mjs', stylePath: import.meta.dirname + '/components.css' }
    api.registerCockpitComponent({ ...shared, exportName: '${origin === 'main' ? 'Field' : 'RemoteField'}' })
    ${origin === 'remote' ? `api.registerCockpitComponent({ ...shared, id: 'private', title: 'Private notes' })` : ''}
    api.registerCockpitSettingsField({ id: 'notes', section: 'project-general', kind: 'component', order: 20, componentId: 'notes' })
    api.registerCockpitComponent({ ...shared, id: 'note-editor', exportName: 'Field', place: 'settings-section' })
    for (const scope of ['global', 'project']) api.registerCockpitSettingsSection({
      id: scope + '-notes', title: 'Notes', description: 'Project notes.', icon: 'file-text', order: 30, scope,
      kind: 'component', componentId: 'note-editor', requiresSettingsAdmin: scope === 'global',
    })
    api.registerHttpRoute({ id: 'notes-origin', method: 'GET', path: '/api/v1/notes-origin',
      handle: () => Response.json({ origin: '${origin}' }) })
  }`)
  writeFileSync(join(dir, 'components.mjs'), `import { useState, useEffect } from 'react'
    import { jsx } from 'react/jsx-runtime'
    import { pluginApiRequest } from '@hearsay-tools/squawk/cockpit-kit'
    document.body.dataset.loadedModule = '${origin}'
    if (location.search.includes('fail') && !new URL(import.meta.url).searchParams.has('retry')) throw Error('Fixture failure')
    export function Field({ projectId }) {
      const [data, setData] = useState('pending')
      useEffect(() => { pluginApiRequest('/notes-origin', { scope: 'workspace' }).then(r => setData(r.origin)) }, [])
      return jsx('p', { id: 'notes', 'data-origin': data, children: projectId + ' · module=${origin} data=' + data })
    }
    export const RemoteField = Field`)
  writeFileSync(join(dir, 'components.css'), `@scope ([data-slot="plugin-component-host"]) { #notes { padding: ${origin === 'main' ? 19 : 99}px } }`)
}

// Exercise the real host in isolation, before any core screen consumes this place.
export const componentFixture = {
  html: '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="./fixture.tsx"></script></body></html>',
  tsx: `import { createRoot } from 'react-dom/client'
    import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
    import { initHostContext } from '../../src/lib/host-context'
    import { PluginComponentHost } from '../../src/routes/plugin-screens/plugin-component-host'
    import '../../src/styles/index.css'
    const remote = location.search.includes('remote')
    if (remote) history.replaceState(null, '', '/h/remote-b/')
    initHostContext({ pathname: location.pathname })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    createRoot(document.getElementById('root')).render(
      <QueryClientProvider client={client}>
        <section className="m-4 grid gap-3 rounded-lg border border-border bg-card p-4">
          <h2>Project settings</h2>
          {['notes', 'private'].map(id => <div key={id} id={'frame-' + id}>
            <PluginComponentHost componentId={id} projectId="demo" place="settings-field" />
          </div>)}
        </section>
      </QueryClientProvider>,
    )`,
}

export function installTaskActions(plugins: string) {
  const dir = join(plugins, 'task-notes')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.mjs'), `export default function setup(api) {
    api.registerCockpitComponent({ id: 'editor', place: 'task-dialog', title: 'Editor', entryPath: import.meta.dirname + '/editor.mjs' })
    api.registerCockpitTaskAction({ id: 'notes', order: 10,
      handlers: { publish: async (project, run, payload) => project.store.updateRun(run.id, { title: payload.title }) },
      actions: () => [
        { id: 'edit', order: 10, icon: 'file-text', label: 'Edit', action: { kind: 'dialog', title: 'Notes', componentId: 'editor', payload: { text: 'Ready' } } },
        { id: 'publish', order: 20, icon: 'send', label: 'Publish', action: { kind: 'request', actionId: 'publish', payload: { title: 'Published task' }, successToast: 'Published' } },
      ],
    })
  }`)
  writeFileSync(join(dir, 'editor.mjs'), `import { jsx } from 'react/jsx-runtime'
    if (!new URL(import.meta.url).searchParams.has('retry')) throw Error('Fixture failure')
    export default function Editor({ runId, payload, onClose }) {
      return jsx('button', { id: 'editor', onClick: onClose, children: payload.text + ' ' + runId })
    }`)
}
