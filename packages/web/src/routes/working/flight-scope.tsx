import { useEffect, useEffectEvent, useState, type CSSProperties } from 'react'
import { DIAL, type ScopeLayout, type ScopeMark, type ScopeTask } from './scope-geometry'
import './flight-scope.css'

export interface DialTask extends ScopeTask {
  /** Reading order, independent of geometry. */
  order: number
  title: string
  /** Last output with age, or Starting. Absent for a hold with no known output. */
  output?: string | undefined
  wait?: string | undefined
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

const stageName = (stage: DialTask['stage']) => stage ? stage.charAt(0).toUpperCase() + stage.slice(1) : 'No stage'
const details = (task: DialTask) => [
  stageName(task.stage), task.holding ? 'Holding' : 'Running', task.wait, task.output,
  task.workers ? `${task.workers} worker${task.workers === 1 ? '' : 's'}` : null,
].filter(Boolean).join(' · ')

const face = 186
// Clear the scale when placing the selected task's title. Coordinates use the
// reference face, but text and dots stay the same size on both dials.
const scale = [
  { text: 'under 1m', y: 20, width: 60 },
  { text: '5m', y: DIAL.five + 10, width: 16 },
  { text: '15m', y: DIAL.fifteen + 10, width: 24 },
  { text: 'Holding', y: DIAL.holding + 15, width: 54 },
]

function DialFace({ wedges }: Pick<ScopeProps['layout'], 'wedges'>) {
  return <div className="flight-face" aria-hidden="true">
    <svg viewBox="-200 -200 400 400" fill="none">
      <circle r={face} fill="color-mix(in oklch, var(--border) 30%, var(--background))" />
      {wedges.map(({ stage, start }) => (
        <line key={stage ?? 'none'} y2={-face} transform={`rotate(${start})`} />
      ))}
      {[DIAL.recent, DIAL.five, DIAL.fifteen].map(r => <circle key={r} r={r} />)}
      <circle r={DIAL.holding} stroke="var(--muted-foreground)" strokeDasharray="3 6" />
    </svg>
    <span className="flight-sweep" />
    {wedges.map(({ stage }) => <span key={stage ?? 'none'} data-stage={stage ?? 'none'}>{stageName(stage)}</span>)}
    {scale.map(({ text, y }) => (
      <span className="flight-scale" key={text} style={{ top: `${50 + y * 100 / DIAL.size}%` }}>{text}</span>
    ))}
  </div>
}

function readingOrder(marks: Mark[]) {
  const ordered = marks.map(mark => ({ ...mark, members: [...mark.members].sort((a, b) => a.order - b.order) }))
  return ordered.sort((a, b) => a.members[0]!.order - b.members[0]!.order)
}

function markLabel(members: DialTask[]) {
  const names = members.map(task => `${task.title} · ${details(task)}`)
  return members.length > 1 ? `${members.length} tasks: ${names.join('; ')}` : names[0]!
}

function markState([first, ...others]: DialTask[]) {
  if (others.some(task => task.holding !== first!.holding || task.stage !== first!.stage)) return 'mixed'
  return first!.holding ? 'holding' : 'running'
}

function Point({ members }: Pick<Mark, 'members'>) {
  if (members.length > 1) return members.length
  // Keep the worker dots within the parent's footprint, even on a crowded ring.
  const count = Math.min(3, members[0]!.workers)
  return Array.from({ length: count }, (_, i) => <span data-slot="worker-point" key={i} />)
}

function position(mark: Mark): CSSProperties {
  return {
    '--x': `${mark.x}px`, '--y': `${mark.y}px`, '--point': `${mark.radius * 2}px`,
    '--fine': `${mark.hit * 2}px`, '--coarse': `${mark.coarseHit * 2}px`,
  } as CSSProperties
}

const contains = (mark: Mark, key: string | null | undefined) => mark.members.some(task => task.key === key)

// Prefer the outside of the selected dot. If the row is crowded, try the other
// side and neighbouring lines before using the clear centre of the first ring.
function captionPosition(mark: Mark, { marks, size }: ScopeProps['layout']): CSSProperties {
  const outside = mark.x < 0 ? -1 : 1
  for (const shift of [0, 7, -7, 16, -16, 32, -32]) {
    const y = mark.y + shift
    if (Math.abs(y) > size / 2 - 22) continue
    for (const side of [outside, -outside]) {
      const x = mark.x + side * (mark.radius + 11)
      let width = Math.min(190, size / 2 - side * x)
      for (const other of marks) {
        if (Math.abs(other.y - y) > 13 + other.radius) continue
        const distance = side * (other.x - x)
        if (distance > -other.radius - 2) width = Math.min(width, distance - other.radius - 2)
      }
      for (const label of scale) {
        if (Math.abs(label.y * size / DIAL.size - y) > 18 || side * x > label.width / 2) continue
        width = Math.min(width, -side * x - label.width / 2)
      }
      if (width >= 90) return {
        maxWidth: width, top: `calc(50% + ${shift}px)`,
        [side === 1 ? 'left' : 'right']: `calc(50% + ${mark.radius + 11}px)`,
      }
    }
  }
  return {
    top: `calc(50% - ${mark.y + 5}px)`, left: `calc(50% - ${mark.x}px)`,
    translate: '-50% -50%', maxWidth: 2 * DIAL.recent * size / DIAL.size - 30,
  }
}

function Hint({ mark, member }: { mark: Mark; member: DialTask }) {
  return <div role="tooltip" className="flight-hint" style={position(mark)} data-above={mark.y > 0}>
    <strong>{mark.members.length > 1 && `${mark.members.length} tasks · `}{member.title}</strong>
    <div>{details(member)}</div>
  </div>
}

export function FlightScope({ layout, selectedKey, hoveredKey, onHover, onActivate }: ScopeProps) {
  const [focus, setFocus] = useState<string | null>(null)
  const [pointer, setPointer] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const marks = readingOrder(layout.marks)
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

  return <div role="group" aria-label="Tasks in flight" className="flight-dial" data-slot="flight-dial" style={{ width: layout.size }}>
    <DialFace wedges={layout.wedges} />
    {marks.map(mark => {
      const { members } = mark
      // Keep the focused DOM button with its member, even when it joins or leaves a group.
      const key = focus !== null && contains(mark, focus) ? focus : members[0]!.key
      const selected = members.find(task => task.key === selectedKey)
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
        <span aria-hidden="true" className="flight-point" data-unstaged={!members[0]!.stage && members.length === 1}>
          <Point members={members} />
        </span>
        {selected && <span className="flight-caption" style={captionPosition(mark, layout)}>{selected.title}</span>}
      </button>
    })}
    {!dismissed && hint && member && <Hint mark={hint} member={member} />}
  </div>
}
