import { isReportHref } from '@open-mercato/cezar-api-client/contract/task-report'
import { memo, useContext, useMemo } from 'react'
import { Streamdown, defaultRehypePlugins, defaultRemarkPlugins } from 'streamdown'

import { TaskFileContext, taskFileHref, type TaskFileContextValue } from './file-links'
import { TaskLink } from './task-link'

/** Where a report's link goes: a cockpit page of its project, or a web page behind the link confirm. */
export interface ReportLink { href: string; internal: boolean }

/** Null for a destination a report may not name (`isReportHref`), or one this page cannot place. */
export function reportLink(destination: string, context: TaskFileContextValue | null): ReportLink | null {
  if (!isReportHref(destination)) return null
  if (/^https?:/i.test(destination)) return { href: destination, internal: false }
  const file = context && taskFileHref(destination, context)
  if (file) return { href: file, internal: true }
  // `taskFileHref` leaves the other artifact links as they are: another task's, or an artifact's own tab.
  if (destination.startsWith('/p/')) return { href: destination, internal: true }
  return destination.startsWith('/') && context?.projectId
    ? { href: `/p/${encodeURIComponent(context.projectId)}${destination}`, internal: true }
    : null
}

interface MdastNode { type: string; value?: string; url?: string; alt?: string | null; children?: MdastNode[] }

/** Links that pass `reportLink`; a refused link is its words and an image is its alt text. */
function reportLinks(context: TaskFileContextValue | null) {
  const inline = (node: MdastNode): MdastNode[] => {
    if (node.type === 'image' || node.type === 'imageReference') return [{ type: 'text', value: node.alt ?? '' }]
    const children = node.children?.flatMap(inline)
    if (node.type === 'linkReference') return children ?? []
    if (node.type === 'link') {
      const link = reportLink(node.url ?? '', context)
      return link ? [{ ...node, url: link.href, children: children ?? [] }] : children ?? []
    }
    return [children ? { ...node, children } : node]
  }
  return (tree: MdastNode) => { tree.children = tree.children?.flatMap(inline) ?? [] }
}

const ELEMENTS = ['p', 'strong', 'em', 'del', 'code', 'a'] as const
const { raw: _raw, ...LITERAL_HTML } = defaultRehypePlugins
const REHYPE_PLUGINS = Object.values(LITERAL_HTML)
const COMPONENTS = {
  p: 'span',
  // Every link that is left passed `reportLink`, whose cockpit links are the only ones with a root path.
  a: ({ href, children }: { href?: string | undefined; children?: React.ReactNode }) =>
    <TaskLink href={href} internal={href?.startsWith('/') ?? false}>{children}</TaskLink>,
} as const

/**
 * A line or a short paragraph of a task report. An agent wrote it, so it renders as inline Markdown
 * only: code, emphasis and the links `reportLink` allows. HTML shows as typed; no image loads.
 */
export const ReportText = memo(function ReportText({ children }: { children: string }) {
  const context = useContext(TaskFileContext)
  const remarkPlugins = useMemo(() => [...Object.values(defaultRemarkPlugins), () => reportLinks(context)], [context])
  return (
    <Streamdown
      // Streamdown's memo ignores plugins: a new link context needs a new instance.
      key={`${context?.projectId}/${context?.runId}`}
      className="thread-markdown thread-markdown-inline"
      remarkPlugins={remarkPlugins}
      rehypePlugins={REHYPE_PLUGINS}
      allowedElements={ELEMENTS}
      unwrapDisallowed
      components={COMPONENTS}
      controls={false}
    >
      {children}
    </Streamdown>
  )
})
