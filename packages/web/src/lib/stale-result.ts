import { ApiError, formatApiError } from '@/api/client'

/** The server refused an action because the task is past the result that the user acted on. */
export function isStaleResult(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'stale_result'
}

/** Why each task was left out, one line for each. */
export const skippedLines = (skipped: readonly { title: string; reason: string }[]): string[] =>
  skipped.map(({ title, reason }) => `${title}: ${reason}`)

/** Names the task in a refusal of an older result, for a place that shows the bare message. */
export async function namingStaleTask<T>(title: string, request: Promise<T>): Promise<T> {
  try {
    return await request
  } catch (error) {
    if (!(error instanceof ApiError) || !isStaleResult(error)) throw error
    throw new ApiError(error.status, `${title}: ${formatApiError(error)}`, { code: error.code })
  }
}
