/**
 * Requests to one public registry (spec 2026-12-25-plugin-marketplace § Discovery). Each source has
 * its own client: 4 requests at a time, 5 seconds for each, a size limit for each reply, and a
 * pause after a rate-limit reply. The pause stops this source only.
 */

const MAX_CONCURRENT = 4;
export const REQUEST_TIMEOUT_MS = 5_000;
export const RATE_LIMIT_PAUSE_MS = 60_000;
/** A longer wait in a reply is a broken header: GitHub and npm reset their limits within an hour. */
const MAX_PAUSE_MS = 24 * 60 * 60_000;

export interface SourceRequest {
  readonly maxBytes: number;
  readonly method?: 'GET' | 'HEAD';
  readonly headers?: Readonly<Record<string, string>>;
  /** Ahead of the waiting requests: a search a person waits for goes before details. */
  readonly first?: boolean;
}

export interface SourceReply {
  readonly status: number;
  readonly body: string;
  readonly etag: string | null;
}

/** No usable reply: no connection, a timeout, a reply over the limit, a status nobody expects. */
export class SourceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SourceError';
  }
}

export interface SourceClientOptions {
  readonly now?: (() => number) | undefined;
  readonly timeoutMs?: number | undefined;
}

export class SourceClient {
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly active = new Set<AbortController>();
  private readonly waiting: Array<() => void> = [];
  private permits = MAX_CONCURRENT;
  private until = 0;
  private closed = false;

  constructor(options: SourceClientOptions = {}) {
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** The end of the pause in epoch milliseconds, or undefined when none holds. */
  pausedUntil(): number | undefined {
    return this.until > this.now() ? this.until : undefined;
  }

  /** One request. Throws `SourceError` for a rate-limit reply, during a pause and for no usable reply. */
  async request(url: string, request: SourceRequest): Promise<SourceReply> {
    await this.admit(request.first ?? false);
    try {
      // A pause or a close can arrive while the request waits for its turn.
      if (this.closed) throw new SourceError('the marketplace is closed');
      if (this.pausedUntil() !== undefined) throw new SourceError('the source is rate-limited');
      return await this.send(url, request);
    } finally {
      this.release();
    }
  }

  /** Stop every running request and refuse later ones. */
  close(): void {
    this.closed = true;
    for (const controller of this.active) controller.abort();
  }

  private async send(url: string, { maxBytes, method = 'GET', headers }: SourceRequest): Promise<SourceReply> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    this.active.add(controller);
    try {
      const response = await fetch(url, {
        method, redirect: 'error', signal: controller.signal,
        headers: { 'user-agent': 'squawk', ...headers },
      });
      // The pause starts before the body, which can be too large, late or cut off.
      if (isRateLimit(response)) this.pause(response);
      const body = await boundedText(response, maxBytes);
      if (response.status === 403 && /rate.?limit/i.test(body)) this.pause(response);
      return { status: response.status, body, etag: response.headers.get('etag') };
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError('the source did not answer', { cause: error });
    } finally {
      clearTimeout(timer);
      this.active.delete(controller);
      // Ends a reply whose body nobody read.
      controller.abort();
    }
  }

  private pause({ headers }: Response): never {
    this.until = Math.max(this.until, pauseEnd(headers, this.now()));
    throw new SourceError('the source is rate-limited');
  }

  private async admit(first: boolean): Promise<void> {
    if (this.permits > 0) {
      this.permits -= 1;
      return;
    }
    await new Promise<void>(resolve => {
      if (first) this.waiting.unshift(resolve);
      else this.waiting.push(resolve);
    });
  }

  /** A permit goes straight to the next waiting request, so none can overtake it. */
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.permits += 1;
  }
}

async function boundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new SourceError(`the reply is over ${maxBytes} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** GitHub sends `x-ratelimit-*` with every reply, so only a used-up limit counts on a 403. */
function isRateLimit({ status, headers }: Response): boolean {
  return status === 429 || (status === 403 && (headers.has('retry-after') || headers.get('x-ratelimit-remaining') === '0'));
}

function pauseEnd(headers: Headers, now: number): number {
  const retryAfter = headers.get('retry-after') ?? '';
  const reset = headers.get('x-ratelimit-reset') ?? '';
  const named = [
    /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter),
    /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN,
  ].find(end => end > now);
  return Math.min(named ?? now + RATE_LIMIT_PAUSE_MS, now + MAX_PAUSE_MS);
}
