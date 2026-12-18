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
