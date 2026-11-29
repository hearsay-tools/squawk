import type { WorktreeEntry } from '@open-mercato/cezar-api-client'

/**
 * The diff's expandable-context source over one file read: the text, or null wherever the server
 * cannot honestly serve it (a folder, a binary or too-large file, a path that is gone). A failed
 * read is null too: the gap then stays a static count.
 */
export async function fileTextOf(read: () => Promise<WorktreeEntry>): Promise<string | null> {
  try {
    const entry = await read()
    if (entry.type !== 'file' || entry.binary || entry.tooLarge) return null
    return entry.content ?? null
  } catch {
    return null
  }
}
