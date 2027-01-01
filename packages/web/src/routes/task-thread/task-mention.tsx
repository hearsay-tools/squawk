import { parseSquawkCode } from '@open-mercato/cezar-api-client/contract/run-limits'
import type { SquawkLookupResponse } from '@open-mercato/cezar-api-client/contract/runs'
import { useQuery } from '@tanstack/react-query'
import { useContext } from 'react'

import { lookupSquawkCodes } from '@/api/client'
import { useHostScope } from '@/api/project-scope-context'
import { hostScopedKey } from '@/api/query-keys'
import { projectAddress, type ProjectAddress } from '@/api/run-address'
import { SquawkCode } from '@/components/squawk-code'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Link } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { TaskFileContext } from './file-links'

interface TreeNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  value?: string
  children?: TreeNode[]
}

export interface TaskMentionMeta {
  code: string
  inlineCode?: boolean
}

// Only nodes made here, after sanitization, can resolve a code. Never treat a link
// supplied by Markdown as a trusted task link, even when its label looks like one.
export const mentionCodes = new WeakMap<object, TaskMentionMeta>()
function splitMentions(node: TreeNode): TreeNode[] {
  const text = node.value ?? ''
  const parts: TreeNode[] = []
  let start = 0
  for (const match of text.matchAll(/(?<![^\s([{"'“‘«‹—–])@\d{4,}(?:\.\d+)*(?=$|[\s)\]}"'”’»›!?,;:—–…]|\.(?![\p{L}\p{N}_/]))/gu)) {
    const code = parseSquawkCode(match[0])
    if (!code) continue
    if (match.index > start) parts.push({ type: 'text', value: text.slice(start, match.index) })
    const link = { type: 'element', tagName: 'a', properties: {}, children: [{ type: 'text', value: match[0] }] }
    mentionCodes.set(link, { code })
    parts.push(link)
    start = match.index + match[0].length
  }
  if (start === 0) return [node]
  if (start < text.length) parts.push({ type: 'text', value: text.slice(start) })
  return parts
}

/** Agents often wrap a standalone mention in backticks (`@0814`); keep commands and fenced blocks as code. */
function inlineCodeMention(node: TreeNode): TreeNode | null {
  if (node.type !== 'element' || node.tagName !== 'code' || node.children?.length !== 1) return null
  const only = node.children[0]
  if (only?.type !== 'text' || !only.value?.startsWith('@')) return null
  const code = parseSquawkCode(only.value)
  if (!code) return null
  const link = { type: 'element', tagName: 'a', properties: {}, children: [{ type: 'text', value: only.value }] }
  mentionCodes.set(link, { code, inlineCode: true })
  return link
}

export function markTaskMentions() {
  const walk = (node: TreeNode): void => {
    if (!node.children || ['code', 'pre', 'a', 'kbd', 'samp'].includes(node.tagName ?? '')) return
    node.children = node.children.flatMap(child => {
      if (child.type === 'text' && child.value?.includes('@')) return splitMentions(child)
      const inlineMention = inlineCodeMention(child)
      if (inlineMention) return [inlineMention]
      walk(child)
      return [child]
    })
  }
  return walk
}

type Result = SquawkLookupResponse[number]
type Batch = { codes: Set<string>; results: Promise<Map<string, Result>> }
const pending = new Map<string, Batch>()

// Each code gets its own cache entry, but all messages mounted together share a request.
async function lookup(address: ProjectAddress, code: string) {
  const key = address.hostId ? `${address.hostId}:${address.projectId}` : address.projectId
  let batch = pending.get(key)
  if (!batch) {
    const codes = new Set<string>()
    const results = Promise.resolve().then(async () => {
      if (pending.get(key)?.codes === codes) pending.delete(key)
      const rows = await lookupSquawkCodes(address, [...codes])
      return new Map(rows.map(row => [row.squawkCode, row]))
    })
    batch = { codes, results }
    pending.set(key, batch)
  }
  batch.codes.add(code)
  if (batch.codes.size >= 100) pending.delete(key)
  return (await batch.results).get(code) ?? null
}

export function TaskMention({ code, sentAt, inlineCode = false }: { code: string; sentAt: string; inlineCode?: boolean | undefined }) {
  const projectId = useContext(TaskFileContext)?.projectId
  const hostId = useHostScope()
  const address = projectAddress({ projectId, hostId })
  const { data } = useQuery({
    queryKey: hostScopedKey(hostId, [address.projectId, 'runs', 'squawk', code]),
    queryFn: () => lookup(address, code),
    retry: false,
  })
  if (!data || !(Date.parse(data.squawkCodeAssignedAt) <= Date.parse(sentAt))) {
    return inlineCode ? <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-sm" data-streamdown="inline-code">@{code}</code> : <>@{code}</>
  }
  const badge = <SquawkCode code={code} mention />
  const deleted = 'deleted' in data
  const path = `/tasks/${encodeURIComponent(deleted ? '' : data.id)}`
  return (
    <TooltipProvider><Tooltip>
      <TooltipTrigger asChild>
        {deleted ? <span tabIndex={0} className="cursor-help line-through">{badge}</span> : (
          <Link className="rounded-sm focus-visible:outline-2 active:opacity-70" to={projectId ? `/p/${encodeURIComponent(projectId)}${path}` : path}>
            {badge}
          </Link>
        )}
      </TooltipTrigger>
      <TooltipContent sideOffset={5} className="max-w-[min(22rem,90vw)] [overflow-wrap:anywhere]">
        {deleted ? 'Task deleted' : <>{runTitle(data)} · {data.status}{data.archived && ' · Archived'}</>}
      </TooltipContent>
    </Tooltip></TooltipProvider>
  )
}
