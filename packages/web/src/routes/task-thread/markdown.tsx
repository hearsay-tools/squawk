import { DecisionTaskLink } from './decision-links'
import { defined } from '@open-mercato/cezar-api-client/contract/defined'
import { memo, useContext, useMemo } from 'react'
import {
  Streamdown,
  defaultRemarkPlugins,
  defaultRehypePlugins,
  type CodeHighlighterPlugin,
  type LinkSafetyConfig,
} from 'streamdown'

import { artifactUrl } from '@/api/client'
import { useHostScope } from '@/api/project-scope-context'
import { SYN_THEME, canonicalLang, highlight, highlightSync, supportedLanguages, type SynHighlight } from '@/lib/highlighter'
import { isHttpUrl } from '@/lib/utils'

import { linkForgeReferences } from './forge-references'
import { LinkSafetyDialog } from './link-safety-dialog'
import { TaskFileContext, taskFileHref, taskImageArtifact } from './file-links'
import { markTaskMentions, mentionCodes, TaskMention } from './task-mention'
import { TaskLink } from './task-link'
import { markAlerts } from './markdown-alerts'

const UNIFIED_HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/

function diffLineKind(color: string | undefined): 'add' | 'del' | null {
  if (color === 'var(--syn-str)') return 'add'
  if (color === 'var(--syn-num)') return 'del'
  return null
}

function hunkLineKind(lineText: string, state: { oldRem: number; newRem: number }): 'add' | 'del' | null {
  const header = UNIFIED_HUNK_HEADER.exec(lineText)
  if (header) {
    state.oldRem = header[1] === undefined ? 1 : Number(header[1])
    state.newRem = header[2] === undefined ? 1 : Number(header[2])
    return null
  }
  if (state.oldRem === 0 && state.newRem === 0) return null
  if (lineText.startsWith('+') && state.newRem > 0) {
    state.newRem -= 1
    return 'add'
  }
  if (lineText.startsWith('-') && state.oldRem > 0) {
    state.oldRem -= 1
    return 'del'
  }
  if (lineText.startsWith('\\')) return null
  if ((lineText === '' || lineText.startsWith(' ')) && state.oldRem > 0 && state.newRem > 0) {
    state.oldRem -= 1
    state.newRem -= 1
    return null
  }
  state.oldRem = 0
  state.newRem = 0
  return null
}

function markDiffLine(line: SynHighlight['tokens'][number], kind: 'add' | 'del') {
  const color = kind === 'add' ? 'var(--syn-str)' : 'var(--syn-num)'
  return line.map((token, index) => ({
    ...token,
    color,
    ...(index === 0 ? { htmlAttrs: { 'data-diff-line': kind } } : {}),
  }))
}

function annotateDiffLines(result: SynHighlight, language: string) {
  if (canonicalLang(language) !== 'diff') return result
  const hunk = { oldRem: 0, newRem: 0 }
  return {
    ...result,
    tokens: result.tokens.map((line) => {
      const first = line[0]
      if (!first) return line
      const lineText = line.map((token) => token.content).join('')
      const inHunk = hunk.oldRem > 0 || hunk.newRem > 0
      const kind = hunkLineKind(lineText, hunk) ?? (inHunk ? null : diffLineKind(first.color))
      return kind ? markDiffLine(line, kind) : line
    }),
  }
}

/**
 * Streamdown code-highlighter plugin over the shared Shiki instance. Return resident tokens
 * synchronously or notify after lazy loading; both theme slots use SYN_THEME.
 */
const shikiPlugin: CodeHighlighterPlugin = {
  name: 'shiki',
  type: 'code-highlighter',
  getThemes: () => [SYN_THEME, SYN_THEME],
  // The truthful list — Streamdown falls back to its plaintext body for anything else, which
  // is the required behavior for the fence infos LLMs invent (```wat, ```output, …).
  getSupportedLanguages: () => supportedLanguages() as never[],
  supportsLanguage: (language) => supportedLanguages().includes(String(language).toLowerCase()),
  highlight: ({ code, language }, callback) => {
    const lang = String(language)
    const resident = highlightSync(code, lang)
    if (resident) return annotateDiffLines(resident, lang)
    void highlight(code, lang).then((result) => callback?.(annotateDiffLines(result, lang)))
    return null
  },
}

const STREAMDOWN_PLUGINS = { code: shikiPlugin }
const SHIKI_THEME: [typeof SYN_THEME, typeof SYN_THEME] = [SYN_THEME, SYN_THEME]
const STREAMDOWN_CONTROLS = { code: { copy: true, download: false }, table: false, mermaid: false } as const
const REHYPE_PLUGINS = [...Object.values(defaultRehypePlugins), markAlerts]
const TASK_REHYPE_PLUGINS = [...REHYPE_PLUGINS, markTaskLinks]

/** Without `raw`, Streamdown shows an HTML tag as the text it is. */
const { raw: _raw, ...literalHtmlPlugins } = defaultRehypePlugins
const LITERAL_HTML_REHYPE_PLUGINS = [...Object.values(literalHtmlPlugins), markAlerts, markTaskLinks]

const MESSAGE_REHYPE_PLUGINS = [...TASK_REHYPE_PLUGINS, markTaskMentions]

interface MdastNode {
  type: string
  value?: string
  url?: string | undefined
  children?: MdastNode[]
  identifier?: string
  position?: { start: { offset?: number }; end: { offset?: number } }
}

/**
 * Turn every newline inside a text node into a hard `break` — CommonMark's "a single newline is
 * just a space" rule, disabled.
 *
 * Used for chat text: what a HUMAN typed (#524) and the assistant's replies (#730). A person
 * hitting Enter in a textarea means a line break, and an agent's reply that puts steps on
 * separate lines means it too; collapsing those reflows the message into one paragraph. Documents
 * and compact previews keep the CommonMark reading. `remark-breaks` does exactly this, but it is not a
 * dependency here and `unist-util-visit` is only a transitive one — an mdast tree is plain
 * objects, so the walk is cheaper to inline than either import is to take on.
 *
 * Only `text` nodes are split, which is what keeps it safe: `code` and `inlineCode` carry their
 * content in `value` with no children, so fences and spans are never touched.
 */
function remarkHardBreaks() {
  const walk = (node: MdastNode): void => {
    if (!node.children) return
    const out: MdastNode[] = []
    for (const child of node.children) {
      if (child.type === 'text' && child.value?.includes('\n')) {
        const parts = child.value.split(/\r?\n/)
        parts.forEach((part, index) => {
          // A trailing newline would otherwise emit a dangling `break`, padding every message
          // that ends in Enter with a blank line.
          if (index > 0 && !(part === '' && index === parts.length - 1)) out.push({ type: 'break' })
          if (part) out.push({ type: 'text', value: part })
        })
      } else {
        walk(child)
        out.push(child)
      }
    }
    node.children = out
  }
  return walk
}

/**
 * Streamdown's `remarkPlugins` prop REPLACES its defaults rather than extending them, so passing
 * a bare `[remarkHardBreaks]` would silently drop remark-gfm (links, tables, strikethrough, task
 * lists) and its code-meta plugin — user text would lose the very autolinking this whole change
 * exists to make consistent between the two sides. Compose onto the defaults instead.
 */
const HARD_BREAKS = [...Object.values(defaultRemarkPlugins), remarkHardBreaks]

/**
 * A compact preview still uses the real Markdown parser, but it cannot expose links or block
 * structure: ReasoningItem places an invisible collapsible trigger over this text, so a nested
 * focusable anchor would create a second control under the button. Disallowed block elements are
 * unwrapped to their text while the inline vocabulary (emphasis, strong, strike and code) stays.
 */
const INLINE_ELEMENTS = ['p', 'strong', 'em', 'del', 'code', 'a'] as const
const INLINE_COMPONENTS = { p: 'span', a: 'span' } as const

/** An inline line outside any control can carry links. Each one asks before it leaves Squawk. */
const LINKED_INLINE_COMPONENTS = {
  p: 'span',
  a: ({ href, children }: { href?: string | undefined; children?: React.ReactNode }) =>
    <TaskLink internal={false} href={isHttpUrl(href) ? href : undefined}>{children}</TaskLink>,
} as const

/**
 * Streamdown's link confirm, rendered by US so it portals out of the thread's contained rows —
 * see link-safety-dialog.tsx for the whole story. Module-level, not built per render: Streamdown
 * memoizes on `linkSafety` by identity, so a fresh object here would re-render every message on
 * every parent render.
 */
const LINK_SAFETY: LinkSafetyConfig = {
  enabled: true,
  renderModal: (props) => <LinkSafetyDialog {...props} />,
}

/** Where a refused document image points: the reserved `.invalid` TLD never resolves. */
const REFUSED_IMAGE = 'https://refused.invalid/'

/** Trust belongs to a parsed node, never to a destination shared by messages. */
const rewrittenLinks = new WeakSet<object>()
type LinkFile = { data: Record<string, unknown> }
function linkPosition(node: MdastNode): string | null {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  return start === undefined || end === undefined ? null : `${start}:${end}`
}

function taskLinks(context: NonNullable<React.ContextType<typeof TaskFileContext>> & { document: boolean; hostId: string | undefined }) {
  return (tree: MdastNode, file: LinkFile) => {
    const trusted = new Set<string>()
    const definitions = new Map<string, boolean>()
    // Only a link this walk REWROTE skips the link-safety confirm. A cockpit URL the author
    // wrote themselves, even one naming this task, keeps it: `taskFileHref` returns null for it.
    const walk = (node: MdastNode): void => {
      if (!context.document && node.type === 'image' && node.url) {
        const id = taskImageArtifact(node.url, context)
        if (id) node.url = new URL(artifactUrl(context.runId, id, 'image', context.projectId, context.hostId), window.location.href).href
      }
      if ((node.type === 'link' || node.type === 'definition') && node.url) {
        const target = taskFileHref(node.url, context)
        if (node.type === 'definition' && node.identifier && !definitions.has(node.identifier)) definitions.set(node.identifier, target !== null)
        if (target) {
          node.url = target
          const position = linkPosition(node)
          if (node.type === 'link' && position !== null) trusted.add(position)
        }
      }
      node.children?.forEach(walk)
    }
    walk(tree)
    const references = (node: MdastNode): void => {
      const position = linkPosition(node)
      if (node.type === 'linkReference' && node.identifier && definitions.get(node.identifier) && position !== null) trusted.add(position)
      node.children?.forEach(references)
    }
    references(tree)
    file.data.taskLinks = trusted
  }
}

/** Runs after sanitization. VFile data is private to this parse, including reference links. */
function markTaskLinks() {
  return (tree: MdastNode & { tagName?: string }, file: LinkFile) => {
    const walk = (node: MdastNode & { tagName?: string }): void => {
      const position = linkPosition(node)
      if (node.tagName === 'a' && position !== null && file.data.taskLinks instanceof Set && file.data.taskLinks.has(position)) rewrittenLinks.add(node)
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}

function rehypePlugins({ literalHtml, message, inTask, linkHost }: { literalHtml: boolean; message: boolean; inTask: boolean; linkHost: string | undefined }) {
  const plugins = literalHtml ? LITERAL_HTML_REHYPE_PLUGINS : message ? MESSAGE_REHYPE_PLUGINS : inTask ? TASK_REHYPE_PLUGINS : REHYPE_PLUGINS
  if (!linkHost) return plugins
  return [...plugins, [linkForgeReferences, linkHost] satisfies [typeof linkForgeReferences, string]]
}

// Image resolvers capture document-specific state, so they still need distinct keys.
let markdownInstances = 0

/**
 * Memoized per message (Streamdown additionally memoizes per block): during streaming only the
 * message whose `children` string actually grew re-renders — the research doc's one hard rule
 * for markdown in chat threads.
 *
 * `breaks` opts into hard line breaks — set it for chat messages (user and assistant), leave it
 * off for documents and compact previews (see `remarkHardBreaks`).
 *
 * `imageSrc` lets a `document` load images after all: given an image's own `src`, it answers the
 * URL to fetch, or `null` to keep the inert `[Image: …]` text. Without it a document fetches no
 * image (a published snapshot has no live directory to resolve against). The diff's Markdown
 * preview (hearsay-tools/cezarion#1012) passes one that resolves repository paths only. Pass a
 * stable function: the memo compares it by identity.
 *
 * `literalHtml` shows HTML tags as typed instead of parsing the allowed ones.
 *
 * `inlineLinks` names a forge host and lets an `inline` line carry links: web addresses, and each
 * `owner/repo#N` as a link to that host. Never set it inside a button or another link.
 */
export const Markdown = memo(function Markdown({
  children,
  sentAt,
  breaks = false,
  inline = false,
  document = false,
  imageSrc,
  literalHtml = false,
  inlineLinks,
}: {
  children: string
  sentAt?: string | undefined
  breaks?: boolean
  inline?: boolean
  document?: boolean
  imageSrc?: ((src: string) => string | null) | undefined
  literalHtml?: boolean
  inlineLinks?: string | undefined
}) {
  const fileContext = useContext(TaskFileContext)
  const hostId = useHostScope()
  const contextual = useMemo(() => {
    const instance = { instance: ++markdownInstances }
    const resolvedImages = new Set<string>()
    // Images resolve HERE, on the mdast, because Streamdown's harden step blocks every relative
    // `src` before a component could see it (with its own unthemed "Image blocked" pill). The
    // resolved URL is made absolute so harden lets it through; a refused one becomes a URL that
    // can never resolve, so it too reaches the `img` component below, which renders an <img>
    // ONLY for URLs this walk produced and the inert `[Image: …]` text for everything else.
    function documentImages() {
      const walk = (node: MdastNode): void => {
        if (node.type === 'image' && node.url && imageSrc) {
          const resolved = imageSrc(node.url)
          node.url = resolved ? new URL(resolved, window.location.href).href : REFUSED_IMAGE
          if (resolved) resolvedImages.add(node.url)
        }
        node.children?.forEach(walk)
      }
      return walk
    }
    const links = fileContext ? [[taskLinks, { ...fileContext, document, hostId }] satisfies [typeof taskLinks, Parameters<typeof taskLinks>[0]]] : []
    const images = document && imageSrc ? [[documentImages, instance] satisfies [typeof documentImages, typeof instance]] : []
    return {
      key: instance.instance,
      remark: [...(breaks ? HARD_BREAKS : Object.values(defaultRemarkPlugins)), ...links, ...images],
      rehype: rehypePlugins({ literalHtml, message: Boolean(sentAt), inTask: fileContext !== null, linkHost: inlineLinks }),
      components: {
        ...(fileContext || document || sentAt ? { a: ({ href, children, node }: { href?: string | undefined; children?: React.ReactNode; node?: object | undefined }) => {
          const mention = node && mentionCodes.get(node)
          if (sentAt && mention) return <TaskMention code={mention.code} sentAt={sentAt} inlineCode={mention.inlineCode} />
          // A snapshot has no live directory. Relative links cannot silently target the host.
          if (document && !fileContext && !/^(?:https?:|mailto:|#)/i.test(href ?? '')) return <span>{children}</span>
          return <DecisionTaskLink href={href} internal={node !== undefined && rewrittenLinks.has(node)}>{children}</DecisionTaskLink>
        } } : {}),
        ...(document ? { img: ({ src, alt }: { src?: unknown; alt?: string | undefined }) => {
          if (typeof src === 'string' && resolvedImages.has(src)) return <img src={src} alt={alt ?? ''} loading="lazy" />
          return <span className="text-muted-foreground">[Image: {alt || 'embedded image'}]</span>
        } } : {}),
      },
    }
  }, [fileContext, hostId, breaks, document, imageSrc, sentAt, literalHtml, inlineLinks])
  return (
    <Streamdown
      // Streamdown's memo comparator ignores plugins for parsing and custom components.
      // Reset only when those contextual options change, never on a text append.
      key={contextual.key}
      className={inline ? 'thread-markdown thread-markdown-inline' : 'thread-markdown'}
      plugins={STREAMDOWN_PLUGINS}
      shikiTheme={SHIKI_THEME}
      {...defined({
        rehypePlugins: contextual.rehype,
        remarkPlugins: fileContext || (document && imageSrc) ? contextual.remark : breaks ? HARD_BREAKS : undefined,
        allowedElements: inline ? INLINE_ELEMENTS : undefined,
        unwrapDisallowed: inline || undefined,
        components: inline ? (inlineLinks ? LINKED_INLINE_COMPONENTS : INLINE_COMPONENTS) : fileContext || document || sentAt ? contextual.components : undefined,
      })}
      linkSafety={LINK_SAFETY}
      // Copy + language chip on every fence (the deliverable); download is file-manager noise
      // in a chat, and table export dropdowns are R5-territory chrome.
      controls={STREAMDOWN_CONTROLS}
      lineNumbers={false}
    >
      {children}
    </Streamdown>
  )
})
