/**
 * Async line iterator over a readable stream of UTF-8 NDJSON — one trimmed,
 * non-empty line per yield. Shared by every stdout/stdin-JSONL runner
 * (the claude CLI's stream-json and codex app-server's JSON-RPC transport).
 */
export async function* readNdjson(stream: NodeJS.ReadableStream): AsyncGenerator<string> {
  stream.setEncoding('utf8');
  // Search only new text. A runner can send one image across hundreds of chunks.
  const fragments: string[] = [];
  for await (const chunk of stream as AsyncIterable<string>) {
    let start = 0;
    let end: number;
    while ((end = chunk.indexOf('\n', start)) >= 0) {
      let line = chunk.slice(start, end);
      if (fragments.length) {
        fragments.push(line);
        line = fragments.join('');
        fragments.length = 0;
      }
      start = end + 1;
      line = line.trim();
      if (line) yield line;
    }
    if (start < chunk.length) fragments.push(chunk.slice(start));
  }
  const tail = fragments.join('').trim();
  fragments.length = 0;
  if (tail) yield tail;
}
