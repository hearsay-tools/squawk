/** Split decoded SSE text on double LF. Drain each chunk before the next; discard incomplete blocks at EOF. */
export class SseBlocks {
  #pending = '';
  #trailingLf = false;

  *push(chunk: string): Generator<string> {
    // Only the last LF can start a delimiter across chunks. Keep it out of
    // pending so we never search or flatten an unfinished block again.
    const text = this.#trailingLf ? '\n' + chunk : chunk;
    let start = 0;
    let end: number;
    while ((end = text.indexOf('\n\n', start)) >= 0) {
      yield this.#pending + text.slice(start, end);
      this.#pending = '';
      start = end + 2;
    }
    this.#trailingLf = start < text.length && text.endsWith('\n');
    this.#pending += text.slice(start, this.#trailingLf ? -1 : undefined);
  }
}
