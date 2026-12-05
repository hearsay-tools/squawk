import { productEnv } from '../core/product-env.ts';
import { boundedText, sessionBearerToken, sessionEndpoint } from '../core/session-http.ts';
import { commandText } from '../home/command.ts';
/**
 * The loopback HTTP half of `cez task` (#504, spec 2026-09-24-cez-task-cli): plain `fetch`
 * against the cockpit's own `/api/v1/p/:projectId` routes, with request deadlines.
 *
 * No credential is read, sent or printed: the cockpit's origin guard (#426) admits a loopback
 * `Host` with no `Origin`, which is exactly what `fetch` sends.
 */

const RESPONSE_BYTES = 3_145_728;
export const REQUEST_TIMEOUT_MS = 45_000;

/** Every failure carries its exit code and the JSON body the CLI prints. */
export class TaskCliError extends Error {
  constructor(
    readonly exitCode: number,
    readonly body: Record<string, unknown>,
    /** True only for transient transport/read failures that callers may retry with backoff. */
    readonly retryable: boolean = false,
  ) {
    super(typeof body.error === 'string' ? body.error : commandText('cez task: the request failed'));
  }
}

export type FetchFn = typeof fetch;

export interface Cockpit {
  /** `http://127.0.0.1:<port>` — no trailing slash. */
  origin: string;
  projectId: string;
  /** `${origin}/api/v1/p/${projectId}` for operators, or `${origin}/api/v1` for task sessions. */
  api: string;
  /** Optional fetch implementation (defaults to `globalThis.fetch`). */
  fetch?: FetchFn | undefined;
  /** Session bearer token for authenticated task-actor requests on `CoreSessionController`. */
  bearerToken?: string | undefined;
  /** Caller actor kind (`'operator'` when omitted). */
  actor?: 'operator' | 'task' | undefined;
}

export function cockpitForProject(origin: string, projectId: string, fetchImpl?: FetchFn): Cockpit {
  return {
    origin,
    projectId,
    api: `${origin}/api/v1/p/${encodeURIComponent(projectId)}`,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };
}

export function cockpitForSession(
  apiOrigin: string,
  bearerToken: string,
  projectId = 'default',
  fetchImpl?: FetchFn,
  cockpitOrigin?: string,
): Cockpit {
  return {
    origin: cockpitOrigin ?? apiOrigin,
    projectId,
    api: `${apiOrigin}/api/v1`,
    bearerToken,
    actor: 'task',
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  };
}

function parseOptionalOrigin(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

/** True when `env` carries both a valid loopback session endpoint and a valid 43-char session bearer token. */
export function hasTaskSessionCredential(env: NodeJS.ProcessEnv = process.env): boolean {
  const url = productEnv('DELEGATION_URL', env);
  const token = productEnv('DELEGATION_TOKEN', env);
  if (!url || !token) return false;
  try {
    sessionEndpoint(url);
    sessionBearerToken(token);
    return true;
  } catch {
    return false;
  }
}

/** Bind strictly to the private session controller + bearer token; fail closed without a valid token. */
export function resolveSessionCockpit(env: NodeJS.ProcessEnv, fetchImpl?: FetchFn): Cockpit {
  let apiOrigin: string;
  let token: string;
  try {
    apiOrigin = sessionEndpoint(productEnv('DELEGATION_URL', env)).origin;
    token = sessionBearerToken(productEnv('DELEGATION_TOKEN', env));
  } catch (error) {
    throw new TaskCliError(2, {
      code: 'unauthenticated',
      error: error instanceof Error ? error.message : 'Task session credential is missing or invalid',
    });
  }
  const projectId = productEnv('PROJECT_ID', env)?.trim() || 'default';
  const cockpitOrigin = parseOptionalOrigin(productEnv('COCKPIT_URL', env));
  return cockpitForSession(apiOrigin, token, projectId, fetchImpl, cockpitOrigin);
}

export function threadUrl(cockpit: Cockpit, runId: string): string {
  return `${cockpit.origin}/p/${encodeURIComponent(cockpit.projectId)}/tasks/${encodeURIComponent(runId)}`;
}

/** Reachable for every known run, including one without seeded handoff contents. */
export function handoffUrl(cockpit: Cockpit, runId: string): string {
  return `${cockpit.origin}/api/v1/p/${encodeURIComponent(cockpit.projectId)}/runs/${encodeURIComponent(runId)}/handoff`;
}

export interface HttpResult { status: number; data: unknown }

export interface FetchJsonInit {
  method?: string | undefined;
  body?: unknown;
  timeoutMs?: number | undefined;
  responseLimitBytes?: number | undefined;
  signal?: AbortSignal | undefined;
  fetch?: FetchFn | undefined;
  bearerToken?: string | undefined;
}

/** One request to an absolute URL. JSON bodies are parsed; anything else comes back as text. */
export async function fetchJson(url: string, init: FetchJsonInit = {}): Promise<HttpResult> {
  const fetchImpl = init.fetch ?? globalThis.fetch;
  let response: Response;
  let text: string;
  const timeoutController = new AbortController();
  const timeoutHandle = setTimeout(
    () => timeoutController.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    init.timeoutMs ?? REQUEST_TIMEOUT_MS,
  );
  try {
    const headers: Record<string, string> = {
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(init.bearerToken ? { authorization: `Bearer ${init.bearerToken}` } : {}),
    };
    response = await fetchImpl(url, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      redirect: 'error',
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: init.signal
        ? AbortSignal.any([timeoutController.signal, init.signal])
        : timeoutController.signal,
    });
    text = await boundedText(response, response.ok ? (init.responseLimitBytes ?? RESPONSE_BYTES) : RESPONSE_BYTES);
  } catch (error) {
    throw new TaskCliError(2, { code: 'unavailable', error: `cockpit request failed: ${error instanceof Error ? error.message : String(error)}` }, true);
  } finally {
    clearTimeout(timeoutHandle);
  }
  const json = (response.headers.get('content-type') ?? '').includes('application/json');
  if (!json) return { status: response.status, data: text };
  try {
    return { status: response.status, data: JSON.parse(text) as unknown };
  } catch {
    throw new TaskCliError(2, { code: 'unavailable', error: 'cockpit returned invalid JSON' });
  }
}

/** A project-scoped route: `path` starts with `/`, relative to `/api/v1/p/:projectId`. */
export function request(cockpit: Cockpit, path: string, init: FetchJsonInit = {}): Promise<HttpResult> {
  // GET /runs (`list --full`) and GET /run-summaries (#817) are unpaginated full histories. Even
  // 32 valid 100k-character tasks exceed the ordinary cap on /runs, and summaries grow with run
  // count. Match the cockpit's list read rather than making list/wait fail as history grows;
  // retain deadlines, error-body caps and every other route's cap.
  const listPath = path.split('?', 1)[0];
  const fullRunList = (listPath === '/runs' || listPath === '/run-summaries') && (init.method ?? (init.body === undefined ? 'GET' : 'POST')) === 'GET';
  return fetchJson(`${cockpit.api}${path}`, {
    ...init,
    fetch: init.fetch ?? cockpit.fetch,
    bearerToken: init.bearerToken ?? cockpit.bearerToken,
    ...(fullRunList ? { responseLimitBytes: Infinity } : {}),
  });
}

/** The cockpit said no: pass its `{ code?, error, hint? }` through verbatim, exit 2. */
export function refuse(result: HttpResult): never {
  const payload = result.data && typeof result.data === 'object' ? (result.data as { code?: unknown; error?: unknown; hint?: unknown }) : undefined;
  const code = typeof payload?.code === 'string' && payload.code ? payload.code : 'refused';
  const error = typeof payload?.error === 'string' ? payload.error : `cockpit answered HTTP ${result.status}`;
  const hint = typeof payload?.hint === 'string' ? payload.hint : undefined;
  throw new TaskCliError(2, { code, status: result.status, error, ...(hint ? { hint } : {}) });
}

/** A response the contract does not describe is a cockpit problem, not a caller problem. */
export function invalidResponse(what: string): never {
  throw new TaskCliError(2, { code: 'unavailable', error: `cockpit returned an unexpected ${what} response` });
}
