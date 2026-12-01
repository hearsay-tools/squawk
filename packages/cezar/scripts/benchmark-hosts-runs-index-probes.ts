/**
 * Isolated HTTP client, SSE summary stream helper, and 1 ms server event-loop heartbeat probe for
 * `benchmark-hosts-runs-index.ts` (`hearsay-tools/squawk#4541`).
 */
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

export interface IsolatedHttpResult {
  status: number;
  elapsedMs: number;
  bytes: number;
  runsCount?: number | undefined;
}

export interface IsolatedHttpClient {
  get(url: string, options?: { countRuns?: boolean }): Promise<IsolatedHttpResult>;
  close(): void;
}

export async function openSummarySseClient(origin: string): Promise<{
  waitForEvent: (eventName: string, count?: number, timeoutMs?: number) => Promise<number>;
  waitForMatch: (eventName: string, predicate: (data: string) => boolean, timeoutMs?: number) => Promise<number>;
  close: () => void;
}> {
  const abort = new AbortController();
  const res = await fetch(`${origin}/api/v1/workspace/events?runs=summary`, {
    headers: { accept: 'text/event-stream' },
    signal: abort.signal,
  });
  if (!res.ok || !res.body) throw new Error(`GET /api/v1/workspace/events?runs=summary failed: ${res.status}`);
  const counts = new Map<string, number>();
  const waiters: Array<{
    eventName: string;
    target?: number;
    predicate?: (data: string) => boolean;
    resolve: (t: number) => void;
  }> = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let currentEvent = '';
  let dataLines: string[] = [];

  const pump = async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        buf += decoder.decode(next.value, { stream: true });
        for (;;) {
          const nl = buf.indexOf('\n');
          if (nl === -1) break;
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line.length === 0) {
            if (currentEvent) {
              const nextCount = (counts.get(currentEvent) ?? 0) + 1;
              counts.set(currentEvent, nextCount);
              const payload = dataLines.join('\n');
              const now = performance.now();
              for (let i = waiters.length - 1; i >= 0; i -= 1) {
                const w = waiters[i]!;
                if (w.eventName !== currentEvent) continue;
                const matched = w.predicate ? w.predicate(payload) : nextCount >= (w.target ?? 1);
                if (matched) {
                  waiters.splice(i, 1);
                  w.resolve(now);
                }
              }
            }
            currentEvent = '';
            dataLines = [];
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
    } catch {
      // Closed on teardown.
    } finally {
      reader.releaseLock();
    }
  };
  void pump();

  const registerWaiter = (
    spec: { eventName: string; target?: number; predicate?: (data: string) => boolean },
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<number> => new Promise<number>((resolve, reject) => {
    const entry = {
      ...spec,
      resolve: (t: number) => { clearTimeout(timer); resolve(t); },
    };
    const timer = setTimeout(() => {
      const idx = waiters.indexOf(entry);
      if (idx >= 0) waiters.splice(idx, 1);
      reject(new Error(timeoutMessage));
    }, timeoutMs);
    timer.unref();
    waiters.push(entry);
  });

  const waitForEvent = (eventName: string, count = 1, timeoutMs = 15_000): Promise<number> =>
    registerWaiter(
      { eventName, target: (counts.get(eventName) ?? 0) + count },
      timeoutMs,
      `Timed out waiting for ${count} ${eventName} event(s)`,
    );
  const waitForMatch = (
    eventName: string,
    predicate: (data: string) => boolean,
    timeoutMs = 20_000,
  ): Promise<number> =>
    registerWaiter({ eventName, predicate }, timeoutMs, `Timed out waiting for matching ${eventName} event`);
  try {
    await waitForEvent('ready', 1, 5_000);
  } catch (err) {
    abort.abort();
    throw err;
  }
  return { waitForEvent, waitForMatch, close: () => { abort.abort(); } };
}

/**
 * Persistent child-process HTTP reader so the heartbeat probe on the main server process measures
 * only the main server's event-loop block (never client-side `fetch`/body decoding).
 */
export function createIsolatedHttpClient(): IsolatedHttpClient {
  const script = `
    import { createInterface } from 'node:readline';
    import { performance } from 'node:perf_hooks';
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      try {
        const req = JSON.parse(line);
        const t0 = performance.now();
        const res = await fetch(req.url);
        const buf = Buffer.from(await res.arrayBuffer());
        const elapsedMs = performance.now() - t0;
        let runsCount;
        if (req.countRuns && res.ok) {
          const parsed = JSON.parse(buf.toString('utf8'));
          runsCount = Array.isArray(parsed.runs) ? parsed.runs.length : -1;
        }
        process.stdout.write(JSON.stringify({ status: res.status, elapsedMs, bytes: buf.byteLength, runsCount }) + '\\n');
      } catch (err) {
        process.stdout.write(JSON.stringify({ error: String(err) }) + '\\n');
      }
    }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buf = '';
  let terminalError: Error | undefined;
  const pending: Array<{ resolve: (result: IsolatedHttpResult) => void; reject: (err: Error) => void }> = [];
  const failAllPending = (reason: string) => {
    if (!terminalError) terminalError = new Error(reason);
    while (pending.length > 0) {
      pending.shift()!.reject(terminalError);
    }
  };
  child.on('error', (err) => failAllPending(`Isolated HTTP client error: ${err.message}`));
  child.on('exit', (code, signal) => failAllPending(`Isolated HTTP client exited (code=${code}, signal=${signal})`));
  child.stdin.on('error', (err) => failAllPending(`Isolated HTTP client stdin error: ${err.message}`));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl === -1) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const entry = pending.shift();
      if (!entry) continue;
      const parsed = JSON.parse(line) as IsolatedHttpResult & { error?: string };
      if (parsed.error) entry.reject(new Error(`Isolated HTTP client fetch failed: ${parsed.error}`));
      else entry.resolve(parsed);
    }
  });
  return {
    get(url: string, options?: { countRuns?: boolean }) {
      return new Promise((resolve, reject) => {
        if (terminalError || child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed) {
          reject(
            terminalError
            ?? new Error(`Isolated HTTP client exited early (code=${child.exitCode}, signal=${child.signalCode})`),
          );
          return;
        }
        pending.push({ resolve, reject });
        child.stdin.write(`${JSON.stringify({ url, countRuns: Boolean(options?.countRuns) })}\n`, (err) => {
          if (err) failAllPending(`Isolated HTTP client stdin write failed: ${err.message}`);
        });
      });
    },
    close() {
      failAllPending('Isolated HTTP client closed');
      child.stdin.end();
      child.kill();
    },
  };
}

/**
 * Measures the longest synchronous block of the main server's event loop using a 1 ms `setInterval`
 * heartbeat (unlike `monitorEventLoopDelay`, which can miss a synchronous HTTP `onread` stall on
 * the first wake after `reset()`).
 */
export function createEventLoopProbe(): { start(): Promise<void>; stopMs(): Promise<number> } {
  let maxBlockMs = 0;
  let lastTick = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  return {
    async start() {
      maxBlockMs = 0;
      lastTick = performance.now();
      timer = setInterval(() => {
        const now = performance.now();
        const lagMs = Math.max(0, now - lastTick - 1);
        if (lagMs > maxBlockMs) maxBlockMs = lagMs;
        lastTick = now;
      }, 1);
      timer.unref();
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      maxBlockMs = 0;
      lastTick = performance.now();
    },
    async stopMs() {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      return maxBlockMs;
    },
  };
}
