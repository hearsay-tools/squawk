import { createHash } from 'node:crypto';
import { createWriteStream, rmSync, type WriteStream } from 'node:fs';
import { isAbsolute } from 'node:path';
import { productEnv } from '../core/product-env.ts';

/** Each trace file holds at most this many bytes; then the trace switches to the other file. */
export const LIVE_TRACE_FILE_BYTES = 10 * 1024 * 1024;
const PREVIEW_CHARS = 200;

export type LiveTraceEvent =
  | 'attach'
  | 'snapshot-start'
  | 'snapshot-sent'
  | 'snapshot-failed'
  | 'snapshot-discarded'
  | 'publish'
  | 'detach';

export interface LiveTraceFields {
  client?: number;
  data?: unknown;
  /** The clients a publish reached at once, and those that held it behind a pending snapshot. */
  sent?: number[];
  held?: number[];
  /** Publishes released right after this snapshot. */
  released?: number;
}

/** The hub's opt-in record of what it did per topic, in order. */
export interface LiveTrace {
  record(event: LiveTraceEvent, topic: string, fields?: LiveTraceFields): void;
  close(): Promise<void>;
}

/** The two files a trace writes, in turn. A reader merges both and orders lines by `seq`. */
export function liveTraceFiles(path: string): [string, string] {
  return [path, `${path}.1`];
}

function digest(data: unknown): { sha256: string; bytes: number; preview: string } {
  const text = JSON.stringify(data) ?? 'undefined';
  return {
    sha256: createHash('sha256').update(text).digest('hex').slice(0, 16),
    bytes: Buffer.byteLength(text),
    preview: text.slice(0, PREVIEW_CHARS),
  };
}

/**
 * The trace `HSQ_LIVE_TRACE` (`CEZ_LIVE_TRACE` fallback) asks for, or `undefined` when it is
 * unset. The value is an absolute file path. Lines go through one buffered write stream, so a
 * publish never waits for the disk. Each boot starts the files empty. When one file reaches
 * `fileBytes`, the trace continues in the other file and empties it first, so the trace keeps
 * the newest events in at most twice that size. It switches back to a file only after that
 * file's earlier stream closed; until then it keeps writing the current file up to twice the
 * limit, and then drops lines and records how many it dropped. A relative path or a write error logs one
 * warning and stops the trace; the hub works the same without it.
 */
export function createLiveTrace(
  env: NodeJS.ProcessEnv = process.env,
  warn: (message: string) => void = (message) => console.warn(message),
  fileBytes = LIVE_TRACE_FILE_BYTES,
): LiveTrace | undefined {
  const path = productEnv('LIVE_TRACE', env)?.trim();
  if (!path) return undefined;
  if (!isAbsolute(path)) {
    warn(`squawk: HSQ_LIVE_TRACE must be an absolute file path, got "${path}"; the live-topic trace is off`);
    return undefined;
  }
  const files = liveTraceFiles(path);
  let stopped = false;
  let seq = 0;
  let current: 0 | 1 = 0;
  let written = 0;
  const streams: [WriteStream | undefined, WriteStream | undefined] = [undefined, undefined];
  const ending: Promise<void>[] = [];
  const end = (stream: WriteStream) => { ending.push(new Promise((resolve) => { stream.end(() => resolve()); })); };
  const open = (file: string): WriteStream => {
    const stream = createWriteStream(file, { flags: 'w' });
    stream.on('error', (error) => {
      if (stopped) return;
      stopped = true;
      warn(`squawk: the live-topic trace stopped: ${error.message}`);
    });
    return stream;
  };
  // The second file belongs to an earlier boot: its `seq` numbers would mix with this boot's.
  try {
    rmSync(files[1], { force: true });
  } catch (error) {
    warn(`squawk: the live-topic trace is off: ${(error as Error).message}`);
    return undefined;
  }
  let stream = open(files[current]);
  streams[current] = stream;
  let dropped = 0;
  const write = (entry: Record<string, unknown>): void => {
    const line = `${JSON.stringify(entry)}\n`;
    stream.write(line);
    written += Buffer.byteLength(line);
  };
  /** Lines dropped while a switch waited are counted in one `dropped` line, so a gap is never silent. */
  const flushDropped = (): void => {
    if (!dropped) return;
    seq += 1;
    write({ seq, at: new Date().toISOString(), event: 'dropped', count: dropped });
    dropped = 0;
  };
  return {
    record(event, topic, { data, ...fields } = {}) {
      if (stopped) return;
      const body = { at: new Date().toISOString(), event, topic, ...fields, ...(data === undefined ? {} : { data: digest(data) }) };
      const bytes = Buffer.byteLength(`${JSON.stringify({ seq: seq + 1, ...body })}\n`);
      const next = current === 0 ? 1 : 0;
      if (written > 0 && written + bytes > fileBytes) {
        if (streams[next]?.closed ?? true) {
          end(stream);
          current = next;
          stream = open(files[current]);
          streams[current] = stream;
          written = 0;
        } else if (written + bytes > 2 * fileBytes) {
          // The other file's stream has not closed yet (a burst): keep the file bounded. A dropped
          // event takes no `seq`, so the count line sits right before the next written event.
          dropped += 1;
          return;
        }
      }
      flushDropped();
      seq += 1;
      write({ seq, ...body });
    },
    close() {
      flushDropped();
      stopped = true;
      end(stream);
      return Promise.all(ending).then(() => undefined);
    },
  };
}
