import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { CodedTitle } from '@/components/squawk-code'
import { stageName } from './flight-model'
import type { ScopeLayout, ScopeMark, ScopeTask } from './scope-geometry'
import { captionBox, silentTimes, workerPoints } from './scope-decorations'
import './flight-scope.css'

export interface DialTask extends ScopeTask {
  /** Reading order, independent of geometry. */
  order: number
  title: string
  code?: string | undefined
  /** Last output with age, or Starting. Absent for a hold with no known output. */
  output?: string | undefined
  wait?: string | undefined
  /** Time since the last output of a running task that has been silent for long. */
  silent?: string | undefined
  workers: number
}

type Mark = ScopeMark<DialTask>
interface ScopeProps {
  layout: ScopeLayout<DialTask>
  selectedKey?: string | null
  hoveredKey?: string | null
  onHover?: (key: string | null) => void
  onActivate: (keys: string[]) => void
}

function states({ needsYou, holding, wait }: DialTask) {
  if (needsYou) return ['Needs you']
  return holding ? ['Holding', wait] : ['Running']
}

const details = (task: DialTask) => [
  stageName(task.stage), ...states(task), task.output,
  task.workers ? `${task.workers} worker${task.workers === 1 ? '' : 's'}` : null,
].filter(Boolean).join(' · ')

function DialFace({ size, rings }: Pick<ScopeProps['layout'], 'size' | 'rings'>) {
  const half = size / 2
  // Draw from the outside in: each ring surface covers the one around it.
  const staged = rings.filter(ring => ring.stage)
  const unstaged = rings.find(ring => !ring.stage)
  return <div className="flight-face" aria-hidden="true">
    <svg viewBox={`${-half} ${-half} ${size} ${size}`} fill="none">
      {staged.map(({ stage, edge }) => <circle key={stage} data-ring={stage} r={edge} />)}
      {unstaged && <circle className="flight-unstaged" r={unstaged.edge} />}
    </svg>
    <div className="flight-sweep-track" style={{ inset: half - staged[0]!.edge }}><span className="flight-sweep" /></div>
    {rings.map(({ stage, name, label }) => (
      <span key={name} data-stage={stage ?? 'none'} style={{ insetBlockStart: half + label.y }}>{name}</span>
    ))}
  </div>
}

function readingOrder(marks: Mark[]) {
  const ordered = marks.map(mark => ({ ...mark, members: [...mark.members].sort((a, b) => a.order - b.order) }))
  return ordered.sort((a, b) => a.members[0]!.order - b.members[0]!.order)
}

function markLabel(members: DialTask[]) {
  const names = members.map(task => `${[task.code, task.title].filter(Boolean).join(' ')} · ${details(task)}`)
  return members.length > 1 ? `${members.length} tasks: ${names.join('; ')}` : names[0]!
}

const needsYou = (members: DialTask[]) => members.some(task => task.needsYou)

function markState(members: DialTask[]) {
  if (needsYou(members)) return 'needs-you'
  const [first, ...others] = members
  if (others.some(task => task.holding !== first!.holding || task.stage !== first!.stage)) return 'mixed'
  return first!.holding ? 'holding' : 'running'
}

/** An amber number is a count of tasks that need the user, never of the others joined with them. */
const badgeCount = (members: DialTask[]) => members.filter(task => task.needsYou).length || members.length

function position(mark: Mark): CSSProperties {
  return {
    '--x': `${mark.x}px`, '--y': `${mark.y}px`, '--point': `${mark.radius * 2}px`,
    '--fine': `${mark.hit * 2}px`, '--coarse': `${mark.coarseHit * 2}px`,
  } as CSSProperties
}

const contains = (mark: Mark, key: string | null | undefined) => mark.members.some(task => task.key === key)

function useDecorations(layout: ScopeProps['layout'], selectedKey: ScopeProps['selectedKey']) {
  const mark = layout.marks.find(m => contains(m, selectedKey))
  const task = mark?.members.find(t => t.key === selectedKey)
  const titleRef = useRef<HTMLSpanElement>(null)
  const [width, setWidth] = useState(Infinity)
  const box = mark && captionBox(layout, mark, Math.max(60, width))
  const caption = box && box.width >= 60 ? box : undefined
  useLayoutEffect(() => {
    const title = titleRef.current
    if (!title) return
    // The inline text keeps its natural width even if the outer span clips it.
    const measure = () => {
      if (titleRef.current === title) setWidth(Math.ceil(title.getBoundingClientRect().width) + 12)
    }
    measure()
    void document.fonts?.ready.then(measure)
  }, [task?.title, Boolean(caption)])
  const times = silentTimes(layout, caption)
  return { caption, titleRef, times, workers: workerPoints(layout, caption, times) }
}

function offset(x: number, y: number): CSSProperties {
  return { insetInlineStart: `calc(50% + ${x}px)`, insetBlockStart: `calc(50% + ${y}px)` }
}

/** The code takes the colour of the mark. */
const tone = (task: DialTask) => task.needsYou ? 'pending' : 'running'

function GroupHint({ members }: Pick<Mark, 'members'>) {
  return <>
    <strong>{members.length} tasks</strong>
    <ol>{members.slice(0, 5).map(task => <li key={task.key}><CodedTitle code={task.code} title={task.title} tone={tone(task)} /></li>)}</ol>
    {members.length > 5 && <div>and {members.length - 5} more</div>}
  </>
}

function Hint({ mark, member }: { mark: Mark; member: DialTask }) {
  return <div role="tooltip" className="flight-hint" style={position(mark)} data-above={mark.y > 0}>
    {mark.members.length > 1 ? <GroupHint members={mark.members} /> : <>
      <strong><CodedTitle code={member.code} title={member.title} tone={tone(member)} /></strong>
      <div>{details(member)}</div>
    </>}
  </div>
}

export function FlightScope({ layout, selectedKey, hoveredKey, onHover, onActivate }: ScopeProps) {
  const [focus, setFocus] = useState<string | null>(null)
  const [pointer, setPointer] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const marks = readingOrder(layout.marks)
  const { caption, titleRef, times, workers } = useDecorations(layout, selectedKey)
  const hover = marks.some(mark => contains(mark, pointer)) ? pointer : null
  const active = hover ?? focus
  const hint = marks.find(mark => contains(mark, active))
  const member = hint?.members.find(task => task.key === active)

  // A disappearing mark gets neither mouseleave nor blur. Don't revive it on a later update.
  if (pointer !== hover) setPointer(null)
  if (focus !== null && !marks.some(mark => contains(mark, focus))) setFocus(null)
  const highlight = useEffectEvent((key: string | null) => onHover?.(key))
  useEffect(() => {
    if (hover === null) return
    highlight(hover)
    return () => highlight(null)
  }, [hover])

  useEffect(() => {
    if (active === null || dismissed) return
    const dismiss = (event: KeyboardEvent) => { if (event.key === 'Escape') setDismissed(true) }
    document.addEventListener('keydown', dismiss)
    return () => document.removeEventListener('keydown', dismiss)
  }, [active, dismissed])

  return <div role="group" aria-label="Tasks in flight" className="flight-dial" data-slot="flight-dial"
    data-needs-you={marks.some(mark => needsYou(mark.members))} style={{ width: layout.size }}>
    <DialFace size={layout.size} rings={layout.rings} />
    {marks.map(mark => {
      const { members } = mark
      // Keep the focused DOM button with its member, even when it joins or leaves a group.
      const key = focus !== null && contains(mark, focus) ? focus : members[0]!.key
      const selected = members.find(task => task.key === selectedKey)
      const time = times.get(key)
      return <button
        type="button" className="flight-target" data-slot="flight-mark" key={key} style={position(mark)}
        data-state={markState(members)} data-highlighted={contains(mark, hoveredKey) || contains(mark, hover)}
        aria-current={selected ? 'true' : undefined} aria-label={markLabel(members)}
        onFocus={() => {
          setFocus(key)
          setDismissed(false)
          if (hover !== key) setPointer(null)
        }}
        onBlur={() => setFocus(null)}
        onMouseEnter={() => { setPointer(key); setDismissed(false) }}
        onMouseLeave={() => setPointer(null)}
        onClick={() => { setDismissed(true); onActivate(members.map(task => task.key)) }}
      >
        {selected && caption?.line && <svg aria-hidden="true" className="flight-leader">
          <line {...caption.line} transform={`translate(${-mark.x} ${-mark.y})`} />
        </svg>}
        <span aria-hidden="true" className="flight-point">
          {members.length > 1 && badgeCount(members)}
        </span>
        {time && <span data-slot="silent-time" aria-hidden="true" style={{
          ...offset(time.x - mark.x, time.y - mark.y), inlineSize: time.width,
        }}>{members[0]!.silent}</span>}
        {workers.get(key)?.map(({ x, y }, i) => (
          <span key={i} data-slot="worker-point" aria-hidden="true" style={offset(x - mark.x, y - mark.y)} />
        ))}
        {selected && caption && <span className="flight-caption" style={{
          ...offset(caption.x - mark.x, caption.y - mark.y), inlineSize: caption.width,
        }}><span ref={titleRef}>{selected.title}</span></span>}
      </button>
    })}
    {!dismissed && hint && member && <Hint mark={hint} member={member} />}
  </div>
}
