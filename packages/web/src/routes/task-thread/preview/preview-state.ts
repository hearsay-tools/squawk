import { createContext, useCallback, useContext, useMemo, useState } from 'react'

import type { ApiRun, PreviewServer } from '@open-mercato/cezar-api-client'
import type { StatusDotTone } from '@/components/status-dot'
import { shortAge } from '@/lib/format'

import type { ThreadPreviewServer } from '../thread-state'
import { readPanePercent, readPreviewMemory, readTabPanePercent, rememberPanePercent, rememberPreview, rememberTabPanePercent, type OwnWidthTab, type PreviewTarget } from './preview-memory'

/**
 * Where the task view and the preview meet (#781). The server cards and the pane itself speak
 * through this one context, so neither imports the other.
 *
 * Opening is only ever a request to SHOW the Preview tab: `run` asks the pane to send the owner's
 * `run` message for that port, and only the cards' Run and open / Start again set it. The Preview
 * tab never does, because it is not an approval of anything.
 */
export interface PreviewOpenRequest {
  /** The registered server to show. Absent (with no `agent`) opens the pane on its empty state to pick one. */
  port?: number | undefined
  /** Show the page the agent drives, as it is, with no navigation (hearsay-tools/cezarion#784). */
  agent?: true | undefined
  /** A URL the owner typed, reopened from the task's saved pane (hearsay-tools/cezarion#2077). */
  url?: string | undefined
  /** The owner pressed Run and open or Start again: the pane may send `run` for `port`. */
  run?: boolean
  /** Restored from the task's saved pane, not asked for now: a server no longer registered opens the empty state. */
  restored?: true | undefined
}

export interface PreviewPane {
  /** Preview is on screen: its tab, or the side pane beside Session. */
  open: boolean
  /** The pane is streaming frames right now (the Preview tab's green dot). */
  live: boolean
  /** The server the pane is showing, when it is showing one. */
  port?: number | undefined
  /** The task's worktree is gone: every card reads 5.15 "worktree removed" and offers nothing. */
  worktreeRemoved?: boolean
  /** An agent drives the task's browser now: the agent's page is one more entry to pick. */
  agentLive?: boolean
  /** Go to the Preview tab with this request. */
  openPane(request: PreviewOpenRequest): void
}

/**
 * Whether the task's worktree is gone, from the run record alone: removed (no path), reclaimed by
 * retention, or a destroyed owned worker's checkout. Continue can restore a reclaimed worktree,
 * and the cards come back with it.
 */
export function worktreeRemoved(run: ApiRun): boolean {
  if (!run.worktreePath || run.worktreeReclaimedAt) return true
  const destroy = run.delegation?.role === 'worker' ? run.delegation.destroy : undefined
  return destroy !== undefined && !destroy.remaining.includes('worktree')
}

/** How a registered server reads right now: the dot and the words, on the card and in the pane's lists. */
export interface ServerStatus {
  tone: StatusDotTone
  ring: boolean
  pulse: boolean
  text: string
}

export function serverStatus(entry: ThreadPreviewServer): ServerStatus {
  const { state, server } = entry
  const age = shortAge(entry.stateAt)
  switch (state) {
    case 'registered':
      return server.answeredAtRegistration
        ? { tone: 'neutral', ring: false, pulse: false, text: 'was running when registered' }
        : { tone: 'neutral', ring: true, pulse: false, text: 'registered · not started' }
    case 'adopted':
      return { tone: 'neutral', ring: false, pulse: false, text: 'was running when registered' }
    case 'starting':
      return { tone: 'pending', ring: false, pulse: true, text: 'starting' }
    case 'up':
      return { tone: 'success', ring: false, pulse: false, text: age ? `up · ${age}` : 'up' }
    case 'stalled':
      return { tone: 'pending', ring: false, pulse: false, text: 'stalled · port silent 2 min' }
    case 'exited':
      return { tone: 'danger', ring: false, pulse: false, text: entry.exitCode === undefined ? 'exited' : `exited · code ${entry.exitCode}` }
    case 'stopped':
      return { tone: 'neutral', ring: true, pulse: false, text: entry.reason === 'idle' ? 'stopped after 15 min idle' : 'stopped' }
    case 'unavailable':
      return { tone: 'neutral', ring: true, pulse: false, text: 'unavailable' }
  }
}

/** What the pane knows of a server nothing has reported on yet: only its registration. */
export function registrationEntry(server: PreviewServer): ThreadPreviewServer {
  return { kind: 'preview-server', id: `preview-server:${server.port}`, server, state: 'registered', stateAt: server.registeredAt }
}

/** The server's entry from the task's reduced events, else its registration. */
export function entryFor(server: PreviewServer, states: ReadonlyMap<number, ThreadPreviewServer> | undefined): ThreadPreviewServer {
  return states?.get(server.port) ?? registrationEntry(server)
}

/** `Open` where the page can load now, `Review` where the owner has to look at an approval first. */
export function opensDirectly(entry: ThreadPreviewServer): boolean {
  if (entry.state === 'registered') return entry.server.answeredAtRegistration
  return entry.state === 'up' || entry.state === 'starting' || entry.state === 'adopted'
}

/** Screen 05 names the script, not its flags: `npm run dev` for `npm run dev -- --port 5173 ...`. */
export function serverScript(command: string): string {
  return command.split(' -- ')[0]!.trim()
}

/** `null` outside a task view that hosts the preview (or with live preview off): no card action. */
export const PreviewPaneContext = createContext<PreviewPane | null>(null)

export function usePreviewPane(): PreviewPane | null {
  return useContext(PreviewPaneContext)
}

/**
 * The side pane's seam for the transcript's file links (hearsay-tools/squawk#4695): while the side
 * pane shows Changes beside Session, a link to a changed file reveals it there. The name is the
 * split workbench's, which the side pane replaced. `null` outside a task view.
 */
export interface SplitWorkbench {
  /** The viewport is wide enough for the side pane. */
  available: boolean
  /** The side pane shows Changes beside Session now. */
  showing: boolean
  /** The side-pane switch: on shows the side pane beside Session; off goes to Session alone. */
  setOn(on: boolean): void
  /** While the side pane shows Changes, select and reveal a changed file there and answer true; otherwise false. */
  revealChange(path: string): boolean
}

export const SplitWorkbenchContext = createContext<SplitWorkbench | null>(null)

export function useSplitWorkbench(): SplitWorkbench | null {
  return useContext(SplitWorkbenchContext)
}

export interface PreviewPaneState {
  live: boolean
  port: number | undefined
  /** What Preview opens: a card's request (a new object per call, so asking for the same port twice
   *  re-fires), else the saved target. Leaving Preview turns it back into the saved target, which
   *  never carries `run`. */
  request: PreviewOpenRequest | undefined
  /** What the pane shows now, as it reports it, else what it showed last on this task. */
  target: PreviewTarget | undefined
  /** The pane's share of the split, in percent. */
  percent: number
  /** A card asked to show a server, and maybe to run it. The caller goes to the Preview tab. */
  ask(request: PreviewOpenRequest): void
  setLive(live: boolean): void
  setTarget(target: PreviewTarget | undefined): void
  setPercent(percent: number): void
}

const targetPort = (target: PreviewTarget | undefined): number | undefined => (target && 'port' in target ? target.port : undefined)

/** Where Preview is mounted: the Preview tab on the whole page, the side pane, or nowhere. */
export type PreviewPlace = 'main' | 'side' | null

/**
 * The task's preview state. `place` says where Preview is mounted; the route decides it, not a
 * saved `open` field. A new `scope` (another task) starts from that task's saved target and width.
 * Preview leaving a place unmounts it, whether it leaves the screen or moves between the whole
 * page and the side pane. So a move drops the card's request and the live dot: the next mount
 * shows the target as it is now and never sends `run` again. Each owner action saves the task's
 * target as it is now.
 */
export function usePreviewPaneState(scope: string | undefined, place: PreviewPlace): PreviewPaneState {
  const [live, setLive] = useState(false)
  const [target, setTargetState] = useState<PreviewTarget | undefined>(() => savedTarget(scope))
  const [request, setRequest] = useState<PreviewOpenRequest | undefined>(() => restoredRequest(savedTarget(scope)))
  const [percent, setPercentState] = useState(() => readPanePercent(scope))
  const [current, setCurrent] = useState({ scope, place })
  if (current.scope !== scope) {
    const saved = savedTarget(scope)
    setCurrent({ scope, place })
    setLive(false)
    setTargetState(saved)
    setRequest(restoredRequest(saved))
    setPercentState(readPanePercent(scope))
  } else if (current.place !== place) {
    setCurrent({ scope, place })
    // From nowhere to a place keeps the card's request: that is how Run and open reaches Preview.
    if (current.place !== null) {
      setLive(false)
      setRequest(restoredRequest(target))
    }
  }
  const save = useCallback(
    (change: Parameters<typeof rememberPreview>[1]) => {
      if (scope !== undefined) rememberPreview(scope, change)
    },
    [scope],
  )
  const ask = useCallback(
    (next: PreviewOpenRequest) => {
      setRequest({ ...next })
      const shownTarget: PreviewTarget | undefined = next.port !== undefined ? { port: next.port } : next.agent ? { agent: true } : undefined
      if (shownTarget) {
        setTargetState(shownTarget)
        save({ target: shownTarget })
      }
    },
    [save],
  )
  const setTarget = useCallback(
    (next: PreviewTarget | undefined) => {
      setTargetState(next)
      save({ target: next })
    },
    [save],
  )
  const setPercent = useCallback(
    (next: number) => {
      setPercentState(next)
      rememberPanePercent(scope, next)
    },
    [scope],
  )
  const port = targetPort(target)
  return useMemo(
    () => ({ live, port, target, percent, request, ask, setLive, setTarget, setPercent }),
    [live, port, target, percent, request, ask, setTarget, setPercent],
  )
}

/** What the task's preview showed last. The entry's `open` field is not read: the route decides. */
function savedTarget(scope: string | undefined): PreviewTarget | undefined {
  return scope === undefined ? undefined : readPreviewMemory(scope)?.target
}

/**
 * A target to show again (hearsay-tools/cezarion#2077). It only shows the page: it never carries
 * `run`, so nothing starts without the owner's approval on a card. No target opens the chooser.
 */
export function restoredRequest(target: PreviewTarget | undefined): PreviewOpenRequest | undefined {
  return target ? { ...target, restored: true } : undefined
}

/** The width of a side tab that keeps its own (hearsay-tools/squawk#4726): read once per mount,
 *  written through on each change. */
export function useTabPaneWidth(tab: OwnWidthTab): { percent: number; setPercent(percent: number): void } {
  const [percent, setPercentState] = useState(() => readTabPanePercent(tab))
  const setPercent = useCallback((next: number) => {
    setPercentState(next)
    rememberTabPanePercent(tab, next)
  }, [tab])
  return useMemo(() => ({ percent, setPercent }), [percent, setPercent])
}
