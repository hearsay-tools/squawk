import type { RunnerSkill as Skill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, within, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chooseOption, selectedValue } from '@/test/option-select.testkit'

import { createQueryClient } from '@/api/query-client'
import type { WorkflowDef, WorkflowsResponse } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { hasUnsentInput, trackTyping } from '@/lib/version-reload'

import { WorkflowsRoute } from './workflows'

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ---- fixtures ----------------------------------------------------------------------------------

const SKILLS: Skill[] = [
  {
    id: 'om-fix',
    name: 'om-fix',
    description: 'Fix the thing, verify the regression, and leave a concise review note for the next person.',
    path: '.ai/skills/om-fix.md',
    scope: 'repo',
  },
  { id: 'om-review', name: 'om-review', description: 'Review it', path: '~/.cez/skills/om-review.md', scope: 'user' },
]

const QUICK: WorkflowDef = {
  name: 'quick-task',
  description: 'One agent run on your task — no ceremony.',
  source: 'built-in',
  steps: [{ id: 'task', name: 'Do the task', prompt: '{{task}}' }],
}

/** The repo's first saved (file) workflow — what a cold /workflows visit must open. */
const SHIP: WorkflowDef = {
  name: 'ship-it',
  description: 'Fix then review.',
  source: 'file',
  path: '.ai/cezar/workflows/ship-it.yaml',
  steps: [
    { id: 'om-fix', name: 'om-fix', skill: 'om-fix', prompt: '{{task}}' },
    { id: 'om-review', name: 'om-review', skill: 'om-review', prompt: '{{task}}' },
  ],
}

/** Already at the server's save/run cap. */
const FULL: WorkflowDef = {
  name: 'crowded',
  source: 'file',
  path: '.ai/cezar/workflows/crowded.yaml',
  steps: Array.from({ length: 8 }, (_, i) => ({
    id: `s${i + 1}`,
    name: 'om-fix',
    skill: 'om-fix',
    prompt: '{{task}}',
  })),
}

interface SentRequest {
  path: string
  method: string
  body: unknown
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Fetch stub in the house style: records requests (bodies included), serves
 *  the fixtures, and lets a test override specific `METHOD path` keys — per call, so a 409
 *  can turn into a 201 on the retry. */
function stubFetch(
  overrides: Record<string, Array<() => Response | Promise<Response>>> = {},
  workflows: WorkflowDef[] = [QUICK, SHIP],
): SentRequest[] {
  const sent: SentRequest[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input)
      const method = init.method ?? 'GET'
      sent.push({ path, method, body: init.body ? JSON.parse(String(init.body)) : undefined })
      const queue = overrides[`${method} ${path}`]
      const next = queue?.shift()
      if (next) return next()
      if (method === 'GET' && path === '/api/v1/workflows') {
        return jsonResponse({ workflows, issues: [] } satisfies WorkflowsResponse)
      }
      if (method === 'GET' && path === '/api/v1/runner-skills?runner=claude') return jsonResponse({ runner: 'claude', skills: SKILLS, problems: [], source: 'live' })
      if (method === 'GET' && path === '/api/v1/ui-state') return jsonResponse({})
      return jsonResponse({ error: 'not found' }, 404)
    }),
  )
  return sent
}

function renderAt(entry: string) {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/workflows" element={<WorkflowsRoute />} />
          <Route path="/workflows/:name" element={<WorkflowsRoute />} />
        </Routes>
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const stepCards = () => [...document.querySelectorAll<HTMLElement>('[data-slot="wb-step"]')]
const stepIds = () => stepCards().map((card) => card.dataset.id)
const yamlText = () => document.querySelector('[data-slot="wb-yaml"]')?.textContent ?? ''
const nameInput = () => screen.getByLabelText('Workflow name') as HTMLInputElement
const moreButton = () => screen.getByRole('button', { name: 'More workflow actions' })
/** Opens the header's overflow menu and returns its items (hearsay-tools/squawk#4663). */
async function openMoreMenu(): Promise<HTMLElement> {
  fireEvent.pointerDown(moreButton(), { button: 0, ctrlKey: false, pointerType: 'mouse' })
  return screen.findByRole('menu')
}
async function closeMoreMenu(): Promise<void> {
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
}
/** Chooses one overflow-menu action by its slot, the way a click does. */
async function chooseMenuAction(slot: 'wb-import' | 'wb-export' | 'wb-auto' | 'wb-delete'): Promise<void> {
  const menu = await openMoreMenu()
  fireEvent.click(menu.querySelector(`[data-slot="${slot}"]`)!)
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  // The action runs once the menu has handed focus back: to its button, or on into what it opened.
  await waitFor(() => expect(document.activeElement).not.toBe(document.body))
}
const addButton = (skill: string) =>
  document.querySelector<HTMLButtonElement>(`[data-slot="wb-skill"][data-skill="${skill}"] [data-slot="wb-skill-add"]`)!

// ---- seeding -----------------------------------------------------------------------------------

describe('canvas seeding', () => {
  it('a cold /workflows opens the repo’s first saved workflow (built-ins skipped)', async () => {
    stubFetch()
    renderAt('/workflows')

    await waitFor(() => expect(stepIds()).toEqual(['om-fix', 'om-review']))
    expect(nameInput().value).toBe('ship-it')
    // The selector reflects the loaded file; YAML retains the compact skill stack.
    expect(selectedValue('Workflow')).toBe('ship-it')
    expect(yamlText()).toContain('skills:')
    expect(yamlText()).toContain('- om-fix')
    expect(screen.getByText('2 skills')).toBeTruthy()
  })

  it('/workflows/:name deep-links that workflow into the canvas', async () => {
    stubFetch({}, [QUICK, SHIP, FULL])
    renderAt('/workflows/crowded')

    await waitFor(() => expect(stepCards()).toHaveLength(8))
    expect(nameInput().value).toBe('crowded')
  })

  it('keeps the page description on desktop and hides it visually below md for screen readers only (hearsay-tools/squawk#4946)', async () => {
    stubFetch({}, [QUICK, SHIP, FULL])
    renderAt('/workflows/crowded')

    await waitFor(() => expect(stepCards()).toHaveLength(8))
    const subtitle = document.querySelector('[data-slot="page-header-subtitle"]')!
    expect(subtitle.textContent).toBe('Portable skill chains. Steps run from top to bottom.')
    expect(subtitle.className).toContain('max-md:sr-only')
  })

  it('no saved workflows → an empty canvas with the drop hint', async () => {
    stubFetch({}, [QUICK])
    renderAt('/workflows')

    await screen.findByText('Drop a skill here — or Import a workflow.yaml')
    expect(stepCards()).toHaveLength(0)
    expect(nameInput().value).toBe('my-workflow')
  })
})

// ---- action hierarchy + readable summaries ----------------------------------------------------

describe('workflow editor presentation', () => {
  it('shows the step prompt ahead of the skill catalog description', async () => {
    stubFetch({}, [{ ...SHIP, steps: [{ ...SHIP.steps[0]!, prompt: 'Implement {{task}} and leave a concise review note after verification.' }, SHIP.steps[1]!] }])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    const first = stepCards()[0]!
    const summary = first.querySelector<HTMLElement>('[data-slot="wb-step-summary"]')!
    expect(summary).toBeTruthy()
    expect(summary.textContent).toBe('Implement {{task}} and leave a concise review note after verification.')
    expect(first.querySelector('[data-slot="wb-step-heading"]')).toBeTruthy()
  })

  it('keeps the skill description for the generic task placeholder', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    expect(stepCards()[1]!.querySelector('[data-slot="wb-step-summary"]')?.textContent).toBe('Review it')
  })

  it('adds a selected skill from the Add step picker without changing the draft on cancel', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add step' })
    fireEvent.change(within(dialog).getByLabelText('Filter skills'), { target: { value: 'om-review' } })
    fireEvent.click(within(dialog).getByRole('radio', { name: /om-review/ }))
    expect(stepCards()).toHaveLength(2)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add selected skill' }))
    expect(stepCards()).toHaveLength(3)
    expect(stepIds()[2]).toContain('om-review')
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Add step' })).getByRole('button', { name: 'Cancel' }))
    expect(stepCards()).toHaveLength(3)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add step' })))
  })

  it('Add step ranks a name match above a description-only hit', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add step' })
    fireEvent.change(within(dialog).getByLabelText('Filter skills'), { target: { value: 'review' } })
    const radios = within(within(dialog).getByRole('radiogroup', { name: 'Available skills' })).getAllByRole('radio')
    expect(radios.map((radio) => (radio as HTMLInputElement).value)).toEqual(['om-review', 'om-fix'])
  })

  it('keeps Export available and downloads the current workflow YAML', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    const createObjectUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:workflow-yaml')
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.download).toBe('ship-it.yaml')
      expect(this.href).toBe('blob:workflow-yaml')
      expect(this.isConnected).toBe(true)
    })
    const revokeObjectUrl = vi.spyOn(URL, 'revokeObjectURL')
    const menu = await openMoreMenu()
    vi.useFakeTimers()

    fireEvent.click(menu.querySelector('[data-slot="wb-export"]')!)

    expect(createObjectUrl).toHaveBeenCalledOnce()
    const exported = createObjectUrl.mock.calls[0]?.[0]
    expect(exported).toBeInstanceOf(Blob)
    expect((exported as Blob).type).toBe('text/yaml')
    await expect((exported as Blob).text()).resolves.toContain('name: ship-it')
    expect(click).toHaveBeenCalledOnce()
    expect(document.querySelector('a[download]')).toBeNull()
    await act(() => vi.runOnlyPendingTimersAsync())
    expect(revokeObjectUrl).toHaveBeenCalledWith('blob:workflow-yaml')
  })
})

// ---- palette → canvas, remove, limit -----------------------------------------------------------

describe('palette add / remove / the 8-step limit', () => {
  it('the palette add appends a step, dedupes ids, and updates count + YAML', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    fireEvent.click(addButton('om-fix'))
    expect(stepIds()).toEqual(['om-fix', 'om-review', 'om-fix-2'])
    expect(screen.getByText('3 skills')).toBeTruthy()
    expect(yamlText().match(/- om-fix/g)).toHaveLength(2)
  })

  it('remove drops exactly that card', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    expect(screen.queryByRole('menuitem')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Remove step 1: om-fix' }))
    expect(stepIds()).toEqual(['om-review'])
    expect(screen.getByText('1 skill')).toBeTruthy()
  })

  it('keeps Available skills free of nested interactive controls and shows a renamed step skill', async () => {
    stubFetch({}, [{ ...SHIP, steps: [{ ...SHIP.steps[0]!, name: 'Fix it' }, SHIP.steps[1]!] }])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const pills = document.querySelectorAll('[data-slot="wb-skill"]')
    expect(pills.length).toBeGreaterThan(0)
    for (const pill of pills) {
      expect(pill.matches('[role], [tabindex]')).toBe(false)
      expect(pill.querySelectorAll('button, [role="button"]')).toHaveLength(1)
      expect(pill.querySelector('button')?.getAttribute('data-slot')).toBe('wb-skill-add')
    }
    const card = document.querySelector('[data-slot="wb-step"][data-id="om-fix"]')!
    expect(card.querySelector('[data-slot="wb-step-skill"]')?.textContent).toBe('om-fix')
    expect(card.querySelector('[data-slot="wb-step-heading"]')?.textContent).toContain('Fix it')
  })

  it('the 9th step is refused with the legacy message', async () => {
    stubFetch({}, [FULL])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(8))

    fireEvent.click(addButton('om-review'))
    expect(stepCards()).toHaveLength(8)
    await screen.findByText('A workflow holds at most 8 steps.')
  })

  it('an empty runner list keeps typed ids available in Add step', async () => {
    stubFetch({ 'GET /api/v1/runner-skills?runner=claude': [() => jsonResponse({ runner: 'claude', skills: [], problems: [], source: 'live' })] })
    renderAt('/workflows')
    await screen.findByText('This runner reports no skills.')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add step' })
    fireEvent.change(within(dialog).getByLabelText('Filter skills'), { target: { value: 'native-only' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use skill id “native-only” (unchecked)' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add selected skill' }))
    expect(stepIds()).toEqual(['om-fix', 'om-review', 'native-only'])
  })
})

// ---- import ------------------------------------------------------------------------------------

describe('YAML import', () => {
  it('a valid paste replaces the canvas with the server-normalized steps', async () => {
    const sent = stubFetch({
      'POST /api/v1/workflows/parse': [
        () =>
          jsonResponse({
            name: 'imported-flow',
            steps: [{ id: 'om-review', name: 'om-review', skill: 'om-review', prompt: '{{task}}' }],
          }),
      ],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    await chooseMenuAction('wb-import')
    fireEvent.change(screen.getByLabelText('Workflow YAML to import'), {
      target: { value: 'name: imported-flow\nskills:\n  - om-review\n' },
    })
    fireEvent.click(document.querySelector('[data-slot="wb-import-run"]')!)

    await waitFor(() => expect(stepIds()).toEqual(['om-review']))
    expect(nameInput().value).toBe('imported-flow')
    // The server owns YAML parsing — the paste went to /parse verbatim.
    expect(sent.find((r) => r.path === '/api/v1/workflows/parse')?.body).toEqual({
      yaml: 'name: imported-flow\nskills:\n  - om-review',
    })
    await screen.findByText('Imported "imported-flow" — review, then Save.')
  })

  it('a bad paste surfaces the server’s own error and keeps the canvas', async () => {
    stubFetch({
      'POST /api/v1/workflows/parse': [
        () => jsonResponse({ error: 'a workflow lists either "steps" or "skills", not both' }, 400),
      ],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    await chooseMenuAction('wb-import')
    fireEvent.change(screen.getByLabelText('Workflow YAML to import'), { target: { value: 'nope: 1' } })
    fireEvent.click(document.querySelector('[data-slot="wb-import-run"]')!)

    await waitFor(() =>
      expect(document.querySelector('[data-slot="wb-import-error"]')?.textContent).toBe(
        'a workflow lists either "steps" or "skills", not both',
      ),
    )
    expect(stepIds()).toEqual(['om-fix', 'om-review'])
  })
})

// ---- auto chain creator (#414) -----------------------------------------------------------------

describe('auto chain creator', () => {
  it('a built plan lands its title + steps on the canvas', async () => {
    const sent = stubFetch({
      'POST /api/v1/plan': [
        () =>
          jsonResponse({
            name: 'fix-and-review',
            steps: [
              { id: 'implement', name: 'Implement', prompt: '{{task}}' },
              { id: 'verify', name: 'Verify', command: 'npm test' },
            ],
            rationale: 'implement then verify',
            fallback: false,
          }),
      ],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    await chooseMenuAction('wb-auto')
    fireEvent.change(screen.getByLabelText('Describe the chain to build'), {
      target: { value: 'Fix the bug and review it' },
    })
    fireEvent.click(document.querySelector('[data-slot="wb-auto-run"]')!)

    await waitFor(() => expect(stepIds()).toEqual(['implement', 'verify']))
    expect(nameInput().value).toBe('fix-and-review')
    expect(sent.find((r) => r.path === '/api/v1/plan')?.body).toEqual({ task: 'Fix the bug and review it' })
    await screen.findByText('Built "fix-and-review" — review, tweak, then Save.')
  })

  it('a degraded (fallback) plan keeps the current name and warns', async () => {
    stubFetch({
      'POST /api/v1/plan': [
        () =>
          jsonResponse({
            steps: [{ id: 'task', name: 'Do the task', prompt: '{{task}}' }],
            rationale: 'planner unavailable',
            fallback: true,
          }),
      ],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    await chooseMenuAction('wb-auto')
    fireEvent.change(screen.getByLabelText('Describe the chain to build'), {
      target: { value: 'do something' },
    })
    fireEvent.click(document.querySelector('[data-slot="wb-auto-run"]')!)

    await waitFor(() => expect(stepIds()).toEqual(['task']))
    // No proposed title → the name the canvas already had (the seeded file) survives.
    expect(nameInput().value).toBe('ship-it')
    await screen.findByText('Planner unavailable — added a single step. Edit, then Save.')
  })
})

// ---- save --------------------------------------------------------------------------------------

describe('save', () => {
  it('keeps Save off with a visible No unsaved changes cue while the canvas matches the saved file, and turns it on after an edit', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const save = () => document.querySelector<HTMLButtonElement>('[data-slot="wb-save"]')!
    const cue = () => document.querySelector('[data-slot="wb-save-cue"]')
    expect(save().disabled).toBe(true)
    expect(cue()?.textContent).toBe('No unsaved changes')
    expect(save().getAttribute('aria-describedby')).toBe(cue()?.id)
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Fix, then review.' } })
    expect(save().disabled).toBe(false)
    expect(cue()).toBeNull()
    expect(save().hasAttribute('aria-describedby')).toBe(false)
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Fix then review.' } })
    expect(save().disabled).toBe(true)
    fireEvent.change(nameInput(), { target: { value: 'ship-it-copy' } })
    expect(save().disabled).toBe(false)
  })

  it('a pure stack saves in the portable compact form', async () => {
    const sent = stubFetch({
      'POST /api/v1/workflows': [
        () => jsonResponse({ path: '.ai/cezar/workflows/ship-it.yaml', name: 'ship-it' }, 201),
      ],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Fix, then review.' } })
    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await screen.findByText('Saved — ship-it.yaml')
    expect(sent.find((r) => r.method === 'POST' && r.path === '/api/v1/workflows')?.body).toEqual({
      name: 'ship-it',
      description: 'Fix, then review.',
      skills: ['om-fix', 'om-review'],
    })
  })

  it('a 409 opens the overwrite confirm; confirming retries with overwrite: true', async () => {
    const sent = stubFetch({
      'POST /api/v1/workflows': [
        () => jsonResponse({ error: 'workflow file already exists', exists: true }, 409),
        () => jsonResponse({ path: '.ai/cezar/workflows/ship-it.yaml', name: 'ship-it' }, 201),
      ],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Fix, then review.' } })
    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await screen.findByText('“ship-it” already exists')
    fireEvent.click(document.querySelector('[data-slot="wb-overwrite-confirm"]')!)

    await screen.findByText('Saved — ship-it.yaml')
    const posts = sent.filter((r) => r.method === 'POST' && r.path === '/api/v1/workflows')
    expect(posts).toHaveLength(2)
    expect(posts[0]!.body).not.toHaveProperty('overwrite')
    expect(posts[1]!.body).toMatchObject({ name: 'ship-it', overwrite: true })
  })

  it('an empty canvas refuses to save with the legacy message', async () => {
    const sent = stubFetch({}, [QUICK])
    renderAt('/workflows')
    await screen.findByText('Drop a skill here — or Import a workflow.yaml')

    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await screen.findByText('Add at least one step first.')
    expect(sent.some((r) => r.method === 'POST')).toBe(false)
  })
})

// ---- delete / new ------------------------------------------------------------------------------

describe('delete and “+ new”', () => {
  it('Delete exists only for saved files, confirms, DELETEs and resets the canvas', async () => {
    const sent = stubFetch({
      'DELETE /api/v1/workflows/ship-it': [
        () => jsonResponse({ ok: true, path: '.ai/cezar/workflows/ship-it.yaml' }),
      ],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))

    await chooseMenuAction('wb-delete')
    await screen.findByText('Delete workflow “ship-it”?')
    fireEvent.click(document.querySelector('[data-slot="wb-delete-confirm"]')!)

    await screen.findByText('Deleted "ship-it".')
    expect(sent.some((r) => r.method === 'DELETE' && r.path === '/api/v1/workflows/ship-it')).toBe(true)
    await waitFor(() => expect(stepCards()).toHaveLength(0))
    expect(nameInput().value).toBe('my-workflow')
  })


})


describe('unsaved edits (hearsay-tools/squawk#4381)', () => {
  const dialog = () => document.querySelector('[data-slot="discard-changes-dialog"]')

  async function editShipIt() {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.click(screen.getByLabelText('Move step 1 down'))
    expect(stepIds()).toEqual(['om-review', 'om-fix'])
  }

  it('asks before another workflow replaces the edits; Keep editing keeps them', async () => {
    await editShipIt()
    await chooseOption('Workflow', 'quick-task')
    await waitFor(() => expect(dialog()?.textContent).toContain('ship-it'))
    expect(hasUnsentInput()).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(dialog()).toBeNull())
    expect(stepIds()).toEqual(['om-review', 'om-fix'])
    expect(selectedValue('Workflow')).toBe('ship-it')
  })

  it('Discard changes loads the picked workflow and leaves nothing unsaved', async () => {
    await editShipIt()
    await chooseOption('Workflow', 'quick-task')
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(nameInput().value).toBe('quick-task'))
    expect(hasUnsentInput()).toBe(false)
  })

  it('asks before New workflow replaces the edits', async () => {
    await editShipIt()
    fireEvent.click(screen.getByRole('button', { name: 'New workflow' }))
    await waitFor(() => expect(dialog()).toBeTruthy())
    expect(stepCards()).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(stepCards()).toHaveLength(0))
    expect(nameInput().value).toBe('my-workflow')
  })

  it('switches without asking while the canvas matches what was loaded', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    expect(hasUnsentInput()).toBe(false)
    await chooseOption('Workflow', 'quick-task')
    expect(nameInput().value).toBe('quick-task')
    // An untouched built-in is not an edit either.
    fireEvent.click(screen.getByRole('button', { name: 'New workflow' }))
    expect(nameInput().value).toBe('my-workflow')
    expect(dialog()).toBeNull()
  })

  it('says a renamed saved workflow saves as a new one and the old file stays', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    expect(document.querySelector('[data-slot="wb-rename-note"]')).toBeNull()
    fireEvent.change(nameInput(), { target: { value: 'ship-it-v2' } })
    const note = document.querySelector('[data-slot="wb-rename-note"]')
    expect(note?.textContent).toBe('Saving creates a new workflow “ship-it-v2”. “ship-it” stays as it is.')
    fireEvent.change(nameInput(), { target: { value: 'ship-it' } })
    expect(document.querySelector('[data-slot="wb-rename-note"]')).toBeNull()
    // The same slug saves over ship-it.yaml, so no copy is promised.
    fireEvent.change(nameInput(), { target: { value: 'Ship It' } })
    expect(document.querySelector('[data-slot="wb-rename-note"]')).toBeNull()
  })

  it('a name with no slug characters saves to the server’s fallback file, so only that rename promises a copy', async () => {
    const CHAIN: WorkflowDef = { ...SHIP, name: 'chain', path: '.ai/cezar/workflows/chain.yaml' }
    stubFetch({}, [CHAIN])
    renderAt('/workflows')
    await waitFor(() => expect(nameInput().value).toBe('chain'))
    // 部署 has no slug characters: the server saves it as chain.yaml, over the loaded file.
    fireEvent.change(nameInput(), { target: { value: '部署' } })
    expect(document.querySelector('[data-slot="wb-rename-note"]')).toBeNull()
    fireEvent.change(nameInput(), { target: { value: 'chain-two' } })
    expect(document.querySelector('[data-slot="wb-rename-note"]')).toBeTruthy()
  })

  it('a save that finishes after Load replaced the canvas leaves the new canvas clean', async () => {
    let answer: (response: Response) => void = () => {}
    stubFetch({ 'POST /api/v1/workflows': [() => new Promise<Response>((resolve) => { answer = resolve })] })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.click(screen.getByLabelText('Move step 1 down'))
    fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }))
    await chooseOption('Workflow', 'quick-task')
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(nameInput().value).toBe('quick-task'))
    answer(jsonResponse({ path: '.ai/cezar/workflows/ship-it.yaml', name: 'ship-it' }, 201))
    await screen.findByText('Saved — ship-it.yaml')
    expect(hasUnsentInput()).toBe(false)
    expect(document.querySelector('[data-slot="wb-rename-note"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New workflow' }))
    expect(dialog()).toBeNull()
  })

  it('a saved description no longer holds a reload', async () => {
    const stop = trackTyping()
    try {
      stubFetch({ 'POST /api/v1/workflows': [() => jsonResponse({ path: '.ai/cezar/workflows/ship-it.yaml', name: 'ship-it' }, 201)] })
      renderAt('/workflows')
      await waitFor(() => expect(stepCards()).toHaveLength(2))
      const description = screen.getByLabelText('Description') as HTMLTextAreaElement
      description.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(description, { target: { value: 'Fix, then review.' } })
      description.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)
      fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }))
      await screen.findByText('Saved — ship-it.yaml')
      expect(hasUnsentInput()).toBe(false)
    } finally {
      stop()
    }
  })

  it('a save makes the saved canvas the new starting point', async () => {
    stubFetch({ 'POST /api/v1/workflows': [() => jsonResponse({ path: '.ai/cezar/workflows/ship-it.yaml', name: 'ship-it' }, 201)] })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.click(screen.getByLabelText('Move step 1 down'))
    fireEvent.click(screen.getByRole('button', { name: 'Save workflow' }))
    await screen.findByText('Saved — ship-it.yaml')
    expect(hasUnsentInput()).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'New workflow' }))
    expect(dialog()).toBeNull()
    expect(nameInput().value).toBe('my-workflow')
  })
})

describe('design workflow controls', () => {
  it('keeps Description on its own line below the name; a loaded file’s description round-trips in YAML', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const description = screen.getByLabelText('Description') as HTMLTextAreaElement
    expect(description).not.toBeNull()
    await chooseOption('Workflow', 'quick-task')
    expect(nameInput().value).toBe('quick-task')
    expect(description.value).toBe('One agent run on your task — no ceremony.')
    expect(yamlText()).toContain('One agent run on your task — no ceremony.')
    fireEvent.change(description, { target: { value: 'Edited chain' } })
    expect(yamlText()).toContain('Edited chain')
  })

  it('reorders without dragging and keeps boundary controls disabled', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    expect((screen.getByLabelText('Move step 1 up') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('Move step 1 down'))
    expect(stepIds()).toEqual(['om-review', 'om-fix'])
    expect(yamlText().indexOf('- om-review')).toBeLessThan(yamlText().indexOf('- om-fix'))
    expect((screen.getByLabelText('Move step 2 down') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByLabelText('Move step 2 up'))
    expect(stepIds()).toEqual(['om-fix', 'om-review'])
  })
})

describe('header and retry cues', () => {
  const LOOP: WorkflowDef = {
    name: 'loop',
    source: 'file',
    path: '.ai/cezar/workflows/loop.yaml',
    steps: [
      { id: 'om-fix', name: 'om-fix', skill: 'om-fix', prompt: '{{task}}' },
      { id: 'om-review', name: 'om-review', skill: 'om-review', prompt: '{{task}}' },
      { id: 'tests', command: 'npm test', onFail: { retry: 'om-fix', max: 3 } },
    ],
  }
  const card = (id: string) => document.querySelector<HTMLElement>(`[data-slot="wb-step"][data-id="${id}"]`)!

  it('puts the switcher and the file actions in the page header, above the details lines', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const header = document.querySelector<HTMLElement>('[data-slot="page-shell-header"]')!
    expect(within(header).getByRole('combobox', { name: 'Workflow' })).toBeTruthy()
    for (const name of ['New workflow', 'Save workflow', 'More workflow actions']) {
      expect(within(header).getByRole('button', { name })).toBeTruthy()
    }
    for (const name of ['Import', 'Export', 'Auto-build', 'Delete']) {
      expect(within(header).queryByRole('button', { name })).toBeNull()
    }
    expect(within(header).queryByLabelText('Workflow name')).toBeNull()
    expect(document.querySelector('[data-slot="page-shell-body"] [data-slot="wb-details"]')).not.toBeNull()
  })

  it('makes New workflow the one primary action and keeps the save cue beside Save', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const header = document.querySelector<HTMLElement>('[data-slot="page-shell-header"]')!
    const primary = header.querySelector<HTMLElement>('[data-slot="page-header-primary"]')!
    expect(within(primary).getByRole('button', { name: 'New workflow' }).dataset.variant).toBe('primary')
    expect(header.querySelectorAll('[data-variant="primary"]')).toHaveLength(1)
    const save = within(header).getByRole('button', { name: 'Save workflow' })
    expect(save.dataset.variant).toBe('outline')
    const cue = header.querySelector<HTMLElement>('[data-slot="wb-save-cue"]')!
    expect(cue.textContent).toBe('No unsaved changes')
    expect(cue.nextElementSibling).toBe(save)
    expect(save.getAttribute('aria-describedby')).toBe(cue.id)
  })

  it('lists Import, Export, Auto-build and a destructive Delete in the overflow menu at a 44px row height', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const menu = await openMoreMenu()
    const items = within(menu).getAllByRole('menuitem')
    expect(items.map((item) => item.textContent)).toEqual(['Import', 'Export', 'Auto-build', 'Delete'])
    for (const item of items) expect(item.className).toContain('min-h-[44px]')
    expect(within(menu).getByRole('menuitem', { name: 'Delete' }).dataset.variant).toBe('destructive')
  })

  it('opens the menu and runs Auto-build from the keyboard, then focuses the brief', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    moreButton().focus()
    fireEvent.keyDown(moreButton(), { key: 'Enter' })
    const menu = await screen.findByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Import' })))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Export'))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Auto-build'))
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' })
    const brief = await screen.findByLabelText('Describe the chain to build')
    await waitFor(() => expect(document.activeElement).toBe(brief))
    // The same item closes the panel again.
    expect(within(await openMoreMenu()).getByRole('menuitem', { name: 'Close Auto-build' })).toBeTruthy()
    await closeMoreMenu()
  })

  it('opens Import and the Delete confirmation from the menu with focus inside each dialog', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    await chooseMenuAction('wb-import')
    const importDialog = await screen.findByRole('dialog')
    await waitFor(() => expect(importDialog.contains(document.activeElement)).toBe(true))
    fireEvent.click(within(importDialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await chooseMenuAction('wb-delete')
    const confirm = await screen.findByRole('alertdialog')
    await waitFor(() => expect(confirm.contains(document.activeElement)).toBe(true))
    fireEvent.click(within(confirm).getByRole('button', { name: 'Keep the file' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('shows the loop on the check step, marks its target and joins the cards by flow lines', async () => {
    stubFetch({}, [LOOP])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(3))
    expect(card('tests').querySelector('[data-slot="wb-step-retry"]')?.textContent).toBe('Retry from 01 · up to ×3')
    expect(card('tests').querySelector('[data-slot="wb-step-kind"]')?.textContent).toBe('Command step')
    expect(card('tests').querySelector('[data-slot="wb-step-summary"]')?.textContent).toBe('$ npm test')
    expect(card('om-fix').querySelector('[data-slot="wb-step-retry-target"]')?.textContent).toBe('Retry target of 03')
    expect(card('om-review').querySelector('[data-slot="wb-step-retry-target"]')).toBeNull()
    // One line between each pair of cards, none above the first.
    expect(document.querySelectorAll('[data-slot="wb-step-connector"]')).toHaveLength(2)
  })

  it('turns the cue into a danger reason when an edit breaks the link', async () => {
    stubFetch({}, [LOOP])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(3))
    fireEvent.click(screen.getByLabelText('Move step 1 down'))
    fireEvent.click(screen.getByLabelText('Move step 2 down'))
    const cue = card('tests').querySelector<HTMLElement>('[data-slot="wb-step-retry"]')!
    expect(cue.dataset.state).toBe('not-earlier')
    expect(cue.textContent).toBe('Retry target “om-fix” must come before this step')
    expect(document.querySelector('[data-slot="wb-step-retry-target"]')).toBeNull()
    fireEvent.click(within(card('om-fix')).getByRole('button', { name: /^Remove step/ }))
    expect(card('tests').querySelector('[data-slot="wb-step-retry"]')?.textContent).toBe('Retry target “om-fix” is missing')
  })
})

// The route owns these transitions; the section tests cover only the individual controls.
describe('draft editing and cancelled actions', () => {
  it('clears metadata for a new draft and only offers Delete for the matching saved file', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.change(nameInput(), { target: { value: 'unsaved' } })
    expect((await openMoreMenu()).querySelector('[data-slot="wb-delete"]')).toBeNull()
    await closeMoreMenu()
    await chooseOption('Workflow', 'quick-task')
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
    expect(nameInput().value).toBe('quick-task')
    expect((await openMoreMenu()).querySelector('[data-slot="wb-delete"]')).toBeNull()
    await closeMoreMenu()
    fireEvent.click(screen.getByRole('button', { name: 'New workflow' }))
    expect((screen.getByLabelText('Description') as HTMLTextAreaElement).value).toBe('')
    expect(stepIds()).toEqual([])
    expect(nameInput().value).toBe('my-workflow')
    await screen.findByText('Drop a skill here — or Import a workflow.yaml')
  })

  it('filters the palette and marks only skills already in the flow', async () => {
    stubFetch({}, [{ ...SHIP, steps: [SHIP.steps[0]!, QUICK.steps[0]!] }])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const palette = (skill: string) => document.querySelector(`[data-slot="wb-skill"][data-skill="${skill}"]`)!
    expect(palette('om-fix').getAttribute('data-in-flow')).toBe('true')
    expect(palette('om-review').hasAttribute('data-in-flow')).toBe(false)
    const filter = screen.getByLabelText('Filter skills') as HTMLInputElement
    expect(filter.value).toBe('')
    fireEvent.change(filter, { target: { value: 'om-review' } })
    expect(document.querySelectorAll('[data-slot="wb-skill"]')).toHaveLength(1)
    expect(palette('om-review')).toBeTruthy()
  })

  it('resets the picker filter and selection on each opening', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add step' })
    expect((within(dialog).getByLabelText('Filter skills') as HTMLInputElement).value).toBe('')
    fireEvent.change(within(dialog).getByLabelText('Filter skills'), { target: { value: 'om-review' } })
    fireEvent.click(within(dialog).getByRole('radio', { name: /om-review/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
    const reopened = await screen.findByRole('dialog', { name: 'Add step' })
    expect((within(reopened).getByLabelText('Filter skills') as HTMLInputElement).value).toBe('')
    expect(within(within(reopened).getByRole('radiogroup', { name: 'Available skills' })).getAllByRole('radio')).toHaveLength(2)
    expect((within(reopened).getByRole('radio', { name: 'Skill' }) as HTMLInputElement).checked).toBe(true)
    expect((within(reopened).getByRole('radio', { name: /om-review/ }) as HTMLInputElement).checked).toBe(false)
    expect((within(reopened).getByRole('button', { name: 'Add selected skill' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('cancels import, clears the error and paste, then clears the successful paste too', async () => {
    stubFetch({ 'POST /api/v1/workflows/parse': [
      () => jsonResponse({ error: 'Invalid workflow' }, 400),
      () => jsonResponse({ name: 'recovered', description: 'Imported description', steps: [SHIP.steps[1]!] }),
    ] })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const open = () => chooseMenuAction('wb-import')
    await open()
    expect((screen.getByLabelText('Workflow YAML to import') as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Workflow YAML to import'), { target: { value: 'invalid' } })
    fireEvent.click(document.querySelector('[data-slot="wb-import-run"]')!)
    await screen.findByText('Invalid workflow')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await open()
    expect((screen.getByLabelText('Workflow YAML to import') as HTMLTextAreaElement).value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.change(screen.getByLabelText('Workflow YAML to import'), { target: { value: 'name: recovered' } })
    fireEvent.click(document.querySelector('[data-slot="wb-import-run"]')!)
    await waitFor(() => expect(nameInput().value).toBe('recovered'))
    expect((screen.getByLabelText('Description') as HTMLTextAreaElement).value).toBe('Imported description')
    expect(screen.queryByRole('dialog')).toBeNull()
    await open()
    expect((screen.getByLabelText('Workflow YAML to import') as HTMLTextAreaElement).value).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('cancels a proposed chain and clears the brief on cancel and on success', async () => {
    stubFetch({ 'POST /api/v1/plan': [() => jsonResponse({ steps: [QUICK.steps[0]!], fallback: false })] })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    const open = () => chooseMenuAction('wb-auto')
    await open()
    expect((screen.getByLabelText('Describe the chain to build') as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Describe the chain to build'), { target: { value: 'discard this' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Describe the chain to build')).toBeNull()
    expect(stepIds()).toEqual(['om-fix', 'om-review'])
    await open()
    expect((screen.getByLabelText('Describe the chain to build') as HTMLTextAreaElement).value).toBe('')
    fireEvent.change(screen.getByLabelText('Describe the chain to build'), { target: { value: 'build this' } })
    fireEvent.click(screen.getByRole('button', { name: 'Build chain' }))
    await screen.findByText('Built "ship-it" — review, tweak, then Save.')
    expect(screen.queryByLabelText('Describe the chain to build')).toBeNull()
    await open()
    expect((screen.getByLabelText('Describe the chain to build') as HTMLTextAreaElement).value).toBe('')
  })

  it.each(['overwrite', 'delete'] as const)('dismissing %s keeps the draft and makes no write', async (action) => {
    const sent = stubFetch({ 'POST /api/v1/workflows': [() => jsonResponse({ error: 'Exists', exists: true }, 409)] })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    if (action === 'overwrite') fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Fix, then review.' } })
    if (action === 'overwrite') fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    else await chooseMenuAction('wb-delete')
    const dialog = await screen.findByRole('alertdialog')
    // Fake time drains mutation callbacks; the refused write cannot arrive after the assertion.
    vi.useFakeTimers()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep the file' }))
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(stepIds()).toEqual(['om-fix', 'om-review'])
    expect(sent.filter((r) => r.method !== 'GET')).toHaveLength(action === 'overwrite' ? 1 : 0)
  })
})

describe('workflow failures and submission guards', () => {
  it('shows a workflow catalog error instead of the editor', async () => {
    stubFetch({ 'GET /api/v1/workflows': [() => jsonResponse({ error: 'Cannot read workflows' }, 403)] })
    renderAt('/workflows')
    await screen.findByText('Could not load workflows')
    expect(screen.getByText('Cannot read workflows')).toBeTruthy()
    expect(screen.queryByLabelText('Workflow name')).toBeNull()
  })

  it.each(['save', 'auto', 'delete'] as const)('reports a %s failure with a danger status and keeps the draft', async (action) => {
    const endpoint = { save: 'POST /api/v1/workflows', auto: 'POST /api/v1/plan', delete: 'DELETE /api/v1/workflows/ship-it' }[action]
    stubFetch({ [endpoint]: [() => jsonResponse({ error: 'Read only', exists: false }, 403)] })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    if (action === 'save') fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Fix, then review.' } })
    if (action === 'save') fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    else await chooseMenuAction(`wb-${action}`)
    if (action === 'auto') {
      fireEvent.change(screen.getByLabelText('Describe the chain to build'), { target: { value: 'build chain' } })
      fireEvent.click(screen.getByRole('button', { name: 'Build chain' }))
    }
    if (action === 'delete') fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete workflow' }))
    expect((await screen.findByText('Read only')).closest('[role="status"]')?.getAttribute('data-tone')).toBe('danger')
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(nameInput().value).toBe('ship-it')
    expect(stepIds()).toEqual(['om-fix', 'om-review'])
  })

  it('focuses a blank name without submitting, and recognises a padded saved name', async () => {
    const sent = stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    fireEvent.change(nameInput(), { target: { value: '  ship-it  ' } })
    expect((await openMoreMenu()).querySelector('[data-slot="wb-delete"]')).toBeTruthy()
    await closeMoreMenu()
    fireEvent.change(nameInput(), { target: { value: '  ' } })
    vi.useFakeTimers()
    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(document.activeElement).toBe(nameInput())
    expect(sent.filter((r) => r.method === 'POST')).toEqual([])
  })

  it('ignores whitespace-only import and keyboard auto requests', async () => {
    const sent = stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    await chooseMenuAction('wb-import')
    vi.useFakeTimers()
    fireEvent.change(screen.getByLabelText('Workflow YAML to import'), { target: { value: ' \n ' } })
    fireEvent.click(document.querySelector('[data-slot="wb-import-run"]')!)
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(sent.filter((r) => r.method === 'POST')).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    vi.useRealTimers()
    await chooseMenuAction('wb-auto')
    vi.useFakeTimers()
    const brief = screen.getByLabelText('Describe the chain to build')
    fireEvent.change(brief, { target: { value: ' \n ' } })
    fireEvent.keyDown(brief, { key: 'Enter', ctrlKey: true })
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(sent.filter((r) => r.method === 'POST')).toEqual([])
  })

  it('trims a brief and refuses a second keyboard request while the planner is pending', async () => {
    let finish!: (response: Response) => void
    const response = new Promise<Response>((resolve) => { finish = resolve })
    const sent = stubFetch({ 'POST /api/v1/plan': [() => response] })
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    await chooseMenuAction('wb-auto')
    const brief = screen.getByLabelText('Describe the chain to build')
    fireEvent.change(brief, { target: { value: '  test then review  ' } })
    fireEvent.keyDown(brief, { key: 'Enter', ctrlKey: true })
    await screen.findByRole('button', { name: 'Building…' })
    vi.useFakeTimers()
    fireEvent.keyDown(brief, { key: 'Enter', ctrlKey: true })
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(sent.filter((r) => r.path === '/api/v1/plan')).toEqual([
      { path: '/api/v1/plan', method: 'POST', body: { task: 'test then review' } },
    ])
    await act(async () => {
      finish(jsonResponse({ name: 'planned', steps: [QUICK.steps[0]!], fallback: false }))
      await vi.advanceTimersByTimeAsync(0)
    })
    expect(nameInput().value).toBe('planned')
  })
})

/** jsdom has no layout. Model 100px cards with the canvas's gap-4 (16px) between them.
 * The canvas fits those cards; its absolute tail indicator adds no height or padding.
 * An empty canvas instead fits the padded drop hint. */
function layOutWorkflow() {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const ids = canvasIds()
    const card = this.closest('li')?.querySelector<HTMLElement>('[data-slot="wb-step"]')
    const palette = this.closest<HTMLElement>('[data-slot="wb-skill"]')
    if (card) {
      const index = ids.indexOf(card.dataset.id)
      return new DOMRect(0, index * 116, 400, 100)
    }
    if (this.matches('[data-slot="wb-steps"]')) {
      const height = ids.length === 0 ? 100 : ids.length * 100 + (ids.length - 1) * 16
      return new DOMRect(0, 0, 400, height)
    }
    if (palette) return new DOMRect(600, palette.dataset.skill === 'om-fix' ? 0 : 60, 200, 44)
    // DragOverlay measures its fixed wrapper, whose inline dimensions come from the source.
    const overlay = this.parentElement
    if (overlay?.style.position === 'fixed') {
      return new DOMRect(Number.parseFloat(overlay.style.left), Number.parseFloat(overlay.style.top),
        Number.parseFloat(overlay.style.width), Number.parseFloat(overlay.style.height))
    }
    return new DOMRect(0, 0, 0, 0)
  })
  // PointerSensor reads the standard pointer fields; jsdom has no PointerEvent constructor.
  class TestPointerEvent extends MouseEvent {
    readonly isPrimary = true
    readonly pointerId = 1
    readonly pointerType = 'mouse'
  }
  vi.stubGlobal('PointerEvent', TestPointerEvent)
  vi.useFakeTimers()
}

async function dragKey(target: HTMLElement, code: string) {
  await act(async () => {
    fireEvent.keyDown(target, { code, key: code === 'Space' ? ' ' : code })
    // Advance the sensor's listener attachment and animation frames, without real-time sleeps.
    await vi.advanceTimersByTimeAsync(20)
  })
}

async function pointerMove(x: number, y: number) {
  act(() => { fireEvent.pointerMove(document, { clientX: x, clientY: y }) })
  await act(() => vi.advanceTimersByTimeAsync(20))
}

async function dropPointer() {
  await act(async () => {
    fireEvent.pointerUp(document)
    await vi.advanceTimersByTimeAsync(300)
  })
}

const canvas = () => document.querySelector<HTMLElement>('[data-slot="wb-steps"]')!
const canvasIds = () => [...canvas().querySelectorAll<HTMLElement>('[data-slot="wb-step"]')].map((card) => card.dataset.id)
const dropLine = () => document.querySelector<HTMLElement>('[data-slot="wb-drop-line"]')

async function liftPalette() {
  const pill = document.querySelector<HTMLElement>('[data-slot="wb-skill"][data-skill="om-review"]')!
  fireEvent.pointerDown(pill, { button: 0, clientX: 610, clientY: 82 })
  await pointerMove(620, 82)
  expect(canvas().getAttribute('data-dragging')).toBe('true')
}

describe('workflow drag and drop through real sensors', () => {
  it('moves a step from the keyboard and removes the insert indicator after the drop', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    layOutWorkflow()
    const grip = screen.getByRole('button', { name: 'Reorder step 1: om-fix' })
    grip.focus()
    expect(canvas().hasAttribute('data-dragging')).toBe(false)
    expect(dropLine()).toBeNull()
    await dragKey(grip, 'Space')
    expect(grip.getAttribute('aria-pressed')).toBe('true')
    expect(canvas().getAttribute('data-dragging')).toBe('true')
    expect(dropLine()).toBeNull() // The active card is never its own insertion target.
    await dragKey(grip, 'ArrowDown')
    expect(dropLine()?.parentElement?.querySelector<HTMLElement>('[data-slot="wb-step"]')?.dataset.id).toBe('om-review')
    await dragKey(grip, 'Space')
    await act(() => vi.advanceTimersByTimeAsync(300))
    expect(canvasIds()).toEqual(['om-review', 'om-fix'])
    expect(stepIds()).toEqual(['om-review', 'om-fix'])
    expect(yamlText().indexOf('- om-review')).toBeLessThan(yamlText().indexOf('- om-fix'))
    expect(canvas().hasAttribute('data-dragging')).toBe(false)
    expect(dropLine()).toBeNull()
  })

  it('cancels a move with Escape and leaves both execution order and indicators unchanged', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    layOutWorkflow()
    const grip = screen.getByRole('button', { name: 'Reorder step 1: om-fix' })
    grip.focus()
    await dragKey(grip, 'Space')
    await dragKey(grip, 'ArrowDown')
    expect(dropLine()).toBeTruthy()
    await dragKey(grip, 'Escape')
    expect(canvasIds()).toEqual(['om-fix', 'om-review'])
    expect(stepIds()).toEqual(['om-fix', 'om-review'])
    expect(canvas().hasAttribute('data-dragging')).toBe(false)
    expect(dropLine()).toBeNull()
  })

  it('copies a palette skill before a hovered card instead of appending it', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    layOutWorkflow()
    await liftPalette()
    await pointerMove(110, 166)
    expect(dropLine()?.parentElement?.querySelector<HTMLElement>('[data-slot="wb-step"]')?.dataset.id).toBe('om-review')
    await dropPointer()
    expect(stepIds()).toEqual(['om-fix', 'om-review-2', 'om-review'])
    expect(canvas().hasAttribute('data-dragging')).toBe(false)
    expect(dropLine()).toBeNull()
  })

  it('copies a palette skill into an empty canvas', async () => {
    stubFetch({}, [QUICK])
    renderAt('/workflows')
    await screen.findByText('Drop a skill here — or Import a workflow.yaml')
    layOutWorkflow()
    await liftPalette()
    await pointerMove(110, 50)
    expect(dropLine()).toBeNull()
    await dropPointer()
    expect(stepIds()).toEqual(['om-review'])
    expect(screen.queryByText('Drop a skill here — or Import a workflow.yaml')).toBeNull()
    expect(canvas().hasAttribute('data-dragging')).toBe(false)
  })

  it('moves a step to the last card when dropped below the content-sized canvas', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    layOutWorkflow()
    const grip = screen.getByRole('button', { name: 'Reorder step 1: om-fix' })
    fireEvent.pointerDown(grip, { button: 0, clientX: 10, clientY: 50 })
    await pointerMove(20, 50)
    await pointerMove(10, 300)
    // closestCenter keeps the last card as the nearest target even below its bottom edge.
    expect(dropLine()?.parentElement?.querySelector<HTMLElement>('[data-slot="wb-step"]')?.dataset.id).toBe('om-review')
    await dropPointer()
    expect(stepIds()).toEqual(['om-review', 'om-fix'])
    expect(canvas().hasAttribute('data-dragging')).toBe(false)
  })


})

it('reads each saved step from its own runner and account', async () => {
  const sent = stubFetch({
    'GET /api/v1/runner-skills?runner=codex&account=work': [() => jsonResponse({ runner: 'codex', skills: [{ id: 'plugin:check', name: 'Check', description: 'Work account checks' }], problems: [], source: 'live' })],
  }, [{ ...SHIP, steps: [{ id: 'check', skill: 'plugin:check', runner: 'codex', agentProfile: 'work' }] }])
  renderAt('/workflows')
  await screen.findByText('Work account checks')
  expect(sent.some((request) => request.path === '/api/v1/runner-skills?runner=codex&account=work')).toBe(true)
})

describe('Prompt and Command steps (hearsay-tools/squawk#4451)', () => {
  /** A saved flow with one step of each built-in kind. */
  const MIXED: WorkflowDef = {
    name: 'mixed',
    source: 'file',
    path: '.ai/cezar/workflows/mixed.yaml',
    steps: [
      { id: 'review', prompt: 'Review the diff.' },
      { id: 'om-fix', name: 'om-fix', skill: 'om-fix', prompt: '{{task}}' },
      { id: 'tests', command: 'npm test' },
    ],
  }
  const save = () => document.querySelector<HTMLButtonElement>('[data-slot="wb-save"]')!
  const cue = () => document.querySelector('[data-slot="wb-save-cue"]')?.textContent

  async function openAddStep() {
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }))
    return screen.findByRole('dialog', { name: 'Add step' })
  }

  it('adds Skill, Prompt and Command steps from Add step, and the YAML and Save follow at once', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    expect(save().disabled).toBe(true)

    let dialog = await openAddStep()
    fireEvent.click(within(dialog).getByRole('radio', { name: /om-review/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add selected skill' }))
    expect(stepIds()).toEqual(['om-fix', 'om-review', 'om-review-2'])
    expect(save().disabled).toBe(false)

    dialog = await openAddStep()
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Prompt' }))
    expect(within(dialog).queryByLabelText('Filter skills')).toBeNull()
    const addPrompt = within(dialog).getByRole('button', { name: 'Add prompt step' }) as HTMLButtonElement
    fireEvent.change(within(dialog).getByLabelText('Prompt the agent runs'), { target: { value: '   ' } })
    expect(addPrompt.disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Prompt the agent runs'), { target: { value: ' Summarize {{task}} ' } })
    fireEvent.click(addPrompt)

    dialog = await openAddStep()
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Command' }))
    fireEvent.change(within(dialog).getByLabelText('Shell command'), { target: { value: 'npm test' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add command step' }))

    expect(stepIds()).toEqual(['om-fix', 'om-review', 'om-review-2', 'prompt', 'command'])
    expect(stepCards()[3]?.querySelector('[data-slot="wb-step-kind"]')?.textContent).toBe('Prompt step')
    expect(stepCards()[4]?.querySelector('[data-slot="wb-step-kind"]')?.textContent).toBe('Command step')
    expect(yamlText()).toContain('  - id: prompt\n    prompt: "Summarize {{task}}"\n')
    expect(yamlText()).toContain('  - id: command\n    command: npm test\n')
    expect(save().disabled).toBe(false)
  })

  it('reopens Add step on the Skill kind with no text left over', async () => {
    stubFetch()
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(2))
    let dialog = await openAddStep()
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Command' }))
    fireEvent.change(within(dialog).getByLabelText('Shell command'), { target: { value: 'make' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(stepCards()).toHaveLength(2)
    dialog = await openAddStep()
    expect((within(dialog).getByRole('radio', { name: 'Skill' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Command' }))
    expect((within(dialog).getByLabelText('Shell command') as HTMLTextAreaElement).value).toBe('')
  })

  it('refuses Prompt and Command steps at the step cap', async () => {
    stubFetch({}, [FULL])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(8))
    const dialog = await openAddStep()
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Prompt' }))
    fireEvent.change(within(dialog).getByLabelText('Prompt the agent runs'), { target: { value: 'More' } })
    expect((within(dialog).getByRole('button', { name: 'Add prompt step' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('edits Prompt and Command steps inline, saves the edited YAML, and blocks Save on blank text', async () => {
    const sent = stubFetch({
      'POST /api/v1/workflows': [() => jsonResponse({ path: '.ai/cezar/workflows/mixed.yaml', name: 'mixed' }, 201)],
    }, [MIXED])
    renderAt('/workflows')
    await waitFor(() => expect(stepCards()).toHaveLength(3))
    expect(cue()).toBe('No unsaved changes')
    // Skill steps keep their read-only body.
    expect(within(stepCards()[1]!).queryByRole('button', { name: /^Edit/ })).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Edit prompt of step 1' }))
    const prompt = screen.getByLabelText('Step 1 prompt') as HTMLTextAreaElement
    expect(prompt.value).toBe('Review the diff.')
    fireEvent.change(prompt, { target: { value: 'Review the diff twice.' } })
    expect(yamlText()).toContain('prompt: Review the diff twice.')
    // The open textarea stands in for the summary line.
    expect(stepCards()[0]?.querySelector('[data-slot="wb-step-summary"]')).toBeNull()
    expect(save().disabled).toBe(false)
    fireEvent.change(prompt, { target: { value: 'Review the diff.' } })
    expect(save().disabled).toBe(true)
    expect(cue()).toBe('No unsaved changes')

    fireEvent.change(prompt, { target: { value: '  ' } })
    expect(screen.getByText('A prompt step needs text.')).toBeTruthy()
    expect(prompt.getAttribute('aria-invalid')).toBe('true')
    expect(save().disabled).toBe(true)
    expect(cue()).toBe('A step has no text')
    fireEvent.change(prompt, { target: { value: 'Review the diff once more.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Done editing step 1' }))
    expect(screen.queryByLabelText('Step 1 prompt')).toBeNull()
    expect(stepCards()[0]?.querySelector('[data-slot="wb-step-summary"]')?.textContent).toBe('Review the diff once more.')

    fireEvent.click(screen.getByRole('button', { name: 'Edit command of step 3' }))
    fireEvent.change(screen.getByLabelText('Step 3 command'), { target: { value: 'npm run lint\nnpm test' } })
    expect(yamlText()).toContain('    command: |\n      npm run lint\n      npm test\n')
    expect(stepCards()[2]?.querySelector('[data-slot="wb-step-kind"]')?.textContent).toBe('Command step')

    fireEvent.click(save())
    await screen.findByText('Saved — mixed.yaml')
    expect(sent.find((r) => r.method === 'POST' && r.path === '/api/v1/workflows')?.body).toEqual({
      name: 'mixed',
      steps: [
        { id: 'review', prompt: 'Review the diff once more.' },
        MIXED.steps![1],
        { id: 'tests', command: 'npm run lint\nnpm test' },
      ],
    })
  })

  it('a saved step edit no longer holds a reload while its text field stays open', async () => {
    const stop = trackTyping()
    try {
      stubFetch({
        'POST /api/v1/workflows': [() => jsonResponse({ path: '.ai/cezar/workflows/mixed.yaml', name: 'mixed' }, 201)],
      }, [MIXED])
      renderAt('/workflows')
      await waitFor(() => expect(stepCards()).toHaveLength(3))
      fireEvent.click(screen.getByRole('button', { name: 'Edit prompt of step 1' }))
      const prompt = screen.getByLabelText('Step 1 prompt') as HTMLTextAreaElement
      prompt.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(prompt, { target: { value: 'Review the diff twice.' } })
      prompt.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)
      fireEvent.click(save())
      await screen.findByText('Saved — mixed.yaml')
      expect(screen.getByLabelText('Step 1 prompt')).toBeTruthy()
      expect(hasUnsentInput()).toBe(false)
    } finally {
      stop()
    }
  })
})

describe('workflow delegation & access section', () => {
  const BASE_HEALTH = {
    version: '0.1.3',
    projects: [],
    bootProject: 'default',
    plugins: { loaded: [], failed: [] },
    repoRoot: '/repo',
    repo: { root: '/repo', branch: 'main' },
    defaultRunner: 'claude',
    checks: [],
    forge: null,
    capabilities: {
      localHandoff: true,
      settingsAdmin: true,
      remoteSettingsAdmin: false,
      tokenMetrics: true,
      tokenUsageMetrics: true,
      costMetrics: true,
      automations: false,
      preview: false,
    },
  }
  const HEALTH_WITH_WORKERS = {
    ...BASE_HEALTH,
    capabilities: {
      ...BASE_HEALTH.capabilities,
      workers: true,
      conversations: true,
    },
  }
  const CONFIG_DEFAULT = {
    effectiveAllowWorkers: true,
    effectiveAllowMessaging: true,
    effectiveSpawnGrant: {
      kinds: ['owned-isolated', 'shared'],
      live: 32,
      children: { kinds: ['shared'], live: 1 },
    },
  }
  const CAMPAIGN: WorkflowDef = {
    name: 'epic-campaign',
    description: 'Campaign orchestrator with 3-hop delegation.',
    source: 'file',
    path: '.ai/squawk/workflows/epic-campaign.yaml',
    allowWorkers: true,
    allowMessaging: false,
    spawnGrant: {
      kinds: ['owned-isolated', 'shared'],
      live: 10,
      children: {
        kinds: ['owned-isolated', 'shared'],
        live: 3,
        children: { kinds: ['shared'], live: 1 },
      },
    },
    steps: [{ id: 'campaign', name: 'campaign', skill: 'campaign', prompt: '{{task}}' }],
  }

  it('holds only the wake-up limit when workers and conversations capabilities are absent', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const sent = stubFetch({
      'GET /api/v1/health': [() => jsonResponse(BASE_HEALTH)],
      'GET /api/v1/config': [() => jsonResponse({ ...CONFIG_DEFAULT, wakeLimit: 100 })],
      'POST /api/v1/workflows': [() => jsonResponse({ path: '.ai/squawk/workflows/ship-it.yaml', name: 'ship-it' }, 201)],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepIds()).toEqual(['om-fix', 'om-review']))
    const summary = () => document.querySelector('[data-slot="wb-delegation-summary"]')?.textContent
    fireEvent.click(document.querySelector('[data-slot="wb-delegation-toggle"]')!)
    expect(document.querySelector('[data-slot="wb-allow-workers"]')).toBeNull()
    expect(screen.queryByText('Delegation layers')).toBeNull()

    const limit = screen.getByRole('combobox', { name: 'Timer wake-up limit' })
    await waitFor(() => expect(limit.textContent).toBe('Default (100)'))
    await chooseOption(limit, 'No limit')
    expect(summary()).toBe('No timer limit')
    expect(yamlText()).toContain('wakeLimit: none')
    expect(document.querySelector('[data-slot="wake-limit-warning"]')).not.toBeNull()
    expect((document.querySelector('[data-slot="wb-save"]') as HTMLButtonElement).disabled).toBe(false)

    await chooseOption(limit, /^Default/)
    expect(summary()).toBe('Inherits project defaults')
    expect(yamlText()).not.toContain('wakeLimit')

    await chooseOption(limit, '500')
    expect(summary()).toBe('Timer limit 500')
    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await waitFor(() => expect(sent.find((request) => request.method === 'POST' && request.path === '/api/v1/workflows')?.body).toMatchObject({ wakeLimit: 500 }))
  })

  it('edits custom delegation layers, blocks Save on invalid caps, and saves spawnGrant', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const sent = stubFetch({
      'GET /api/v1/health': [() => jsonResponse(HEALTH_WITH_WORKERS)],
      'GET /api/v1/config': [() => jsonResponse(CONFIG_DEFAULT)],
      'POST /api/v1/workflows': [() => jsonResponse({ path: '.ai/squawk/workflows/ship-it.yaml', name: 'ship-it' }, 201)],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepIds()).toEqual(['om-fix', 'om-review']))

    const summary = await waitFor(() => {
      const node = document.querySelector('[data-slot="wb-delegation-summary"]')
      expect(node).not.toBeNull()
      return node!
    })
    expect(summary.textContent).toBe('Inherits project defaults')

    fireEvent.click(document.querySelector('[data-slot="wb-delegation-toggle"]')!)
    fireEvent.click(screen.getByRole('button', { name: 'Custom layers' }))

    const hop1Live = screen.getByLabelText('Root → L1 workers max concurrent') as HTMLInputElement
    fireEvent.change(hop1Live, { target: { value: '99' } })
    expect(screen.getByText('Enter a whole number from 0 to 32.')).toBeTruthy()
    expect(document.querySelector('[data-slot="wb-save-cue"]')?.textContent).toBe('Fix delegation layer limits')
    expect((document.querySelector('[data-slot="wb-save"]') as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(hop1Live, { target: { value: '8' } })
    expect((document.querySelector('[data-slot="wb-save"]') as HTMLButtonElement).disabled).toBe(false)
    expect(yamlText()).toContain('spawnGrant:')
    expect(yamlText()).toContain('live: 8')

    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await screen.findByText('Saved — ship-it.yaml')
    expect(sent.find((r) => r.method === 'POST' && r.path === '/api/v1/workflows')?.body).toMatchObject({
      name: 'ship-it',
      spawnGrant: {
        kinds: ['owned-isolated', 'shared'],
        live: 8,
        children: { kinds: ['shared'], live: 1 },
      },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Inherit project' }))
    expect(document.querySelector('[data-slot="wb-delegation-summary"]')?.textContent).toBe('Inherits project defaults')
    expect(yamlText()).not.toContain('spawnGrant:')
  })

  it('displays loaded 3-hop campaign delegation summary and YAML fields', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    stubFetch(
      {
        'GET /api/v1/health': [() => jsonResponse(HEALTH_WITH_WORKERS)],
        'GET /api/v1/config': [() => jsonResponse(CONFIG_DEFAULT)],
      },
      [QUICK, CAMPAIGN],
    )
    renderAt('/workflows/epic-campaign')
    await waitFor(() => expect(nameInput().value).toBe('epic-campaign'))

    const summary = await waitFor(() => {
      const node = document.querySelector('[data-slot="wb-delegation-summary"]')
      expect(node).not.toBeNull()
      return node!
    })
    expect(summary.textContent).toBe('Workers on · Messaging off · 3 hops · Root → L1 → L2 → L3')
    expect(yamlText()).toContain('allowWorkers: true')
    expect(yamlText()).toContain('allowMessaging: false')
    expect(yamlText()).toContain('spawnGrant:')
  })

  it('waits for project config before enabling Custom layers, preserves in-flight invalid edits, and guards overwrite saves', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    let resolveConfig!: (response: Response) => void
    const pendingConfig = new Promise<Response>((resolve) => { resolveConfig = resolve })
    let resolveSave!: (response: Response) => void
    const pendingSave = new Promise<Response>((resolve) => { resolveSave = resolve })
    let resolveConflict!: (response: Response) => void
    const pendingConflict = new Promise<Response>((resolve) => { resolveConflict = resolve })

    const sent = stubFetch({
      'GET /api/v1/health': [() => jsonResponse(HEALTH_WITH_WORKERS)],
      'GET /api/v1/config': [() => pendingConfig],
      'POST /api/v1/workflows': [() => pendingSave, () => pendingConflict],
    })
    renderAt('/workflows')
    await waitFor(() => expect(stepIds()).toEqual(['om-fix', 'om-review']))

    await waitFor(() => expect(document.querySelector('[data-slot="wb-delegation-toggle"]')).not.toBeNull())
    fireEvent.click(document.querySelector('[data-slot="wb-delegation-toggle"]')!)

    const customBtn = screen.getByRole('button', { name: 'Custom layers' }) as HTMLButtonElement
    expect(customBtn.disabled).toBe(true)

    resolveConfig(jsonResponse({
      ...CONFIG_DEFAULT,
      effectiveSpawnGrant: { kinds: ['shared'], live: 4 },
    }))
    await waitFor(() => expect(customBtn.disabled).toBe(false))
    fireEvent.click(customBtn)
    expect((screen.getByLabelText('Root → L1 workers max concurrent') as HTMLInputElement).value).toBe('4')

    // Start saving valid grant (live: 4), then enter invalid 99 before save resolves.
    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await waitFor(() => expect(sent.filter((r) => r.method === 'POST' && r.path === '/api/v1/workflows')).toHaveLength(1))
    const hop1Live = screen.getByLabelText('Root → L1 workers max concurrent') as HTMLInputElement
    fireEvent.change(hop1Live, { target: { value: '99' } })

    resolveSave(jsonResponse({ path: '.ai/squawk/workflows/ship-it.yaml', name: 'ship-it' }, 201))
    await screen.findByText('Saved — ship-it.yaml')
    expect(hop1Live.value).toBe('99')
    expect(document.querySelector('[data-slot="wb-save-cue"]')?.textContent).toBe('Fix delegation layer limits')

    // Fix to valid 6, trigger a 409 overwrite dialog, enter invalid 99 before clicking Overwrite.
    fireEvent.change(hop1Live, { target: { value: '6' } })
    fireEvent.click(document.querySelector('[data-slot="wb-save"]')!)
    await waitFor(() => expect(sent.filter((r) => r.method === 'POST' && r.path === '/api/v1/workflows')).toHaveLength(2))
    fireEvent.change(hop1Live, { target: { value: '99' } })
    resolveConflict(jsonResponse({ error: 'already exists', exists: true }, 409))
    const overwriteBtn = await screen.findByRole('button', { name: 'Overwrite' })
    fireEvent.click(overwriteBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Overwrite' })).toBeNull())
    expect(sent.filter((r) => r.method === 'POST' && r.path === '/api/v1/workflows')).toHaveLength(2)
  })
})
