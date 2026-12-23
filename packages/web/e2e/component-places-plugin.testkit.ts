import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Only the second server has the plugin. Main has two matching assets but contributes no UI.
export function installReviewPlaces(plugins: string, host: 'main' | 'remote') {
  const dir = join(plugins, host === 'main' ? 'review-assets' : 'review-places')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.mjs'), `export default function setup(api) {
    const assets = { entryPath: import.meta.dirname + '/review.mjs', stylePath: import.meta.dirname + '/review.css' }
    api.registerCockpitComponent({ ...assets, id: 'review-field', place: 'settings-field', title: 'Review state' })
    api.registerCockpitComponent({ ...assets, id: 'review-dialog', place: 'task-dialog', title: 'Review details' })
    ${host === 'remote' ? places : ''}
  }`)
  writeFileSync(join(dir, 'review.mjs'), `import { useState, useEffect } from 'react'
    import { jsx } from 'react/jsx-runtime'
    import { pluginApiRequest } from '@hearsay-tools/squawk/cockpit-kit'
    export default function Review({ runId }) {
      const [state, setState] = useState('')
      useEffect(() => { pluginApiRequest('/review-state').then(({ values }) => setState(values.enabled ? 'on' : 'off')) }, [])
      return jsx('p', { id: 'review-state', 'data-state': state, children: (runId ?? 'Project') + ': reviews ' + state + ' (${host})' })
    }`)
  writeFileSync(join(dir, 'review.css'), `@scope ([data-slot="plugin-component-host"]) { #review-state { padding: ${host === 'main' ? 12 : 16}px } }`)
}

const places = `
  let enabled = false
  const readRoute = '/api/v1/p/:projectId/review-state'
  const writeRoute = readRoute + '/save'
  api.registerHttpRoute({ id: 'read-state', method: 'GET', path: readRoute, handle: () => Response.json({ values: { enabled } }) })
  api.registerHttpRoute({ id: 'save-state', method: 'PATCH', path: writeRoute, async handle(request) {
    enabled = (await request.json()).values.enabled
    return Response.json({ ok: true })
  } })
  api.registerCockpitSettingsSection({ id: 'review-setup', scope: 'project', order: 40, kind: 'fields',
    title: 'Review setup', description: 'Manage reviews.', icon: 'file-text', readRoute, writeRoute,
    fields: [{ id: 'enabled', type: 'toggle', label: 'Enable reviews', hint: 'Show review state.' }] })
  api.registerCockpitSettingsField({ id: 'review-state', section: 'project-general', order: 40, kind: 'component', componentId: 'review-field' })
  api.registerCockpitNewTaskOption({ id: 'review', order: 40, group: 'run',
    describe: () => ({ kind: 'toggle', defaultValue: false, label: 'Review task', hint: 'Request review.', slot: 'review-toggle' }) })
  api.registerCockpitTaskBadge({ id: 'review-badge', order: 40, describe: () => ({ label: 'Under review', icon: 'file-text' }) })
  api.registerCockpitTaskRowLabel({ id: 'review', order: 40,
    prepare: () => () => ({ text: 'Under review', icon: 'file-text', sidebarMark: true, sidebarOnly: true }) })
  api.registerCockpitComponent({ ...assets, id: 'private-review', place: 'task-dialog', title: 'Private review' })
  api.registerCockpitTranscriptEvent({ id: 'review-note', eventTypes: ['review.approved'],
    createTranslator: () => event => ({
      tone: 'dim', icon: 'check', text: 'Review approved by plugin',
      ...(typeof event.note === 'string' ? { detail: event.note } : {}),
    }) })
  api.registerCockpitTaskAction({ id: 'reviews', order: 40,
    handlers: { approve: async (project, run) => {
      project.store.updateRun(run.id, { title: 'Approved ' + run.id })
      project.store.eventLog.appendEvent(run.id, { type: 'review.approved', note: 'Checked ' + run.id })
    } },
    actions: () => [
      { id: 'approve', order: 1, icon: 'check', label: 'Approve', action: { kind: 'request', actionId: 'approve' } },
      ...['review-dialog', 'private-review'].map((id, i) => ({ id, order: i + 2, icon: 'file-text',
        label: i ? 'Private review' : 'Review details', action: { kind: 'dialog', componentId: id, title: 'Review' } })),
    ],
  })`

/** The task option that puts the badge, the row mark and the note action on a task. */
export const WATCHED = { pluginOptions: { watch: true } }

/** Watchers of a task: a dialog action, a request action, a header badge and a sidebar mark. Its two
 *  routes change the watchers of the project and the option of one task, as another client would. */
export function installWatchers(plugins: string) {
  const dir = join(plugins, 'watchers')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'index.mjs'), `import { setTaskOption } from '@hearsay-tools/squawk/plugin/feature'
  export default function setup(api) {
    let watchers = ['Ana']
    const watched = run => run.pluginOptions?.watch === true
    const option = { id: 'watch', order: 40, group: 'run',
      describe: () => ({ kind: 'toggle', defaultValue: false, label: 'Watch task', hint: 'Tell the watchers.' }) }
    const watch = (project, id, on) => {
      const result = setTaskOption(project.store, id, option, on)
      if (!result.ok) throw Error(result.error)
    }
    const segment = (request, index) => new URL(request.url).pathname.split('/')[index]
    api.registerCockpitNewTaskOption(option)
    api.registerHttpRoute({ id: 'watchers', method: 'PUT', path: '/api/v1/p/:projectId/watchers', async handle(request, { server }) {
      watchers = await request.json()
      server.notifyCockpitTaskItemsChanged(segment(request, 4))
      return Response.json({ ok: true })
    } })
    api.registerHttpRoute({ id: 'watch', method: 'PUT', path: '/api/v1/p/:projectId/runs/:id/watch', async handle(request, { server }) {
      watch(await server.projects.resolve(segment(request, 4)), segment(request, 6), await request.json())
      return Response.json({ ok: true })
    } })
    api.registerCockpitTaskBadge({ id: 'watch-status', order: 40,
      describe: (_project, run) => watched(run) ? { label: 'Watched by ' + watchers.join(' and '), icon: 'send', tone: 'success' } : null })
    api.registerCockpitTaskRowLabel({ id: 'watch', order: 40,
      prepare: () => run => watched(run) ? { text: 'Watched task', icon: 'send', sidebarMark: true, sidebarOnly: true } : null })
    api.registerCockpitComponent({ id: 'watch-dialog', place: 'task-dialog', title: 'Watch', entryPath: import.meta.dirname + '/dialog.mjs' })
    api.registerCockpitTaskAction({ id: 'watchers', order: 40,
      handlers: { stop: async (project, run) => watch(project, run.id, false) },
      actions: (_project, run) => [
        ...(watchers.length ? [{ id: watched(run) ? 'watch-note' : 'watch-start', order: 1, icon: 'send', meta: watchers.join(' and '),
          label: watched(run) ? 'Send a note…' : 'Ask to watch…',
          action: { kind: 'dialog', componentId: 'watch-dialog', dialogSlot: 'watch-dialog',
            title: watched(run) ? 'Send a note to the watchers' : 'Ask to watch', payload: { names: watchers.join(' and ') } } }] : []),
        ...(watched(run) ? [{ id: 'watch-stop', order: 2, icon: 'bell-off', label: 'Stop watching',
          action: { kind: 'request', actionId: 'stop', successToast: 'Stopped' } }] : []),
      ],
    })
  }`)
  writeFileSync(join(dir, 'dialog.mjs'), `import { useState } from 'react'
    import { jsx, jsxs } from 'react/jsx-runtime'
    import { Button, Textarea, pluginApiRequest } from '@hearsay-tools/squawk/cockpit-kit'
    export default function WatchDialog({ runId, payload, refreshing, onClose }) {
      const [note, setNote] = useState('')
      const send = async event => {
        event.preventDefault()
        await pluginApiRequest('/runs/' + runId + '/watch', { method: 'PUT', body: true })
        onClose()
      }
      return jsxs('form', { className: 'grid gap-4', onSubmit: send, children: [
        jsx('p', { id: 'watch-names', children: payload.names }),
        jsx(Textarea, { id: 'watch-text', 'aria-label': 'Note', value: note, onChange: event => setNote(event.target.value) }),
        jsx(Button, { id: 'watch-send', type: 'submit', disabled: refreshing, children: 'Send' }),
      ] })
    }`)
}
