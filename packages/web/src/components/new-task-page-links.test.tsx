import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { readDraft } from '@/routes/new-task-draft'
import { deferredJson, location, PLAN, planToggle, requests, serve, sourcePill, textarea } from '@/routes/new-task.testkit'
import { CHANGED, hold, isWaiting, land, settle } from './new-task-panel-answers.testkit'
import { attached, fill, go, newTaskButton, open, PROJECTS, ready, reviewPlan, setUpPanel, start, started, starts, type } from './new-task-panel.testkit'

setUpPanel()

const page = '/p/acme/new'
async function follow(query: string) {
  await act(async () => { void go(`${page}?${query}`) })
  expect(location()).toBe(page)
}

it('takes a palette skill on the open page and New task focuses the same prompt without pushing history', async () => {
  await open(page)
  await ready()
  await fill()
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  fireEvent.click(await screen.findByText('om-fix'))
  await waitFor(() => expect(sourcePill().textContent).toContain('om-fix'))
  expect(readDraft('acme').source).toMatchObject({ ref: 'om-fix', path: '/p/om-fix.md' })
  expect(textarea().value).toBe('Fix the header')
  expect(attached()).not.toBeNull()
  expect(location()).toBe(page)
  const index = window.history.state.idx
  newTaskButton().focus()
  fireEvent.click(newTaskButton())
  await waitFor(() => expect(document.activeElement).toBe(textarea()))
  expect(window.history.state.idx).toBe(index)
})

it('takes the same text link twice, dropping the old plan and offering the files back', async () => {
  await open(page)
  await ready()
  await fill()
  await reviewPlan()
  await follow('ref=Another')
  expect(screen.queryByText('Proposed chain')).toBeNull()
  expect(textarea().value).toBe('Another')
  expect(attached()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Add again' }))
  expect(attached()).not.toBeNull()
  type('Edited')
  await follow('ref=Another')
  expect(textarea().value).toBe('Another')
  expect(attached()).toBeNull()
})

it.each(['start', 'plan'])('a text link releases the prompt before the %s answers', async (kind) => {
  const answer = deferredJson()
  const planning = kind === 'plan'
  serve({ scoped: true, projects: PROJECTS, ...(planning ? { plan: answer.fetch } : { createRun: answer.fetch }) })
  await open(page)
  await ready()
  type('Sent')
  if (planning) fireEvent.click(planToggle())
  fireEvent.click(screen.getByRole('button', { name: planning ? 'Plan task' : 'Start task' }))
  await waitFor(() => expect(requests.some(r => r.method === 'POST' && r.url.endsWith(planning ? '/plan' : '/runs'))).toBe(true))
  await follow('task=Next')
  expect(textarea().readOnly).toBe(false)
  expect(textarea().value).toBe('Next')
  type('My edit')
  await act(async () => { answer.release(planning ? PLAN : { id: 'first' }) })
  expect(screen.queryByText('Proposed chain')).toBeNull()
  if (!planning) expect(screen.getByText('Task started')).toBeTruthy()
  expect(textarea().value).toBe('My edit')
  expect(location()).toBe(page)
})

it('a skill link keeps the lock until a successful start takes only the sent content', async () => {
  const answer = deferredJson()
  serve({ scoped: true, projects: PROJECTS, createRun: answer.fetch })
  await open(page)
  await ready()
  await fill()
  start()
  await started()
  await follow('skill=deploy')
  expect(textarea().readOnly).toBe(true)
  expect(attached()).not.toBeNull()
  await act(async () => { answer.release({ id: 'first' }) })
  expect(screen.getByText('Task started')).toBeTruthy()
  expect(location()).toBe(page)
  expect(textarea().value).toBe('')
  expect(attached()).toBeNull()
  expect(sourcePill().textContent).toContain('deploy')
})

it.each([true, false])('offers the exact earlier text only on request (copy succeeds: %s)', async (success) => {
  const writeText = vi.fn(async () => { if (!success) throw new Error('Denied') })
  vi.stubGlobal('navigator', { ...navigator, platform: navigator.platform, clipboard: { writeText } })
  await open(`${page}?ref=First`)
  await ready()
  await follow('ref=First')
  expect(screen.queryByText('Copy earlier text')).toBeNull()
  const earlier = '  My notes\nwith spaces  '
  type(earlier)
  await follow('ref=Second')
  expect(screen.getByText('The link replaced your draft text.')).toBeTruthy()
  expect(writeText).not.toHaveBeenCalled()
  type('Edited again')
  fireEvent.click(screen.getByRole('button', { name: 'Copy earlier text' }))
  await screen.findByText(success ? 'Earlier text copied.' : 'Could not copy the earlier text.')
  expect(writeText).toHaveBeenCalledExactlyOnceWith(earlier)
  expect(readDraft('acme').text).toBe('Edited again')
  expect(textarea().value).toBe('Edited again')
})

it('keeps the warning about a possible duplicate start when a skill link keeps the text', async () => {
  serve({ scoped: true, projects: PROJECTS, createRun: { error: 'Gateway timeout' }, createRunStatus: 504 })
  await open(page)
  await ready()
  type('Check the build')
  start()
  const warning = /Check In flight before you start again/
  await screen.findByText(warning)
  await follow('skill=deploy')
  expect(textarea().value).toBe('Check the build')
  expect(screen.getByText(warning)).toBeTruthy()
})

it('explains why a start waiting for workflows did not go out after a text link', async () => {
  const release = hold('workflows')
  await open(page)
  await ready()
  type('First')
  start()
  expect(isWaiting()).toBe(true)
  await follow('ref=Second')
  await land(release)
  await settle()
  expect(starts()).toHaveLength(0)
  expect(screen.getByText(CHANGED)).toBeTruthy()
})
