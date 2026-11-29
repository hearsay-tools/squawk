import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { DEFAULT_PROMPT_TEMPLATES } from '@/lib/prompt-templates'
import { hasUnsentInput, trackTyping } from '@/lib/version-reload'
import { PromptTemplatesSection } from './prompt-templates-section'
import { SettingsDraftScope } from './settings-save-bar'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'

/**
 * Settings → Prompt templates (#413): the round-trip against a stubbed `/api/v1/ui-state` — an
 * untouched repo shows the built-ins with nothing persisted yet, edits are local until Save,
 * and Save PUTs the whole `promptTemplates` array (the ui-state merge is shallow, same rule as
 * Appearance's accent/density PUT).
 */

let requests: Array<{ method: string; url: string; body?: unknown }> = []

/** Two skills, deliberately global-first, so the project-first grouping rule (#377) is visible. */
const SKILLS = [
  { id: 'g-review', name: 'g-review', description: 'Global review', path: '/g/g-review', scope: 'user' },
  { id: 'om-fix', name: 'om-fix', description: 'Fix an issue', path: '/p/om-fix', scope: 'repo' },
]

function serve(uiState: Record<string, unknown> = {}, skills: unknown[] = SKILLS) {
  requests = []
  // The skills picker is cmdk, which sizes its list with a ResizeObserver and scrolls the active
  // item into view; jsdom has neither (same stubs as command-palette.test.tsx / github.test.tsx).
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  )
  Element.prototype.scrollIntoView = vi.fn()
  const json = (payload: unknown) =>
    new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
      requests.push({ method, url, body })
      if (url === '/api/v1/config') return new Response(JSON.stringify({ defaultRunner: 'claude' }), { headers: { 'content-type': 'application/json' } })
      if (url === '/api/v1/ui-state' && method === 'GET') return json(uiState)
      if (url === '/api/v1/ui-state' && method === 'PUT')
        return json({ ...uiState, ...(body as Record<string, unknown>) })
      if (url === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
      if (url.startsWith('/api/v1/runner-skills?runner=claude')) return json({ runner: 'claude', skills, problems: [], source: 'live' })
      return new Promise<never>(() => {})
    }),
  )
}

function renderSection() {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SettingsDraftScope>
        <PromptTemplatesSection />
      </SettingsDraftScope>
      <Toaster />
    </QueryClientProvider>,
  )
}

const putBody = () =>
  requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/ui-state')?.body as
    | { promptTemplates?: unknown[] }
    | undefined
/** One compact row per template; only the picked one renders its editor. */
const listRows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="prompt-template-list-row"]')]
/** Pick template `index` (once; a second click folds a narrow row) and return its editor. */
const editor = (index: number) => {
  const row = listRows()[index]!
  if (row.getAttribute('aria-pressed') !== 'true') fireEvent.click(row)
  return document.querySelector<HTMLElement>(`[data-slot="prompt-template-row"][data-template="${row.dataset.key}"]`)!
}
const saveButton = () => document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')!
/** The save bar shows only while the list is edited, so no bar reads as "Save off". */
const saveDisabled = () => document.querySelector<HTMLButtonElement>('[data-action="settings-save"]')?.disabled ?? true
const barState = () => document.querySelector('[data-slot="settings-save-bar"]')?.getAttribute('data-state') ?? null
const addButton = () => document.querySelector<HTMLButtonElement>('[data-action="prompt-template-add"]')!
const resetButton = () => document.querySelector<HTMLButtonElement>('[data-action="prompt-templates-reset"]')!

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
})

describe('the prompt templates section', () => {
  it('an untouched ui-state renders the built-in templates, Save disabled (nothing edited yet)', async () => {
    serve()
    renderSection()

    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))
    expect(listRows().map((row) => row.dataset.key)).toEqual(
      DEFAULT_PROMPT_TEMPLATES.map((t) => t.id),
    )
    expect(saveDisabled()).toBe(true)
  })

  it('a persisted custom list wins over the built-ins at boot', async () => {
    serve({ promptTemplates: [{ id: 'custom-1', label: 'My snippet', text: 'Custom instructions.' }] })
    renderSection()

    await waitFor(() => expect(listRows()).toHaveLength(1))
    expect(listRows()[0]?.dataset.key).toBe('custom-1')
  })

  it('editing a template label enables Save; Save PUTs the whole edited list', async () => {
    serve()
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    const firstLabelInput = editor(0).querySelector<HTMLInputElement>(
      '[data-slot="prompt-template-label-input"]',
    )!
    fireEvent.change(firstLabelInput, { target: { value: 'Renamed template' } })
    expect(saveButton().disabled).toBe(false)

    fireEvent.click(saveButton())
    await waitFor(() => expect(putBody()).toBeDefined())
    expect(putBody()?.promptTemplates).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length)
    expect((putBody()!.promptTemplates![0] as { label: string }).label).toBe('Renamed template')
    await waitFor(() => expect(barState()).toBe('saved'))
  })

  it('removing a template drops its row and Save persists the shorter list', async () => {
    serve()
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    fireEvent.click(editor(0).querySelector('[data-action="prompt-template-remove"]')!)
    expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length - 1)

    fireEvent.click(saveButton())
    await waitFor(() => expect(putBody()?.promptTemplates).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length - 1))
  })

  it('New template adds a picked draft row that must have a label and text before Save', async () => {
    serve()
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    fireEvent.click(addButton())
    expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length + 1)
    const last = listRows().at(-1)!
    expect(last.getAttribute('aria-pressed')).toBe('true')
    expect(last.textContent).toContain('Untitled template')
    expect(saveDisabled()).toBe(true)
    expect(document.querySelector('[data-slot="prompt-templates-invalid"]')).not.toBeNull()

    const draft = editor(DEFAULT_PROMPT_TEMPLATES.length)
    fireEvent.change(draft.querySelector('[data-slot="prompt-template-label-input"]')!, { target: { value: 'Ship it' } })
    fireEvent.change(draft.querySelector('[data-slot="prompt-template-text-input"]')!, {
      target: { value: 'Ship the change once green.' },
    })
    expect(saveButton().disabled).toBe(false)
    expect(listRows().at(-1)!.textContent).toContain('Ship it')
    expect(listRows().at(-1)!.textContent).toContain('Ship the change once green.')

    fireEvent.click(saveButton())
    await waitFor(() => expect(putBody()?.promptTemplates).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length + 1))
  })

  it('Discard drops a new draft row and every edit', async () => {
    serve({ promptTemplates: [{ id: 'custom-1', label: 'My snippet', text: 'Custom instructions.' }] })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(1))
    fireEvent.click(addButton())
    expect(listRows()).toHaveLength(2)
    fireEvent.click(document.querySelector('[data-action="settings-discard"]')!)
    expect(listRows()).toHaveLength(1)
    expect(barState()).toBeNull()
  })

  it('deleting the picked template picks its neighbour', async () => {
    serve({
      promptTemplates: [
        { id: 'a', label: 'A', text: 'Do A.' },
        { id: 'b', label: 'B', text: 'Do B.' },
      ],
    })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(2))
    fireEvent.click(editor(0).querySelector('[data-action="prompt-template-remove"]')!)
    expect(listRows().map((row) => row.dataset.key)).toEqual(['b'])
    expect(listRows()[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(document.querySelector('[data-slot="prompt-template-row"]')?.getAttribute('data-template')).toBe('b')
  })

  it('clearing a label disables Save again and shows the "needs both" validation message', async () => {
    serve()
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    const firstLabelInput = editor(0).querySelector<HTMLInputElement>(
      '[data-slot="prompt-template-label-input"]',
    )!
    fireEvent.change(firstLabelInput, { target: { value: '' } })
    expect(saveDisabled()).toBe(true)
    expect(document.querySelector('[data-slot="prompt-templates-invalid"]')).not.toBeNull()
  })

  it('Reset to defaults restores the built-ins locally (still requires Save to persist)', async () => {
    serve({ promptTemplates: [{ id: 'custom-1', label: 'My snippet', text: 'Custom instructions.' }] })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(1))

    fireEvent.click(resetButton())
    expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length)
    expect(saveButton().disabled).toBe(false) // differs from the persisted (custom) list

    fireEvent.click(saveButton())
    await waitFor(() => expect(putBody()?.promptTemplates).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))
  })

  it('a PUT failure surfaces as a toast', async () => {
    requests = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (url === '/api/v1/config') return new Response(JSON.stringify({ defaultRunner: 'claude' }), { headers: { 'content-type': 'application/json' } })
      if (url === '/api/v1/ui-state' && method === 'GET')
          return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
        if (url === '/api/v1/ui-state' && method === 'PUT')
          return new Response(JSON.stringify({ error: 'disk full' }), {
            status: 500,
            headers: { 'content-type': 'application/json' },
          })
        return new Promise<never>(() => {})
      }),
    )
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    fireEvent.click(editor(0).querySelector('[data-action="prompt-template-remove"]')!)
    fireEvent.click(saveButton())
    expect(await screen.findByText('disk full')).toBeTruthy()
  })

  it('reports dirty state to the reload guard for edits, saves and C6 reverts', async () => {
    const stop = trackTyping()
    try {
      serve({ promptTemplates: [{ id: 'custom-1', label: 'My snippet', text: 'Custom instructions.' }] })
      renderSection()
      await waitFor(() => expect(listRows()).toHaveLength(1))
      expect(hasUnsentInput()).toBe(false)

      const labelInput = editor(0).querySelector<HTMLInputElement>('[data-slot="prompt-template-label-input"]')!
      labelInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(labelInput, { target: { value: 'Updated snippet' } })
      labelInput.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.click(saveButton())
      await waitFor(() => expect(barState()).toBe('saved'))
      expect(hasUnsentInput()).toBe(false)

      // Typing the old label back after Save is still an unsaved edit.
      fireEvent.change(labelInput, { target: { value: 'My snippet' } })
      labelInput.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.change(labelInput, { target: { value: 'Updated snippet' } })
      expect(hasUnsentInput()).toBe(false)

    } finally {
      stop()
    }
  })

  it('a saved trailing newline does not leave the form dirty or hold a reload', async () => {
    serve({ promptTemplates: [{ id: 'custom-1', label: 'My snippet', text: 'Custom instructions.' }] })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(1))

    const textInput = editor(0).querySelector<HTMLTextAreaElement>('[data-slot="prompt-template-text-input"]')!
    fireEvent.change(textInput, { target: { value: 'Custom instructions.\n' } })
    expect(hasUnsentInput()).toBe(true)

    fireEvent.click(saveButton())
    await waitFor(() => expect(saveDisabled()).toBe(true))
    expect(hasUnsentInput()).toBe(false)
  })

  it('keeps an edit made while Save is pending, and it still holds a reload', async () => {
    serve({ promptTemplates: [{ id: 'custom-1', label: 'My snippet', text: 'A' }] })
    const served = vi.mocked(fetch).getMockImplementation()!
    let answer!: () => void
    vi.mocked(fetch).mockImplementation(async (input, init) =>
      init?.method === 'PUT' ? new Promise<Response>((resolve) => { answer = () => void served(input, init).then(resolve) }) : served(input, init),
    )
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(1))
    const textInput = () => editor(0).querySelector<HTMLTextAreaElement>('[data-slot="prompt-template-text-input"]')!

    fireEvent.change(textInput(), { target: { value: 'B' } })
    fireEvent.click(saveButton())
    await waitFor(() => expect(answer).toBeTypeOf('function'))
    fireEvent.change(textInput(), { target: { value: 'C' } })
    await act(async () => answer())

    await waitFor(() => expect(putBody()?.promptTemplates).toEqual([{ id: 'custom-1', label: 'My snippet', text: 'B' }]))
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    expect(textInput().value).toBe('C')
    expect(hasUnsentInput()).toBe(true)
  })
})

// ---- assigning templates to skills (#413 follow-up) ---------------------------------------------

describe('assigning a template to a skill', () => {
  const trigger = (row: HTMLElement) =>
    row.querySelector<HTMLButtonElement>('[data-slot="prompt-template-skills-trigger"]')!
  const option = (name: string) =>
    document.querySelector<HTMLElement>(`[data-slot="prompt-template-skill-option"][data-skill="${name}"]`)

  /** Open the picker. The trigger is disabled until /api/v1/runner-skills?runner=claude answers, so wait it out first —
   *  a click on a disabled button is silently a no-op. */
  const openPicker = async (row: HTMLElement) => {
    await waitFor(() => expect(trigger(row).disabled).toBe(false))
    fireEvent.click(trigger(row))
    await waitFor(() =>
      expect(document.querySelector('[data-slot="prompt-template-skill-option"]')).not.toBeNull(),
    )
  }

  /** Toggling keeps the popover open (multi-select), so only open when it is not already showing. */
  const assign = async (row: HTMLElement, name: string) => {
    if (option(name) === null) await openPicker(row)
    fireEvent.click(option(name)!)
  }

  it('lists skills project-first, matching every other skill picker (#377)', async () => {
    serve()
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    await openPicker(editor(0))
    await waitFor(() =>
      expect(document.querySelectorAll('[data-slot="prompt-template-skill-option"]')).toHaveLength(2),
    )
    const options = [...document.querySelectorAll<HTMLElement>('[data-slot="prompt-template-skill-option"]')]
    // Served global-first; rendered project-first.
    expect(options.map((o) => o.dataset.skill)).toEqual(['om-fix', 'g-review'])
  })

  it('lists most-used skills first, across localities (#519)', async () => {
    // g-review is global but USED — it now leads the unused project skill om-fix.
    serve({ skillUsage: { 'g-review': 3 } })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    await openPicker(editor(0))
    await waitFor(() =>
      expect(document.querySelectorAll('[data-slot="prompt-template-skill-option"]')).toHaveLength(2),
    )
    const options = [...document.querySelectorAll<HTMLElement>('[data-slot="prompt-template-skill-option"]')]
    expect(options.map((o) => o.dataset.skill)).toEqual(['g-review', 'om-fix'])
  })

  it('a query filters the Most used tier too — not just the rest of the catalog (#668)', async () => {
    // g-review is promoted into Most used by usage; a query for "fix" must still hide it.
    serve({ skillUsage: { 'g-review': 3 } })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    await openPicker(editor(0))
    await waitFor(() =>
      expect(document.querySelectorAll('[data-slot="prompt-template-skill-option"]')).toHaveLength(2),
    )

    const searchInput = document.querySelector<HTMLInputElement>('[placeholder="search skills…"]')!
    fireEvent.change(searchInput, { target: { value: 'fix' } })

    await waitFor(() =>
      expect(document.querySelectorAll('[data-slot="prompt-template-skill-option"]')).toHaveLength(1),
    )
    expect(option('om-fix')).not.toBeNull()
    // The frequently-used g-review must be gone even though it sits in the Most used tier.
    expect(option('g-review')).toBeNull()
  })

  it('assigning shows a chip and Save PUTs the skills alongside the template', async () => {
    serve()
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    await assign(editor(0), 'om-fix')
    await waitFor(() =>
      expect(editor(0).querySelector('[data-slot="prompt-template-skill-chip"][data-skill="om-fix"]')).not.toBeNull(),
    )

    fireEvent.click(saveButton())
    await waitFor(() => expect(putBody()).toBeDefined())
    expect(putBody()?.promptTemplates?.[0]).toMatchObject({ id: 'add-tests', skills: ['om-fix'] })
    // Only the edited row gains an assignment.
    expect(putBody()?.promptTemplates?.[1]).not.toHaveProperty('skills')
  })

  it('the chip unassigns, and doing so leaves NO empty skills key behind', async () => {
    serve({
      promptTemplates: [{ id: 'a', label: 'A', text: 'Do A.', skills: ['om-fix'] }],
    })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(1))

    fireEvent.click(editor(0).querySelector('[data-slot="prompt-template-skill-chip"]')!)
    await waitFor(() =>
      expect(editor(0).querySelector('[data-slot="prompt-template-skill-chip"]')).toBeNull(),
    )

    fireEvent.click(saveButton())
    await waitFor(() => expect(putBody()).toBeDefined())
    expect(putBody()?.promptTemplates?.[0]).toEqual({ id: 'a', label: 'A', text: 'Do A.' })
  })

  it('assign-then-unassign is not an edit — the form goes back to clean', async () => {
    serve({ promptTemplates: [{ id: 'a', label: 'A', text: 'Do A.' }] })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(1))
    expect(saveDisabled()).toBe(true)

    await assign(editor(0), 'om-fix')
    await waitFor(() => expect(saveButton().disabled).toBe(false))

    await assign(editor(0), 'om-fix')
    // Back to `{id,label,text}` with no phantom `skills: []` making it look dirty forever.
    await waitFor(() => expect(saveDisabled()).toBe(true))
  })

  it('a template can be assigned to several skills at once', async () => {
    serve({ promptTemplates: [{ id: 'a', label: 'A', text: 'Do A.' }] })
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(1))

    await assign(editor(0), 'om-fix')
    await assign(editor(0), 'g-review')

    fireEvent.click(saveButton())
    await waitFor(() => expect(putBody()).toBeDefined())
    expect(putBody()?.promptTemplates?.[0]).toMatchObject({ skills: ['om-fix', 'g-review'] })
  })

  it('keeps typed skill ids available when the runner lists no skills', async () => {
    serve({}, [])
    renderSection()
    await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))

    expect(trigger(editor(0)).disabled).toBe(false)
    fireEvent.click(trigger(editor(0)))
    fireEvent.change(screen.getByPlaceholderText('search skills…'), { target: { value: 'unknown-id' } })
    fireEvent.click(await screen.findByText('Use skill id “unknown-id” (unchecked)'))
    expect(editor(0).textContent).toContain('unknown-id')
  })
})

it('keeps same-name pathless template skills distinct for keyboard selection', async () => {
  serve({}, [{ id: 'first:check', name: 'Check' }, { id: 'second:check', name: 'Check' }])
  renderSection()
  await waitFor(() => expect(listRows()).toHaveLength(DEFAULT_PROMPT_TEMPLATES.length))
  const trigger = editor(0).querySelector<HTMLButtonElement>('[data-slot="prompt-template-skills-trigger"]')!
  // A short, whole label: no truncated "Apply with…".
  expect(trigger.textContent).toBe('Add skill')
  await waitFor(() => expect(trigger.disabled).toBe(false))
  fireEvent.click(trigger)
  const input = await screen.findByPlaceholderText('search skills…')
  const options = document.querySelectorAll('[data-slot="prompt-template-skill-option"]')
  expect(options).toHaveLength(2)
  expect(options[0]?.getAttribute('data-value')).not.toBe(options[1]?.getAttribute('data-value'))
  fireEvent.keyDown(input, { key: 'End' })
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(options[1]?.getAttribute('data-selected')).toBe('true')
  expect(options[0]?.getAttribute('data-selected')).toBe('false')
})
