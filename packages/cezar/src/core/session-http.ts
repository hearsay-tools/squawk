import { isLoopbackSessionUrl } from './session-transport.ts';

/** Max JSON response body read from the local session listener (3 MiB). */
export const SESSION_RESPONSE_BYTES = 3_145_728;

/** 43-character base64url bearer token minted by `CredentialRegistry.issue`. */
export const SESSION_BEARER_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Validate the 43-char session bearer token from env or headers. */
export function sessionBearerToken(value: string | undefined): string {
  if (!value || !SESSION_BEARER_TOKEN_RE.test(value)) {
    throw new Error('Invalid session bearer token');
  }
  return value;
}

/**
 * Parse the session controller's loopback origin from a session endpoint URL (either the bare
 * origin `http://127.0.0.1:<port>`, `/api/v1`, or `/api/v1/delegation`).
 */
export function sessionEndpoint(value: string | undefined): URL {
  if (!value) throw new Error('Session endpoint absent');
  if (!isLoopbackSessionUrl(value)) throw new Error('Invalid session endpoint');
  const url = new URL(value);
  if (url.pathname !== '/' && url.pathname !== '/api/v1' && url.pathname !== '/api/v1/delegation') {
    throw new Error('Invalid session endpoint');
  }
  return new URL(url.origin);
}

/** Accept exactly the legacy `/api/v1/delegation` endpoint format minted by this installation's private listener. */
export function delegationEndpoint(value: string | undefined): URL {
  if (!value) throw new Error('Delegation endpoint absent');
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || Number(url.port) < 1 ||
    url.username || url.password || url.search || url.hash || url.pathname !== '/api/v1/delegation') {
    throw new Error('Invalid delegation endpoint');
  }
  return url;
}

/** Read a bounded UTF-8 JSON body from a `fetch` `Response` without buffering past `maxBytes`. */
export async function boundedJson(response: Response, maxBytes = SESSION_RESPONSE_BYTES): Promise<unknown> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw new Error('Response too large');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Empty response');
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('Response too large');
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
}
