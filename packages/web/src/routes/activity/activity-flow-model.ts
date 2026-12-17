import type { ActivityProject, ActivityRun, ActivityWorker } from '@open-mercato/cezar-api-client/contract/activity'

import { rungNeedsYou } from '@/lib/attention'

import { isLiveStatus } from './now-box'

/**
 * The Activity page ordered by who holds the work: something
 * outside (CI, a merge, a timer, a command, a limit), or an agent. A task that waits for another
 * task is a stop on the line above the agent it waits for. Pure: one snapshot gives one flow.
 *
 * Activity view rules. The files in `routes/activity/` cite them as "Activity view rules":
 * - Two sections, in this order: `Waiting outside`, `Agents at work`.
 *   `buildFlow` places each working root task once.
 * - A task that only waits for another task, with no agent down that line, is no section row:
 *   it lists under the row that holds it ("N tasks wait behind this").
 * - Connector lines are `aria-hidden`. Each row and tile states the same facts as text
 *   ("Waiting for a reply from <task>"). Tests and screen readers read that text.
 * - With `prefers-reduced-motion: reduce`, nothing pulses, breathes, sweeps, marches or slides.
 *   Ages still tick.
 * - Motion comes from the difference between two snapshots. The first snapshot after a mount, or
 *   after a service restart, draws at once.
 * - A hidden tab pauses every animation and releases the topic; on return the view reconciles
 *   from a fresh snapshot.
 * - Animate only `transform` and `opacity`. The one exception is the connectors' marching dashes
 *   (`stroke-dashoffset` in CSS, no JavaScript loop). Nothing measures geometry.
 * - Only the summary band uses a polite live region.
 */

/** A root task under Agents at work, drawn in full: its row, its worker tiles, the tasks it waits
 *  for that sit under it, and links to the awaited tasks drawn in another card. */
export interface FlowBranch {
  task: ActivityRun
  branches: FlowBranch[]
  links: ActivityRun[]
}

/** A task that waits for a card's head. `link`: its full row is in another card. */
export interface FlowWaiter {
  task: ActivityRun
  link: boolean
}

export interface FlowCard {
  projectId: string
  projectName: string
  /** The tasks that wait for the head, when two or more do. */
  waiters: FlowWaiter[]
  head: FlowBranch
}

/** A task that waits behind a held row. `placed`: its full row is somewhere else, under Agents at
 *  work (`work`) or in another place on the page (`elsewhere`): its own outside row, or behind
 *  another held row. */
export interface BehindRecord {
  task: ActivityRun
  placed: false | 'work' | 'elsewhere'
}

export interface OutsideRecord {
  runId: string
  projectId: string
  projectName: string
  task: ActivityRun
}

export interface ActivityFlow {
  needsYou: number
  waitingBehind: number
  outside: OutsideRecord[]
  cards: FlowCard[]
  /** By the run id of an outside row: every task that waits for it, directly or
   *  through other tasks. */
  behind: Map<string, BehindRecord[]>
  /** The index of the card that draws each root in full. */
  home: Map<string, number>
  /** Roots, workers and native subagents that run now. */
  agents: number
  /** Tool calls started per second by every root and worker, oldest first. */
  rate: number[]
}

/** The worker rows a task shows: live workers, and a worker at its review gate, because the
 *  parent still owes it a decision. `held`: a worker that just settled keeps its row. */
export function workerRows(task: ActivityRun, held: (runId: string) => boolean = () => false): ActivityWorker[] {
  return task.workers.filter((worker) => isLiveStatus(worker.status) || worker.status === 'review' || held(worker.runId))
}

const isRunning = (run: Pick<ActivityRun, 'status' | 'rung'>) => isLiveStatus(run.status) && run.rung === 'running'

/** The native subagents a live run waits for that still run. */
const subagentsOf = (run: Pick<ActivityRun, 'status' | 'wait'>) => (isLiveStatus(run.status) && run.wait?.kind === 'subagents' ? run.wait.detail.running : 0)

/** The agents of one task that run now: the task, its workers and their native subagents. */
export function agentsOf(task: ActivityRun): number {
  return [task, ...task.workers].reduce((sum, run) => sum + (isRunning(run) ? 1 : 0) + subagentsOf(run), 0)
}

/** The task holds work itself: it runs, its native subagents run, or it has worker rows. */
function holdsWork(task: ActivityRun): boolean {
  return isRunning(task) || subagentsOf(task) > 0 || workerRows(task).length > 0
}

/** The root tasks a live task waits for: its named peers, and the tasks that owe it a reply. */
export function awaitedRoots(task: ActivityRun, roots: ReadonlyMap<string, ActivityRun>): ActivityRun[] {
  const wait = task.wait
  if (!isLiveStatus(task.status) || wait === undefined) return []
  const ids = wait.kind === 'peers' ? wait.detail.peerRunIds : wait.kind === 'workers' ? wait.detail.recipientRunIds : []
  const awaited: ActivityRun[] = []
  for (const id of new Set(ids)) {
    const root = roots.get(id)
    if (root && root.runId !== task.runId) awaited.push(root)
  }
  return awaited
}

/** Non-blocking cards count toward Needs you without taking the task out of Activity. */
function needsYou(task: ActivityRun): boolean {
  return rungNeedsYou(task.rung) || task.status === 'review' || Boolean(task.openCards?.length)
}

export function hiddenFromActivity(task: ActivityRun): boolean {
  return task.status === 'failed' || task.rung === 'failed' || task.status === 'review'
    || rungNeedsYou(task.rung) || Boolean(task.openCards?.some((card) => card.blocking))
}

interface ProjectGraph {
  waitersOf: Map<string, ActivityRun[]>
  roots: Map<string, ActivityRun>
  awaited: Map<string, ActivityRun[]>
  forest: Set<string>
}

function projectGraph(project: ActivityProject): ProjectGraph {
  const roots = new Map(project.tasks.map((task) => [task.runId, task] as const))
  const awaited = new Map(project.tasks.map((task) => [task.runId, awaitedRoots(task, roots)] as const))
  // A task is under Agents at work when it holds work, or waits (through any number of tasks) for
  // one that does. Fixed point, so a cycle of waiting tasks stays out.
  const forest = new Set(project.tasks.filter((task) => !hiddenFromActivity(task) && holdsWork(task)).map((task) => task.runId))
  let grew = true
  while (grew) {
    grew = false
    for (const task of project.tasks) {
      if (forest.has(task.runId) || hiddenFromActivity(task)) continue
      if (awaited.get(task.runId)!.some((peer) => forest.has(peer.runId))) {
        forest.add(task.runId)
        grew = true
      }
    }
  }
  return { roots, awaited, forest, waitersOf: reverseEdges(project.tasks, awaited) }
}

/** Every task that waits for `holderId`, directly or through other tasks, nearest first. */
function waitersBehind(holderId: string, waitersOf: ReadonlyMap<string, ActivityRun[]>, forest: ReadonlySet<string>): BehindRecord[] {
  const seen = new Set([holderId])
  const behind: BehindRecord[] = []
  const queue = [holderId]
  for (let at = 0; at < queue.length; at += 1) {
    for (const waiter of waitersOf.get(queue[at]!) ?? []) {
      if (seen.has(waiter.runId) || hiddenFromActivity(waiter)) continue
      seen.add(waiter.runId)
      behind.push({ task: waiter, placed: forest.has(waiter.runId) ? 'work' : false })
      queue.push(waiter.runId)
    }
  }
  return behind
}

function reverseEdges(tasks: readonly ActivityRun[], awaited: ReadonlyMap<string, ActivityRun[]>): Map<string, ActivityRun[]> {
  const waitersOf = new Map<string, ActivityRun[]>()
  for (const task of tasks) {
    for (const peer of awaited.get(task.runId) ?? []) {
      const list = waitersOf.get(peer.runId)
      if (list) list.push(task)
      else waitersOf.set(peer.runId, [task])
    }
  }
  return waitersOf
}

/** The root tasks with an open peer request to `holderId`, the ones that need you left out. */
function requestSenders(holderId: string, project: ActivityProject, roots: ReadonlyMap<string, ActivityRun>): ActivityRun[] {
  const senders = new Map<string, ActivityRun>()
  for (const request of project.requests) {
    const sender = roots.get(request.senderRunId)
    if (request.recipientRunId === holderId && sender && sender.runId !== holderId && !hiddenFromActivity(sender)) senders.set(sender.runId, sender)
  }
  return [...senders.values()]
}

/** The held rows of one project and who waits behind each. A waiting task with no agent is a row
 *  of its own only when no row on the view holds what it waits for. */
function heldRows(project: ActivityProject, graph: ProjectGraph, behind: Map<string, BehindRecord[]>): ActivityRun[] {
  const idle = project.tasks.filter((task) => !hiddenFromActivity(task) && !graph.forest.has(task.runId))
  const holders = idle.filter((task) => graph.awaited.get(task.runId)!.every(hiddenFromActivity))
  const listed = new Set<string>()
  const record = (holder: ActivityRun) => {
    const waiters = waitersBehind(holder.runId, graph.waitersOf, graph.forest)
    const direct = waiters.length
    // A task with an open request to the holder waits for its reply, but does other things too:
    // it keeps its own place, and the holder's list points to it.
    for (const sender of requestSenders(holder.runId, project, graph.roots)) {
      if (waiters.some((entry) => entry.task.runId === sender.runId)) continue
      waiters.push({ task: sender, placed: graph.forest.has(sender.runId) ? 'work' : 'elsewhere' })
    }
    if (waiters.length > 0) behind.set(holder.runId, waiters)
    for (const waiter of waiters.slice(0, direct)) listed.add(waiter.task.runId)
  }
  for (const holder of holders) record(holder)
  // A cycle of waiting tasks has no holder: its first task becomes the row, the rest wait behind it.
  const cycleRows: ActivityRun[] = []
  for (const task of idle) {
    if (holders.includes(task) || listed.has(task.runId)) continue
    cycleRows.push(task)
    record(task)
  }
  // A task that became a row before the cycle it waits for did is behind that cycle's row now.
  for (const task of cycleRows) {
    if (listed.has(task.runId)) behind.delete(task.runId)
    else holders.push(task)
  }
  return holders
}

const WORK_RANK = (task: ActivityRun) => (!isLiveStatus(task.status) ? 3 : task.rung === 'running' ? 0 : 1)

/** The cards of one project: each forest task is drawn in full once. A task with one waiter sits
 *  under it; a task with two or more gets its own card, with every waiter as a stop above it. */
function projectCards(project: ActivityProject, graph: ProjectGraph): FlowCard[] {
  const forestTasks = project.tasks.filter((task) => graph.forest.has(task.runId)).sort((a, b) => WORK_RANK(a) - WORK_RANK(b))
  const awaitedIn = (task: ActivityRun) => graph.awaited.get(task.runId)!.filter((peer) => graph.forest.has(peer.runId))
  const waitersOf = reverseEdges(forestTasks, new Map(forestTasks.map((task) => [task.runId, awaitedIn(task)] as const)))
  const waiterCount = (task: ActivityRun) => waitersOf.get(task.runId)?.length ?? 0
  // A waiting task with nothing of its own, whose one awaited task is shared, is a stop in that
  // task's card and has no card of its own.
  const absorbed = (task: ActivityRun) => {
    const peers = awaitedIn(task)
    return !holdsWork(task) && waiterCount(task) === 0 && peers.length === 1 && waiterCount(peers[0]!) >= 2
  }
  const placed = new Set<string>()
  const build = (task: ActivityRun): FlowBranch => {
    placed.add(task.runId)
    const branch: FlowBranch = { task, branches: [], links: [] }
    for (const peer of awaitedIn(task)) {
      if (waiterCount(peer) === 1 && !placed.has(peer.runId)) branch.branches.push(build(peer))
      else branch.links.push(peer)
    }
    return branch
  }
  const card = (task: ActivityRun, withWaiters: boolean): FlowCard => ({
    projectId: project.projectId,
    projectName: project.name,
    // The waiters drawn here come first; a waiter drawn in another card is a link under them.
    waiters: withWaiters ? (waitersOf.get(task.runId) ?? []).map((waiter) => ({ task: waiter, link: !absorbed(waiter) })).sort((a, b) => Number(a.link) - Number(b.link)) : [],
    head: build(task),
  })
  const cards: FlowCard[] = []
  const solo = forestTasks.filter((task) => waiterCount(task) === 0 && !absorbed(task))
  const shared = forestTasks.filter((task) => waiterCount(task) >= 2)
  for (const task of solo) cards.push(card(task, false))
  for (const task of shared) cards.push(card(task, true))
  for (const task of forestTasks) if (absorbed(task)) placed.add(task.runId)
  // A cycle among working tasks leaves tasks no card reached. The first one opens a card; the
  // task that closes the cycle links back to it.
  for (const task of forestTasks) if (!placed.has(task.runId)) cards.push(card(task, false))
  return adjacentByLink(cards)
}

/** Cards that share a link stay next to each other: each card is followed by the cards of the
 *  tasks it links to. */
function adjacentByLink(cards: FlowCard[]): FlowCard[] {
  const byHead = new Map(cards.map((card) => [card.head.task.runId, card] as const))
  const ordered: FlowCard[] = []
  const taken = new Set<FlowCard>()
  const linksOf = (branch: FlowBranch): ActivityRun[] => [...branch.links, ...branch.branches.flatMap(linksOf)]
  const take = (card: FlowCard) => {
    if (taken.has(card)) return
    taken.add(card)
    ordered.push(card)
    for (const link of linksOf(card.head)) {
      const target = byHead.get(link.runId)
      if (target) take(target)
    }
  }
  for (const card of cards) take(card)
  return ordered
}

function addRate(total: number[], rate: readonly number[]): void {
  rate.forEach((calls, second) => { total[second] = (total[second] ?? 0) + calls })
}

/** Count peers once even when they wait on several decisions. Their own rows stay in Activity. */
function countWaitingBehind(project: ActivityProject, graph: ProjectGraph): number {
  const waiting = new Set<string>()
  for (const task of project.tasks) {
    if (!needsYou(task) || !hiddenFromActivity(task)) continue
    for (const waiter of waitersBehind(task.runId, graph.waitersOf, graph.forest)) waiting.add(waiter.task.runId)
    for (const sender of requestSenders(task.runId, project, graph.roots)) waiting.add(sender.runId)
  }
  return waiting.size
}

/** Every readable project's tasks as the summary and two working sections. */
export function buildFlow(projects: readonly ActivityProject[]): ActivityFlow {
  const flow: ActivityFlow = { needsYou: 0, waitingBehind: 0, outside: [], cards: [], behind: new Map(), home: new Map(), agents: 0, rate: [] }
  for (const project of projects) {
    const graph = projectGraph(project)
    for (const task of heldRows(project, graph, flow.behind)) {
      flow.outside.push({ runId: task.runId, projectId: project.projectId, projectName: project.name, task })
    }
    flow.cards.push(...projectCards(project, graph))
    flow.needsYou += project.tasks.filter(needsYou).length
    flow.waitingBehind += countWaitingBehind(project, graph)
    for (const task of project.tasks) {
      flow.agents += agentsOf(task)
      for (const run of [task, ...task.workers]) addRate(flow.rate, run.rate)
    }
  }
  const index = (branch: FlowBranch, at: number) => {
    flow.home.set(branch.task.runId, at)
    for (const child of branch.branches) index(child, at)
  }
  flow.cards.forEach((card, at) => {
    index(card.head, at)
    for (const waiter of card.waiters) if (!waiter.link) flow.home.set(waiter.task.runId, at)
  })
  return flow
}
