// @vitest-environment node

import { STEP_KIND } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import type { WorkflowStepDef } from '@open-mercato/cezar-api-client'

import {
  WB_MAX_STEPS,
  draftFromPlan,
  hasBlankTextStep,
  insertStep,
  moveStep,
  removeStep,
  retryLinks,
  saveBody,
  setStepText,
  skillStack,
  skillStep,
  stepCountLabel,
  textStep,
  textStepKind,
  workflowSlug,
  workflowYaml,
} from './workflow-builder'

/** A pure "apply this skill to the task" agent step — what a palette drop produces. */
const stackStep = (skill: string, id = skill): WorkflowStepDef => ({
  id,
  name: skill,
  skill,
  prompt: '{{task}}',
})

const CHECK: WorkflowStepDef = {
  id: 'tests',
  name: 'Run tests',
  command: 'npm test',
  onFail: { retry: 'fix', max: 2 },
}

// ---- the compact-form mirror -------------------------------------------------------------------

describe('skillStack', () => {
  it('answers the skill list for a pure stack', () => {
    expect(skillStack([stackStep('a'), stackStep('b')])).toEqual(['a', 'b'])
  })

  it('answers null for an empty canvas', () => {
    expect(skillStack([])).toBeNull()
  })

  it.each<[reason: string, step: WorkflowStepDef]>([
    ['a check step', CHECK],
    ['a custom prompt', { ...stackStep('a'), prompt: 'do it differently' }],
    ['a renamed step', { ...stackStep('a'), name: 'Something else' }],
    ['a per-step model', { ...stackStep('a'), model: 'opus' }],
    ['a per-step effort', { ...stackStep('a'), effort: 'high' }],
    ['a per-step runner', { ...stackStep('a'), runner: 'codex' }],
    ['a per-step agentProfile', { ...stackStep('a'), agentProfile: 'work' }],
    ['an onFail loop', { ...stackStep('a'), onFail: { retry: 'a', max: 2 } }],
    ['a plain prompt step (no skill)', { id: 'p', prompt: '{{task}}' }],
  ])('anything richer — %s — forces the full steps form', (_reason, step) => {
    expect(skillStack([stackStep('x'), step])).toBeNull()
  })
})

// ---- palette → canvas ---------------------------------------------------------------------------

describe('skillStep / insertStep (palette → canvas add)', () => {
  it('a palette drop becomes the canonical agent step', () => {
    expect(skillStep('om-fix', [])).toEqual({
      id: 'om-fix',
      name: 'om-fix',
      skill: 'om-fix',
      prompt: '{{task}}',
    })
  })

  it('adding the same skill twice keeps ids unique (om-fix, om-fix-2, om-fix-3)', () => {
    let steps: WorkflowStepDef[] = []
    for (let i = 0; i < 3; i++) steps = insertStep(steps, skillStep('om-fix', steps), steps.length)
    expect(steps.map((s) => s.id)).toEqual(['om-fix', 'om-fix-2', 'om-fix-3'])
    // Still a pure stack — the shorthand repeats the skill.
    expect(skillStack(steps)).toEqual(['om-fix', 'om-fix', 'om-fix'])
  })

  it('inserts at the drop index and clamps out-of-range indexes', () => {
    const steps = [stackStep('a'), stackStep('b')]
    expect(insertStep(steps, stackStep('c'), 1).map((s) => s.id)).toEqual(['a', 'c', 'b'])
    expect(insertStep(steps, stackStep('c'), 99).map((s) => s.id)).toEqual(['a', 'b', 'c'])
    expect(insertStep(steps, stackStep('c'), -5).map((s) => s.id)).toEqual(['c', 'a', 'b'])
    // Immutable: the input list is untouched.
    expect(steps.map((s) => s.id)).toEqual(['a', 'b'])
  })
})

// ---- prompt and command steps (hearsay-tools/squawk#4451) ------------------------------------

describe('textStep / textStepKind / setStepText / hasBlankTextStep', () => {
  it('builds trimmed prompt and command steps with unique ids', () => {
    let steps: WorkflowStepDef[] = []
    steps = insertStep(steps, textStep('prompt', '  Review {{task}}\n', steps), steps.length)
    steps = insertStep(steps, textStep('prompt', 'Again', steps), steps.length)
    steps = insertStep(steps, textStep('command', ' npm test ', steps), steps.length)
    expect(steps).toEqual([
      { id: 'prompt', prompt: 'Review {{task}}' },
      { id: 'prompt-2', prompt: 'Again' },
      { id: 'command', command: 'npm test' },
    ])
    expect(skillStack(steps)).toBeNull()
  })

  it('tells prompt and command steps from skill and plugin steps, blank text included', () => {
    expect(textStepKind({ id: 'p', prompt: '' })).toBe('prompt')
    expect(textStepKind({ id: 'c', command: '' })).toBe('command')
    expect(textStepKind(CHECK)).toBe('command')
    expect(textStepKind(stackStep('om-fix'))).toBeUndefined()
    expect(textStepKind({ id: 'd', kind: STEP_KIND.plugin, pluginKind: 'deploy' })).toBeUndefined()
  })

  it('edits only the text field of the step at the index, immutably', () => {
    const steps: WorkflowStepDef[] = [{ id: 'p', prompt: 'old' }, CHECK, stackStep('om-fix')]
    expect(setStepText(steps, 0, 'new')[0]).toEqual({ id: 'p', prompt: 'new' })
    expect(setStepText(steps, 1, 'npm run lint')[1]).toEqual({ ...CHECK, command: 'npm run lint' })
    expect(setStepText(steps, 2, 'ignored')).toEqual(steps)
    expect(setStepText(steps, 9, 'ignored')).toEqual(steps)
    expect(steps[0]).toEqual({ id: 'p', prompt: 'old' })
  })

  it('finds a prompt or command step whose text is blank', () => {
    expect(hasBlankTextStep([stackStep('a'), CHECK])).toBe(false)
    expect(hasBlankTextStep([{ id: 'p', prompt: ' \n' }])).toBe(true)
    expect(hasBlankTextStep([{ ...CHECK, command: '' }])).toBe(true)
  })

  it('round-trips edited multi-line text, a leading space on the first line included', () => {
    const steps: WorkflowStepDef[] = [
      { id: 'p', prompt: '  indented first\nsecond: line' },
      { id: 'c', command: 'echo "a"\nnpm test' },
    ]
    const parsed = parse(workflowYaml('edited', '', steps)) as { steps: WorkflowStepDef[] }
    expect(parsed.steps[0]?.prompt).toBe('  indented first\nsecond: line')
    expect(parsed.steps[1]?.command).toBe('echo "a"\nnpm test\n')
  })
})

// ---- reorder / remove ---------------------------------------------------------------------------

describe('moveStep (drag reorder)', () => {
  const steps = [stackStep('a'), stackStep('b'), stackStep('c')]

  it('moves down and up', () => {
    expect(moveStep(steps, 0, 2).map((s) => s.id)).toEqual(['b', 'c', 'a'])
    expect(moveStep(steps, 2, 0).map((s) => s.id)).toEqual(['c', 'a', 'b'])
  })

  it('a cancelled or out-of-range drag is a no-op, never a crash', () => {
    expect(moveStep(steps, 1, 1).map((s) => s.id)).toEqual(['a', 'b', 'c'])
    expect(moveStep(steps, -1, 2).map((s) => s.id)).toEqual(['a', 'b', 'c'])
    expect(moveStep(steps, 0, 3).map((s) => s.id)).toEqual(['a', 'b', 'c'])
  })

  it('removeStep drops exactly the given index', () => {
    expect(removeStep(steps, 1).map((s) => s.id)).toEqual(['a', 'c'])
  })
})

// ---- the 8-step limit ---------------------------------------------------------------------------

describe('WB_MAX_STEPS', () => {
  it('mirrors the server save/run limit', () => {
    expect(WB_MAX_STEPS).toBe(8)
  })
})

// ---- YAML preview / export ----------------------------------------------------------------------

describe('workflowYaml', () => {
  it('keeps the stage of a skill step on save and YAML export', () => {
    const step = { ...stackStep('review'), stage: 'verify' as const }
    expect(saveBody('review', '', [step])).toEqual({ name: 'review', steps: [step] })
    expect(parse(workflowYaml('review', '', [step]))).toMatchObject({ steps: [{ skill: 'review', stage: 'verify' }] })
  })

  it('round-trips plugin fields, nested config, and retries in exported YAML', () => {
    const plugin: WorkflowStepDef = { id: 'deploy', kind: STEP_KIND.plugin, pluginKind: 'deploy',
      config: { target: 'dev', nested: { flags: [true, 3, 'a: b'] } }, onFail: { retry: 'prepare', max: 2 } }
    const prepare: WorkflowStepDef = { id: 'prepare', command: 'true' }
    expect(parse(workflowYaml('example', '', [prepare, plugin]))).toEqual({ name: 'example', steps: [prepare, plugin] })
  })

  it('a pure stack round-trips through YAML in the portable compact form', () => {
    const steps = [stackStep('test-conventions'), stackStep('commit-style')]
    const text = workflowYaml('My Flow', 'Checks then commit style.', steps)
    expect(parse(text)).toEqual({
      name: 'My Flow',
      description: 'Checks then commit style.',
      skills: ['test-conventions', 'commit-style'],
    })
  })

  it('a richer flow round-trips in the full steps form, checks and loops intact', () => {
    const steps: WorkflowStepDef[] = [
      { id: 'fix', name: 'Fix it', skill: 'om-fix', prompt: '{{task}}\nBe careful.', model: 'opus' },
      CHECK,
    ]
    const text = workflowYaml('fix-and-test', '', steps)
    expect(parse(text)).toEqual({
      name: 'fix-and-test',
      steps: [
        {
          id: 'fix',
          name: 'Fix it',
          skill: 'om-fix',
          // A YAML block scalar keeps its final newline — same as the legacy serializer.
          prompt: '{{task}}\nBe careful.\n',
          model: 'opus',
        },
        { id: 'tests', name: 'Run tests', command: 'npm test', onFail: { retry: 'fix', max: 2 } },
      ],
    })
  })

  it.each([0, 7_200_000])('authored timeoutMs %i survives export and save (#470)', timeoutMs => {
    const step = { ...stackStep('implement'), timeoutMs }
    expect(parse(workflowYaml('timed-work', '', [step]))).toEqual({
      name: 'timed-work', steps: [{ id: 'implement', skill: 'implement', prompt: '{{task}}', timeoutMs }],
    })
    expect(saveBody('timed-work', '', [step])).toEqual({ name: 'timed-work', steps: [step] })
  })

  it('a per-step effort round-trips in the full steps form', () => {
    const step = { ...stackStep('fix'), effort: 'high' }
    const text = workflowYaml('focused-fix', '', [step])

    expect(parse(text)).toEqual({
      name: 'focused-fix',
      steps: [{ id: 'fix', skill: 'fix', prompt: '{{task}}', effort: 'high' }],
    })
    expect(saveBody('focused-fix', '', [step])).toEqual({ name: 'focused-fix', steps: [step] })
  })

  it('a per-step agentProfile round-trips in the full steps form (#452)', () => {
    const step = { ...stackStep('review'), runner: 'codex' as const, agentProfile: 'work' }
    const text = workflowYaml('work-review', '', [step])

    expect(parse(text)).toEqual({
      name: 'work-review',
      steps: [{ id: 'review', skill: 'review', prompt: '{{task}}', runner: 'codex', agentProfile: 'work' }],
    })
    expect(saveBody('work-review', '', [step])).toEqual({ name: 'work-review', steps: [step] })
  })

  it('quotes scalars YAML would mistype and keeps plain ones bare', () => {
    const text = workflowYaml('true', '', [stackStep('2fast', 'no')])
    // `true`, `no` and `2fast` would parse as boolean/number-ish — they must come back strings.
    expect(parse(text)).toEqual({ name: 'true', skills: ['2fast'] })
    const plain = workflowYaml('my-flow', '', [stackStep('om-fix')])
    expect(plain).toContain('name: my-flow')
    expect(plain).not.toContain('"my-flow"')
  })

  it('an empty canvas previews as an empty (still valid) skills list, defaulting the name', () => {
    expect(parse(workflowYaml('  ', '', []))).toEqual({ name: 'my-workflow', skills: [] })
  })

  it.each([[100, 'wakeLimit: 100'], ['none', 'wakeLimit: none']] as const)('writes the wake-up limit %s to the YAML preview and the save body', (wakeLimit, line) => {
    const steps = [stackStep('om-fix')]
    expect(workflowYaml('flow', '', steps, { wakeLimit }).split('\n')).toContain(line)
    expect(parse(workflowYaml('flow', '', steps, { wakeLimit }))).toMatchObject({ wakeLimit })
    expect(saveBody('flow', '', steps, { wakeLimit })).toMatchObject({ wakeLimit })
    expect(saveBody('flow', '', steps, {})).not.toHaveProperty('wakeLimit')
  })

  it('round-trips workflow delegation config in YAML preview and saveBody alongside compact skills', () => {
    const delegation = {
      allowWorkers: true,
      allowMessaging: false,
      spawnGrant: {
        kinds: ['owned-isolated', 'shared'] as Array<'owned-isolated' | 'shared'>,
        live: 32,
        children: {
          kinds: ['owned-isolated', 'shared'] as Array<'owned-isolated' | 'shared'>,
          live: 16,
          children: { kinds: ['shared'] as Array<'owned-isolated' | 'shared'>, live: 1 },
        },
      },
    }
    const steps = [stackStep('campaign')]
    expect(parse(workflowYaml('epic-campaign', 'Three-hop campaign', steps, delegation))).toEqual({
      name: 'epic-campaign',
      description: 'Three-hop campaign',
      ...delegation,
      skills: ['campaign'],
    })
    expect(saveBody('epic-campaign', 'Three-hop campaign', steps, delegation)).toEqual({
      name: 'epic-campaign',
      description: 'Three-hop campaign',
      ...delegation,
      skills: ['campaign'],
    })
  })
})

// ---- save body / labels / slug ------------------------------------------------------------------

describe('saveBody', () => {
  it('sends the compact skills form for a pure stack', () => {
    expect(saveBody(' my-flow ', ' desc ', [stackStep('a'), stackStep('a', 'a-2')])).toEqual({
      name: 'my-flow',
      description: 'desc',
      skills: ['a', 'a'],
    })
  })

  it('sends full steps (and omits an empty description) for a richer flow', () => {
    const steps = [stackStep('a'), CHECK]
    expect(saveBody('flow', '', steps)).toEqual({ name: 'flow', steps })
  })
})

describe('stepCountLabel / workflowSlug', () => {
  it('counts skills for a pure stack, steps otherwise, singular at one', () => {
    expect(stepCountLabel([])).toBe('0 steps')
    expect(stepCountLabel([stackStep('a')])).toBe('1 skill')
    expect(stepCountLabel([stackStep('a'), stackStep('b')])).toBe('2 skills')
    expect(stepCountLabel([CHECK])).toBe('1 step')
  })

  it('slugs the export file name the way the server slugs the saved path', () => {
    expect(workflowSlug('My Great Flow!')).toBe('my-great-flow')
    expect(workflowSlug('  ---  ')).toBe('chain')
  })
})

describe('draftFromPlan (auto chain creator, #414)', () => {
  it('adopts the planner’s proposed name and steps', () => {
    const plan = {
      name: 'fix-and-review',
      steps: [
        { id: 'implement', name: 'Implement', prompt: '{{task}}' },
        { id: 'verify', name: 'Verify', command: 'npm test' },
      ] satisfies WorkflowStepDef[],
      rationale: 'do it',
      fallback: false,
    }
    expect(draftFromPlan(plan, 'my-workflow')).toEqual({
      name: 'fix-and-review',
      steps: plan.steps,
    })
  })

  it('keeps the current name when the plan proposed none (never blanks it)', () => {
    const plan = { steps: [{ id: 'task', name: 'Do it', prompt: '{{task}}' }] }
    expect(draftFromPlan(plan, 'my-workflow').name).toBe('my-workflow')
    expect(draftFromPlan({ ...plan, name: '   ' }, 'my-workflow').name).toBe('my-workflow')
  })

  it('caps the chain at the server’s step limit', () => {
    const steps = Array.from({ length: WB_MAX_STEPS + 3 }, (_, i) => ({
      id: `s${i}`,
      name: `Step ${i}`,
      prompt: '{{task}}',
    }))
    expect(draftFromPlan({ steps }, 'x').steps).toHaveLength(WB_MAX_STEPS)
  })

  it('re-dedupes ids so a repaired plan can’t seed a duplicate-id canvas', () => {
    const steps = [
      { id: 'review', name: 'Review', prompt: '{{task}}' },
      { id: 'review', name: 'Review again', prompt: '{{task}}' },
    ]
    expect(draftFromPlan({ steps }, 'x').steps.map((s) => s.id)).toEqual(['review', 'review-2'])
  })
})

describe('retryLinks', () => {
  const agent = (id: string): WorkflowStepDef => ({ id, prompt: '{{task}}' })
  const check = (id: string, retry: string, max = 2): WorkflowStepDef => ({ id, command: 'npm test', onFail: { retry, max } })

  it('gives steps without onFail no link and no sources', () => {
    expect(retryLinks([agent('a'), agent('b')])).toEqual([{ sources: [] }, { sources: [] }])
  })

  it('links a check step to an earlier target and marks the target with its source', () => {
    expect(retryLinks([agent('fix'), agent('lint'), check('tests', 'fix', 3)])).toEqual([
      { sources: [2] },
      { sources: [] },
      { link: { kind: 'ok', target: 'fix', targetIndex: 0, max: 3 }, sources: [] },
    ])
  })

  it('lists every source that retries from the same target', () => {
    const links = retryLinks([agent('fix'), check('unit', 'fix'), check('e2e', 'fix')])
    expect(links[0]).toEqual({ sources: [1, 2] })
  })

  it('reports a target that no step has', () => {
    expect(retryLinks([agent('a'), check('tests', 'gone')])[1]).toEqual({
      link: { kind: 'missing', target: 'gone', max: 2 },
      sources: [],
    })
  })

  it('reports a target at or after its source, and marks no target', () => {
    const links = retryLinks([check('tests', 'fix'), agent('fix'), check('self', 'self')])
    expect(links[0]).toEqual({ link: { kind: 'not-earlier', target: 'fix', max: 2 }, sources: [] })
    expect(links[1]).toEqual({ sources: [] })
    expect(links[2]).toEqual({ link: { kind: 'not-earlier', target: 'self', max: 2 }, sources: [] })
  })

  it('applies the contract default of two retries when max is absent', () => {
    const step = { id: 'tests', command: 'npm test', onFail: { retry: 'fix' } } as unknown as WorkflowStepDef
    expect(retryLinks([agent('fix'), step])[1]?.link).toEqual({ kind: 'ok', target: 'fix', targetIndex: 0, max: 2 })
  })
})
