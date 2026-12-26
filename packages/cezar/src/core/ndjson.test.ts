import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readNdjson } from './ndjson.ts';

describe('readNdjson', () => {
  it('joins split UTF-8, skips blanks and trims only complete lines and the final tail', async () => {
    const bytes = Buffer.from(' \r\n\t"雪 and sun"  \r\n \n 42 \n  "last line" ');
    const stream = Readable.from(Array.from(bytes, byte => Buffer.from([byte])));
    const lines: string[] = [];
    for await (const line of readNdjson(stream)) lines.push(line);
    expect(lines).toEqual(['"雪 and sun"', '42', '"last line"']);
  });

  it('resumes within a chunk after a large split line and keeps the next partial line', async () => {
    const block = 'a'.repeat(16 * 1024);
    const rows = Array.from({ length: 1000 }, (_, i) => String(i));
    const stream = Readable.from(['"', ...Array<string>(64).fill(block), `"\n${rows.join('\n')}\ntr`, 'ue\n']);
    const lines: string[] = [];
    for await (const line of readNdjson(stream)) lines.push(line);
    expect(lines).toEqual([`"${block.repeat(64)}"`, ...rows, 'true']);
  });

  it('closes the source when the consumer stops before EOF', async () => {
    const stream = new PassThrough();
    stream.write('1\n2\n');
    const lines = readNdjson(stream);
    expect((await lines.next()).value).toBe('1');
    await lines.return(undefined);
    expect(stream.destroyed).toBe(true);
  });

  it('propagates a dropped connection instead of flushing a partial line', async () => {
    const stream = new PassThrough();
    stream.write('1\npar');
    const lines = readNdjson(stream);
    expect((await lines.next()).value).toBe('1');
    const pending = lines.next();
    stream.destroy(new Error('connection lost'));
    await expect(pending).rejects.toThrow('connection lost');
  });
});
