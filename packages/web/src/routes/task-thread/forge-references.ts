interface TreeNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  value?: string
  children?: TreeNode[]
}

/** `owner/repo#N`, not as a part of a longer path, address or word. */
const REFERENCE = /(?<![\w./#@-])([\w.-]+)\/([\w.-]+)#([1-9]\d{0,9})(?!\w)/g
const DOTS = /^\.+$/

function splitReferences(node: TreeNode, host: string): TreeNode[] {
  const text = node.value ?? ''
  const parts: TreeNode[] = []
  let start = 0
  for (const match of text.matchAll(REFERENCE)) {
    const [label, owner, repo, number] = match as unknown as [string, string, string, string]
    if (DOTS.test(owner) || DOTS.test(repo)) continue
    if (match.index > start) parts.push({ type: 'text', value: text.slice(start, match.index) })
    // The forge sends an issue address to the pull request when the number is one.
    const href = `https://${host}/${owner}/${repo}/issues/${number}`
    parts.push({ type: 'element', tagName: 'a', properties: { href }, children: [{ type: 'text', value: label }] })
    start = match.index + label.length
  }
  if (start === 0) return [node]
  if (start < text.length) parts.push({ type: 'text', value: text.slice(start) })
  return parts
}

/** Make each `owner/repo#N` in plain text a link to `host`. Runs after sanitization. */
export function linkForgeReferences(host: string) {
  const walk = (node: TreeNode): void => {
    if (!node.children || ['code', 'pre', 'a'].includes(node.tagName ?? '')) return
    node.children = node.children.flatMap((child) => {
      if (child.type === 'text' && child.value?.includes('#')) return splitReferences(child, host)
      walk(child)
      return [child]
    })
  }
  return walk
}
