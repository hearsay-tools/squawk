/** GitHub's alert marker alone on the first line of a quote. */
const MARKER = /^\[!(note|tip|important|warning|caution)\][ \t]*(\r?\n|$)/i

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

const textOf = (node: HastNode): string => node.value ?? node.children?.map(textOf).join('') ?? ''
const shows = (node: HastNode): boolean => (node.type === 'element' ? node.tagName !== 'br' : Boolean(node.value?.trim()))

/** The alert type and what its first paragraph holds after the marker line, if it has one. */
function afterMarker(paragraph: HastNode): { type: string; rest: HastNode[] } | null {
  const [first, ...after] = paragraph.children ?? []
  const found = first?.type === 'text' ? MARKER.exec(first.value ?? '') : null
  if (!first || !found) return null
  const [marker, type = '', newline] = found
  if (!newline && after[0] && after[0].tagName !== 'br') return null
  const rest = newline ? [{ ...first, value: first.value?.slice(marker.length) ?? '' }, ...after] : after.slice(1)
  return { type: type.toLowerCase(), rest }
}

function typeWord(type: string): HastNode[] {
  const value = `${type.charAt(0).toUpperCase()}${type.slice(1)}`
  return [{ type: 'element', tagName: 'p', properties: { dataAlertType: '' }, children: [{ type: 'text', value }] }, { type: 'text', value: '\n' }]
}

/** A quote of more than one line also says its type. A marker with nothing after it stays text. */
function markQuote(quote: HastNode): void {
  const paragraph = quote.children?.find(({ type }) => type === 'element')
  if (paragraph?.tagName !== 'p') return
  const alert = afterMarker(paragraph)
  if (!alert) return
  const others = (quote.children ?? []).filter((child) => child !== paragraph)
  if (![...alert.rest, ...others].some(shows)) return
  paragraph.children = alert.rest
  const children = alert.rest.some(shows) ? (quote.children ?? []) : others
  const long = textOf({ type: 'root', children }).trim().includes('\n')
  quote.properties = { ...quote.properties, dataAlert: alert.type }
  quote.children = long ? [...typeWord(alert.type), ...children] : children
}

/** GitHub alerts (`> [!NOTE]`). Runs after sanitization, which would drop the attribute. */
export function markAlerts() {
  const walk = (node: HastNode): void => {
    if (node.tagName === 'blockquote') markQuote(node)
    node.children?.forEach(walk)
  }
  return walk
}
