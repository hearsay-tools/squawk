import type { Runner } from '@hearsay-tools/squawk/plugin/contract/runner'
import { AUTOMATION_EVENTS, writableAutomationTask } from '@hearsay-tools/squawk/plugin/contract/automation-constants'
import {
  normalizeSchedule,
  type AutomationSchedule,
  type NormalizedSchedule,
} from '@hearsay-tools/squawk/plugin/contract/automation-schedule-math'
import type {
  AutomationTask,
  AutomationEvent,
  AutomationFilters,
  AutomationKind,
  CreateAutomationInput,
  UpdateAutomationInput,
} from '@hearsay-tools/squawk/plugin/contract/automations'

/** A task as a request carries it (`z.input`): the editor writes it, so it takes the writable side. */
type TaskInput = CreateAutomationInput['task']

/** The workflow a fresh automation runs — the built-in zero-config chain. */
const DEFAULT_WORKFLOW = 'quick-task'

/** Everything the editor holds while the user types. Both kinds live in one draft, so switching
 *  the kind back and forth loses nothing; the body builders send only the active kind's keys. */
export interface AutomationDraft {
  name: string
  description: string
  kind: AutomationKind
  schedule: NormalizedSchedule
  events: AutomationEvent[]
  intervalSeconds: number
  filters: AutomationFilters
  prompt: string
  workflow?: string | undefined
  runner?: Runner | undefined
  model?: string | undefined
  autonomous: boolean
  archiveWhenDone: boolean
  autoMergePr: boolean
  /** Task access (hearsay-tools/cezarion#2784): an absent key is on. */
  allowWorkers: boolean
  allowMessaging: boolean
  /** The state the user wants after saving. */
  enabled: boolean
  /** Task keys the editor has no control for (effort, a system prompt …), carried
   *  through an edit untouched. */
  taskExtra: Omit<TaskInput, 'prompt' | 'workflow' | 'runner' | 'model' | 'autonomous' | 'archiveWhenDone' | 'autoMergePr' | 'allowWorkers' | 'allowMessaging'>
}

/** What `fromDefinition` reads: a stored definition, or the create body built from a draft. */
type DraftSource = Partial<{
  name: string
  description: string | undefined
  kind: AutomationKind | undefined
  events: AutomationEvent[] | undefined
  intervalSeconds: number | undefined
  filters: AutomationFilters | undefined
  schedule: AutomationSchedule | undefined
  task: TaskInput | AutomationTask
  enabled: boolean | undefined
  enable: boolean | undefined
}>

/** Project defaults for task access switches (`GET /api/v1/config`). */
export interface TaskAccessDefaults {
  allowWorkers?: boolean | undefined
  allowMessaging?: boolean | undefined
}

export function resolveAccessDefaults(defaults?: TaskAccessDefaults): { allowWorkers: boolean; allowMessaging: boolean } {
  return {
    allowWorkers: defaults?.allowWorkers ?? true,
    allowMessaging: defaults?.allowMessaging ?? true,
  }
}

function resolveDraftTaskAccess(
  allowWorkers: boolean | undefined,
  allowMessaging: boolean | undefined,
  defaults?: TaskAccessDefaults,
): { allowWorkers: boolean; allowMessaging: boolean } {
  const fallback = resolveAccessDefaults(defaults)
  return {
    allowWorkers: allowWorkers ?? fallback.allowWorkers,
    allowMessaging: allowMessaging ?? fallback.allowMessaging,
  }
}

export function fromDefinition(source: DraftSource = {}, defaults?: TaskAccessDefaults): AutomationDraft {
  const { prompt, workflow, runner, model, autonomous, archiveWhenDone, autoMergePr, allowWorkers, allowMessaging, ...taskExtra } = writableAutomationTask(source.task ?? { prompt: '' })
  const fresh = source.task === undefined
  const access = resolveDraftTaskAccess(allowWorkers, allowMessaging, defaults)
  return {
    name: source.name ?? '',
    description: source.description ?? '',
    kind: source.kind ?? 'schedule',
    schedule: normalizeSchedule(source.schedule ?? { type: 'daily' }),
    events: source.events ?? [AUTOMATION_EVENTS[0]!],
    intervalSeconds: source.intervalSeconds ?? 300,
    filters: source.filters ?? { lookbackDays: 7, maxRecords: 25 },
    prompt,
    // A task that carries inline `steps` has no workflow, and must not gain one.
    ...(workflow !== undefined ? { workflow } : fresh ? { workflow: DEFAULT_WORKFLOW } : {}),
    ...(runner !== undefined ? { runner } : {}),
    ...(model !== undefined ? { model } : {}),
    autonomous: autonomous ?? true,
    archiveWhenDone: archiveWhenDone ?? false,
    autoMergePr: autoMergePr ?? false,
    allowWorkers: access.allowWorkers,
    allowMessaging: access.allowMessaging,
    enabled: source.enabled ?? source.enable ?? false,
    taskExtra,
  }
}

/** Only the keys the shape reads: a `daily` body carries no `every`, an `hours` body no time, a
 *  `once` body only its wall time, zone and latest start (hearsay-tools/cezarion#1465). */
function scheduleBody(schedule: NormalizedSchedule): AutomationSchedule {
  switch (schedule.type) {
    case 'daily':
    case 'weekdays': return { type: schedule.type, hour: schedule.hour, minute: schedule.minute }
    case 'weekly': return { type: 'weekly', hour: schedule.hour, minute: schedule.minute, day: schedule.day }
    case 'hours': return { type: 'hours', every: schedule.every }
    case 'once': return {
      type: 'once',
      at: schedule.at ?? '',
      timeZone: schedule.timeZone ?? '',
      ...(schedule.latestStartMinutes !== undefined ? { latestStartMinutes: schedule.latestStartMinutes } : {}),
    }
  }
}

function taskBaseBody(draft: AutomationDraft): TaskInput {
  return {
    ...draft.taskExtra,
    prompt: draft.prompt,
    ...(draft.workflow ? { workflow: draft.workflow } : {}),
    ...(draft.runner ? { runner: draft.runner } : {}),
    ...(draft.model ? { model: draft.model } : {}),
    autonomous: draft.autonomous,
    ...(draft.archiveWhenDone ? { archiveWhenDone: true } : {}),
    ...(draft.autoMergePr ? { autoMergePr: true } : {}),
  }
}

export interface TaskAccessSelection {
  allowWorkers?: boolean | undefined
  allowMessaging?: boolean | undefined
}

function taskBody(draft: AutomationDraft, defaults?: TaskAccessDefaults, includeAccess?: TaskAccessSelection): TaskInput {
  const { allowWorkers: defaultWorkers, allowMessaging: defaultMessaging } = resolveAccessDefaults(defaults)
  const sendWorkers = includeAccess?.allowWorkers ?? (draft.allowWorkers !== defaultWorkers)
  const sendMessaging = includeAccess?.allowMessaging ?? (draft.allowMessaging !== defaultMessaging)
  return {
    ...taskBaseBody(draft),
    ...(sendWorkers ? { allowWorkers: draft.allowWorkers } : {}),
    ...(sendMessaging ? { allowMessaging: draft.allowMessaging } : {}),
  }
}

/** The keys both bodies share: the active kind's trigger, never the other kind's. */
function commonBody(draft: AutomationDraft, defaults?: TaskAccessDefaults, includeAccess?: TaskAccessSelection) {
  return {
    name: draft.name.trim(),
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    kind: draft.kind,
    ...(draft.kind === 'schedule'
      ? { schedule: scheduleBody(draft.schedule) }
      : { events: draft.events, intervalSeconds: draft.intervalSeconds, filters: draft.filters }),
    task: taskBody(draft, defaults, includeAccess),
  }
}

export function toCreateBody(draft: AutomationDraft, defaults?: TaskAccessDefaults, includeAccess?: TaskAccessSelection): CreateAutomationInput {
  return { ...commonBody(draft, defaults, includeAccess), enable: draft.enabled }
}

export function toUpdateBody(draft: AutomationDraft, revision: number, includeAccess?: TaskAccessSelection): UpdateAutomationInput {
  return {
    ...commonBody(draft),
    task: {
      ...taskBaseBody(draft),
      archiveWhenDone: draft.archiveWhenDone,
      autoMergePr: draft.autoMergePr,
      ...(includeAccess?.allowWorkers ?? true ? { allowWorkers: draft.allowWorkers } : {}),
      ...(includeAccess?.allowMessaging ?? true ? { allowMessaging: draft.allowMessaging } : {}),
    },
    enabled: draft.enabled,
    expectedRevision: revision,
  }
}
