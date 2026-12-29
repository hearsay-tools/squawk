import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { DIAL, type ScopeLayout, type ScopeMark, type ScopeTask } from './scope-geometry'
import { captionBox, scale, workerPoints } from './scope-decorations'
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

export const stageName = (stage: DialTask['stage']) => stage ? stage.charAt(0).toUpperCase() + stage.slice(1) : 'No stage'
const details = (task: DialTask) => [
  stageName(task.stage), task.holding ? 'Holding' : 'Running', task.wait, task.output,
  task.workers ? `${task.workers} worker${task.workers === 1 ? '' : 's'}` : null,
].filter(Boolean).join(' · ')

const face = 186

function unstagedSector(arc: number) {
  const angle = arc * Math.PI / 360
  const x = face * Math.sin(angle)
  const y = -face * Math.cos(angle)
  return `M0 0 L${-x} ${y} A${face} ${face} 0 0 1 ${x} ${y} Z`
}

function DialFace({ wedges }: Pick<ScopeProps['layout'], 'wedges'>) {
  const unstaged = wedges.find(w => !w.stage)
  return <div className="flight-face" aria-hidden="true">
    <svg viewBox="-200 -200 400 400" fill="none">
      <circle r={face} fill="var(--dial-surface)" />
      {unstaged && <path className="flight-unstaged" d={unstagedSector(unstaged.arc)} />}
      {wedges.map(({ stage, start }) => (
        <line key={stage ?? 'none'} y2={-face} transform={`rotate(${start})`} />
      ))}
      {[DIAL.recent, DIAL.five, DIAL.fifteen].map(r => <circle key={r} r={r} />)}
      <circle r={DIAL.holding} stroke="var(--muted-foreground)" strokeDasharray="3 6" />
    </svg>
    <div className="flight-sweep-track"><span className="flight-sweep" /></div>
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
  return { caption, titleRef, workers: workerPoints(layout, caption) }
}

function offset(x: number, y: number): CSSProperties {
  return { insetInlineStart: `calc(50% + ${x}px)`, insetBlockStart: `calc(50% + ${y}px)` }
}

function GroupHint({ members }: Pick<Mark, 'members'>) {
  return <>
    <strong>{members.length} tasks</strong>
    <ol>{members.slice(0, 5).map(task => <li key={task.key}>{task.title}</li>)}</ol>
    {members.length > 5 && <div>and {members.length - 5} more</div>}
  </>
}

function Hint({ mark, member }: { mark: Mark; member: DialTask }) {
  return <div role="tooltip" className="flight-hint" style={position(mark)} data-above={mark.y > 0}>
    {mark.members.length > 1 ? <GroupHint members={mark.members} /> : <>
      <strong>{member.title}</strong>
      <div>{details(member)}</div>
    </>}
  </div>
}

export function FlightScope({ layout, selectedKey, hoveredKey, onHover, onActivate }: ScopeProps) {
  const [focus, setFocus] = useState<string | null>(null)
  const [pointer, setPointer] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState(false)
  const marks = readingOrder(layout.marks)
  const { caption, titleRef, workers } = useDecorations(layout, selectedKey)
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
    {caption?.line && <svg aria-hidden="true" className="flight-leader" width={layout.size} height={layout.size}>
      <line {...caption.line} transform={`translate(${layout.size / 2} ${layout.size / 2})`} />
    </svg>}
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
          {members.length > 1 && members.length}
        </span>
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
