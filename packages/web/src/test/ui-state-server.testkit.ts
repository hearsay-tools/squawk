import { onTestFinished } from 'vitest'

import { installApiRoutes, jsonResponse, pendingResponse } from './fetch-routes'

const UI_STATE = '/api/v1/workspace/ui-state'

type Method = 'GET' | 'PUT'

/**
 * `GET/PUT /api/v1/workspace/ui-state` over one in-memory file, as the server answers it: a write
 * merges at the top level only, and an answer carries the file as it was when the request arrived.
 * Every other request stays pending. The running test's end removes it.
 */
export function serveUiState(file: Record<string, unknown> = {}) {
  const gates: Partial<Record<Method, Promise<void>>> = {}
  const server = {
    file,
    puts: [] as unknown[],
    reads: 0,
    /** An HTTP status other than 200 makes that method fail. */
    status: { GET: 200, PUT: 200 } as Record<Method, number>,
    /** Keep the answers to `method` back until the returned function runs. */
    hold(method: Method): () => void {
      let open = () => {}
      gates[method] = new Promise<void>((resolve) => { open = resolve })
      return () => {
        delete gates[method]
        open()
      }
    },
  }
  const answer = async (method: Method) => {
    const status = server.status[method]
    const body = status === 200 ? server.file : { error: 'The settings file is not available' }
    await gates[method]
    return jsonResponse(body, status)
  }
  const { restore } = installApiRoutes([
    {
      method: 'GET',
      path: UI_STATE,
      respond: () => {
        server.reads += 1
        return answer('GET')
      },
    },
    {
      method: 'PUT',
      path: UI_STATE,
      respond: ({ body }) => {
        server.puts.push(body)
        if (server.status.PUT === 200) server.file = { ...server.file, ...(body as Record<string, unknown>) }
        return answer('PUT')
      },
    },
  ], { unmatched: pendingResponse })
  onTestFinished(restore)
  return server
}
