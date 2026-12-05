/**
 * Touch events for jsdom tests. jsdom's `TouchEvent` refuses plain objects as touches, so these are
 * plain cancelable events with `touches` defined on them — what the gesture hooks read.
 */

type Point = { x: number; y: number }

export function touch(target: Element, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', points: Point[]): Event {
  const event = new Event(type, { bubbles: true, cancelable: true })
  const list = points.map((point, identifier) => ({ identifier, clientX: point.x, clientY: point.y, target }))
  Object.defineProperty(event, 'touches', { value: list })
  Object.defineProperty(event, 'changedTouches', { value: list })
  target.dispatchEvent(event)
  return event
}

/** One finger: down at `from`, through `moves` (each `ms` after the last, on `advance`), then up
 *  unless `release` is false. Returns the move events, to read `defaultPrevented`. */
export function touchDrag(
  target: Element,
  from: Point,
  moves: Array<Point & { ms?: number }>,
  { release = true, advance }: { release?: boolean; advance: (ms: number) => void },
): Event[] {
  touch(target, 'touchstart', [from])
  const events = moves.map((move) => {
    advance(move.ms ?? 16)
    return touch(target, 'touchmove', [move])
  })
  if (release) touch(target, 'touchend', [])
  return events
}
