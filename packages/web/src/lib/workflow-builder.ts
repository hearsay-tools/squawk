import type { PlanResponse, SaveWorkflowInput, WorkflowDef, WorkflowStepDef } from '@open-mercato/cezar-api-client'

/** Optional root-task worker delegation fields preserved on a workflow draft. */
export type WorkflowDelegationConfig = {
  allowWorkers?: boolean | undefined
  allowMessaging?: boolean | undefined
  wakeLimit?: WorkflowDef['wakeLimit'] | undefined
  spawnGrant?: WorkflowDef['spawnGrant'] | undefined
}

/**
 * The workflow builder's pure rules (R6 Step 1.6, spec §"Skills, Workflows, Inbox"), ported
 * from the legacy `web/app.js` builder (spec 012) so the React canvas and the unit suite share
 * one source of truth. Everything here is data-in/data-out — the dnd-kit wiring stays in the
 * route, the invariants stay testable without a DOM.
 *
 * The server owns the real validation (`src/workflows/types.ts`): a step is agent XOR check,
 * a file is `steps` XOR the portable `skills` shorthand, and at most 8 steps save/run. The
 * mirrors here exist so the GUI can speak before the round-trip, never instead of it.
 */

/** The server's save/run step limit (`saveWorkflowSchema` `.max(8)`). */
export const WB_MAX_STEPS = 8

/**
 * Client mirror of the server's `skillStackOf()`: when every step is a plain "apply this
 * skill to the task" agent step, the workflow serializes in the portable compact `skills:`
 * form. Anything richer (checks, custom prompts, per-step models/accounts/tools, loops) answers null
 * and serializes as full `steps:`.
 */
export function skillStack(steps: readonly WorkflowStepDef[]): string[] | null {
  const skills: string[] = []
  for (const s of steps) {
    if (s.kind === 'plugin' || s.command || !s.skill) return null
    if (s.prompt !== undefined && s.prompt !== '{{task}}') return null
    if (s.name !== undefined && s.name !== s.skill) return null
    if (s.stage !== undefined || s.timeoutMs !== undefined || s.model || s.effort !== undefined || s.runner || s.agentProfile || s.allowedTools || s.bashAllowlist || s.onFail) return null
    skills.push(s.skill)
  }
  return skills.length ? skills : null
}

/** One palette drop → one agent step. Ids stay unique by suffixing (`skill`, `skill-2`, …) —
 *  the same rule as the server's `skillsToSteps`. */
export function skillStep(skill: string, steps: readonly WorkflowStepDef[]): WorkflowStepDef {
  return { id: uniqueStepId(skill, steps), name: skill, skill, prompt: '{{task}}' }
}

/** `base`, else the first free `base-2`, `base-3`, … among the steps' ids. */
function uniqueStepId(base: string, steps: readonly WorkflowStepDef[]): string {
  const used = new Set(steps.map((s) => s.id))
  let id = base
  for (let n = 2; used.has(id); n++) id = `${base}-${n}`
  return id
}

/** The step kinds whose body is one text the builder edits: an agent prompt or a shell command. */
export type TextStepKind = 'prompt' | 'command'

/** A new Prompt or Command step from the Add step dialog: trimmed text, id `prompt`/`command`
 *  suffixed like skill steps (hearsay-tools/squawk#4451). */
export function textStep(kind: TextStepKind, text: string, steps: readonly WorkflowStepDef[]): WorkflowStepDef {
  return { id: uniqueStepId(kind, steps), [kind]: text.trim() }
}

/** `command` for a check step, `prompt` for an agent step with no skill, else undefined. Blank
 *  text still counts, so a step being edited keeps its kind. */
export function textStepKind(step: WorkflowStepDef): TextStepKind | undefined {
  if (step.kind === 'plugin' || step.skill) return undefined
  if (step.command !== undefined) return 'command'
  return step.prompt === undefined ? undefined : 'prompt'
}

/** The step at `index` with its prompt or command replaced; any other step leaves the list as it is. */
export function setStepText(steps: readonly WorkflowStepDef[], index: number, text: string): WorkflowStepDef[] {
  const step = steps[index]
  const kind = step && textStepKind(step)
  if (!step || !kind) return [...steps]
  return steps.map((s, i) => (i === index ? { ...s, [kind]: text } : s))
}

/** A Prompt or Command step with blank text: the server rejects it, so Save waits. */
export function hasBlankTextStep(steps: readonly WorkflowStepDef[]): boolean {
  return steps.some((step) => {
    const kind = textStepKind(step)
    return kind !== undefined && !step[kind]?.trim()
  })
}

/** Insert `step` at `at`, immutably. `at` clamps into range so a stale drop index cannot
 *  corrupt the list. */
export function insertStep(
  steps: readonly WorkflowStepDef[],
  step: WorkflowStepDef,
  at: number,
): WorkflowStepDef[] {
  const next = [...steps]
  next.splice(Math.max(0, Math.min(at, next.length)), 0, step)
  return next
}

/** Reorder immutably (dnd-kit's arrayMove semantics). Out-of-range indexes answer the list
 *  unchanged — a cancelled drag must be a no-op, never a crash. */
export function moveStep(
  steps: readonly WorkflowStepDef[],
  from: number,
  to: number,
): WorkflowStepDef[] {
  if (from === to) return [...steps]
  if (from < 0 || from >= steps.length || to < 0 || to >= steps.length) return [...steps]
  const next = [...steps]
  const [moved] = next.splice(from, 1)
  if (moved === undefined) return [...steps]
  next.splice(to, 0, moved)
  return next
}

export function removeStep(steps: readonly WorkflowStepDef[], index: number): WorkflowStepDef[] {
  return steps.filter((_, i) => i !== index)
}

/** A check step's `onFail` loop as the canvas shows it: a valid link to an earlier step, or a
 *  broken one the server would reject on Save (`stepsIssue` in `src/workflows/types.ts`). */
export type RetryLink =
  | { kind: 'ok'; target: string; targetIndex: number; max: number }
  | { kind: 'missing' | 'not-earlier'; target: string; max: number }

/** Per step: its own outgoing retry link, and the indexes of the steps that retry from it. */
export type StepRetry = { link?: RetryLink; sources: number[] }

/** Every step's retry cue, derived from the current order, so a reorder or a removal updates
 *  the cues on the next render. Only a valid link marks its target. */
export function retryLinks(steps: readonly WorkflowStepDef[]): StepRetry[] {
  const ids = steps.map((s) => s.id)
  const result: StepRetry[] = steps.map(() => ({ sources: [] }))
  steps.forEach((step, index) => {
    if (!step.onFail) return
    const target = step.onFail.retry
    const max = step.onFail.max ?? 2
    const targetIndex = ids.indexOf(target)
    const sources = result[index]?.sources ?? []
    if (targetIndex === -1 || targetIndex >= index) {
      result[index] = { link: { kind: targetIndex === -1 ? 'missing' : 'not-earlier', target, max }, sources }
      return
    }
    result[index] = { link: { kind: 'ok', target, targetIndex, max }, sources }
    result[targetIndex]?.sources.push(index)
  })
  return result
}

/** Quote only when the plain form would be ambiguous YAML — special characters, or a scalar
 *  YAML would read as a boolean/number/null instead of a string. JSON strings are valid YAML
 *  double-quoted scalars, so JSON.stringify is the escape hatch. (Legacy `yamlScalar`.) */
function yamlScalar(v: unknown): string {
  const s = String(v)
  const plain = /^[A-Za-z0-9._][A-Za-z0-9 ._/-]*$/.test(s) && !s.endsWith(' ')
  const looksTyped = /^(true|false|yes|no|on|off|null|~)$/i.test(s) || /^[-+.]?\d/.test(s)
  return plain && !looksTyped ? s : JSON.stringify(s)
}

function yamlBlock(key: string, text: string, indent: number): string[] {
  const pad = ' '.repeat(indent)
  // A block scalar reads its indent from the first line, so a leading blank or indented line
  // takes the quoted form instead.
  if (!text.includes('\n') || /^\s/.test(text)) return [`${pad}${key}: ${yamlScalar(text)}`]
  return [`${pad}${key}: |`, ...text.split('\n').map((l) => `${pad}  ${l}`)]
}

/** One step's `name`/`skill` lines — `name` only when it differs from the id. */
function yamlStepNameAndSkill(step: WorkflowStepDef): string[] {
  const lines: string[] = []
  if (step.name && step.name !== step.id) lines.push(`    name: ${yamlScalar(step.name)}`)
  if (step.skill) lines.push(`    skill: ${yamlScalar(step.skill)}`)
  return lines
}

/** The per-step run-configuration scalars, in the order the legacy serializer wrote them. */
function yamlStepRunFields(step: WorkflowStepDef): string[] {
  const lines: string[] = []
  if (step.stage) lines.push(`    stage: ${yamlScalar(step.stage)}`)
  if (step.model) lines.push(`    model: ${yamlScalar(step.model)}`)
  if (step.timeoutMs !== undefined) lines.push(`    timeoutMs: ${step.timeoutMs}`)
  if (step.effort !== undefined) lines.push(`    effort: ${yamlScalar(step.effort)}`)
  if (step.runner) lines.push(`    runner: ${yamlScalar(step.runner)}`)
  if (step.agentProfile) lines.push(`    agentProfile: ${yamlScalar(step.agentProfile)}`)
  return lines
}

/** The per-step string-array fields. */
function yamlStepAllowlists(step: WorkflowStepDef): string[] {
  const lines: string[] = []
  if (step.allowedTools) lines.push(`    allowedTools: [${step.allowedTools.map(yamlScalar).join(', ')}]`)
  if (step.bashAllowlist) lines.push(`    bashAllowlist: [${step.bashAllowlist.map(yamlScalar).join(', ')}]`)
  return lines
}

/** The retry policy lines, omitted for a step without one. */
function yamlStepOnFail(step: WorkflowStepDef): string[] {
  if (!step.onFail) return []
  return ['    onFail:', `      retry: ${yamlScalar(step.onFail.retry)}`, `      max: ${step.onFail.max ?? 2}`]
}

/** The `steps:` entry for one step — the field order the legacy `wbYamlText()` wrote. */
function yamlStepLines(step: WorkflowStepDef): string[] {
  return [
    `  - id: ${yamlScalar(step.id)}`,
    ...yamlStepNameAndSkill(step),
    ...(step.prompt ? yamlBlock('prompt', step.prompt, 4) : []),
    ...(step.kind === 'plugin' ? [
      '    kind: plugin',
      `    pluginKind: ${yamlScalar(step.pluginKind!)}`,
      ...(step.config === undefined ? [] : [`    config: ${JSON.stringify(step.config)}`]),
    ] : []),
    ...yamlStepRunFields(step),
    ...yamlStepAllowlists(step),
    ...(step.command ? yamlBlock('command', step.command, 4) : []),
    ...yamlStepOnFail(step),
  ]
}

function yamlSpawnGrant(grant: NonNullable<WorkflowDef['spawnGrant']>, indent: number): string[] {
  const pad = ' '.repeat(indent)
  return [
    `${pad}kinds: [${grant.kinds.map(yamlScalar).join(', ')}]`,
    `${pad}live: ${grant.live}`,
    ...(grant.children ? [`${pad}children:`, ...yamlSpawnGrant(grant.children, indent + 2)] : []),
  ]
}

function yamlDelegationLines(delegation?: WorkflowDelegationConfig): string[] {
  if (!delegation) return []
  const lines: string[] = []
  if (delegation.allowWorkers !== undefined) lines.push(`allowWorkers: ${delegation.allowWorkers}`)
  if (delegation.allowMessaging !== undefined) lines.push(`allowMessaging: ${delegation.allowMessaging}`)
  if (delegation.wakeLimit !== undefined) lines.push(`wakeLimit: ${delegation.wakeLimit}`)
  if (delegation.spawnGrant !== undefined) {
    lines.push('spawnGrant:', ...yamlSpawnGrant(delegation.spawnGrant, 2))
  }
  return lines
}

/**
 * The `workflow.yaml` text the preview shows, Export downloads and Copy copies — byte-for-byte
 * the legacy `wbYamlText()` serialization. Pure skill stacks emit the portable compact form
 * (`name` + `skills:`); anything richer emits full `steps:`; an empty canvas emits `skills: []`
 * so the preview is always valid-looking YAML.
 */
export function workflowYaml(
  name: string,
  description: string,
  steps: readonly WorkflowStepDef[],
  delegation?: WorkflowDelegationConfig,
): string {
  const lines = [`name: ${yamlScalar(name.trim() || 'my-workflow')}`]
  if (description.trim()) lines.push(...yamlBlock('description', description.trim(), 0))
  lines.push(...yamlDelegationLines(delegation))
  const stack = skillStack(steps)
  if (stack) {
    lines.push('skills:')
    for (const s of stack) lines.push(`  - ${yamlScalar(s)}`)
  } else if (steps.length) {
    lines.push('steps:')
    for (const s of steps) lines.push(...yamlStepLines(s))
  } else {
    lines.push('skills: []')
  }
  return `${lines.join('\n')}\n`
}

/** The Export download's file name — the same slug rule the server uses for the saved path. */
export function workflowSlug(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'chain'
  )
}

/** "3 skills" for a pure stack, "3 steps" once anything richer is aboard — legacy wording. */
export function stepCountLabel(steps: readonly WorkflowStepDef[]): string {
  const noun = skillStack(steps) ? 'skill' : 'step'
  return `${steps.length} ${noun}${steps.length === 1 ? '' : 's'}`
}

/**
 * The canvas draft an approved auto-chain plan (`POST /api/plan`, #414) lands on: the planner's
 * proposed `name` when it named one (else the current name is kept, never blanked), and its steps
 * capped at the server's `WB_MAX_STEPS` limit with ids re-deduped so a repaired plan can never
 * seed a duplicate-id canvas the server would reject. Pure so the "build me a chain" flow is
 * table-testable without a runner.
 */
export function draftFromPlan(
  plan: Pick<PlanResponse, 'name' | 'steps'>,
  currentName: string,
): { name: string; steps: WorkflowStepDef[] } {
  const used = new Set<string>()
  const steps: WorkflowStepDef[] = []
  for (const step of plan.steps.slice(0, WB_MAX_STEPS)) {
    const base = step.id || 'step'
    let id = base
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`
    used.add(id)
    steps.push({ ...step, id })
  }
  return { name: plan.name?.trim() || currentName, steps }
}

/** The `POST /api/workflows` body: compact `skills` for pure stacks, full `steps` otherwise —
 *  exactly what the legacy Save sent, so the saved file lands in the portable form. */
export function saveBody(
  name: string,
  description: string,
  steps: readonly WorkflowStepDef[],
  delegation?: WorkflowDelegationConfig,
): SaveWorkflowInput {
  const stack = skillStack(steps)
  return {
    name: name.trim(),
    ...(description.trim() ? { description: description.trim() } : {}),
    ...(delegation?.allowWorkers !== undefined ? { allowWorkers: delegation.allowWorkers } : {}),
    ...(delegation?.allowMessaging !== undefined ? { allowMessaging: delegation.allowMessaging } : {}),
    ...(delegation?.wakeLimit !== undefined ? { wakeLimit: delegation.wakeLimit } : {}),
    ...(delegation?.spawnGrant !== undefined ? { spawnGrant: delegation.spawnGrant } : {}),
    ...(stack ? { skills: stack } : { steps: [...steps] }),
  }
}
