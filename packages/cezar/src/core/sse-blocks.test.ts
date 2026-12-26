import { expect, it } from 'vitest';
import { SseBlocks } from './sse-blocks.ts';

it('emits complete double-LF blocks at every pair of chunk boundaries', () => {
  const text = 'a\nb\n\n\n\n:ping\n\nx\r\n\r\ny\n\ntail\n';
  for (let i = 0; i <= text.length; i++) {
    for (let j = i; j <= text.length; j++) {
      const blocks = new SseBlocks();
      const chunks = [text.slice(0, i), text.slice(i, j), text.slice(j)];
      expect(chunks.flatMap(chunk => [...blocks.push(chunk)])).toEqual(['a\nb', '', ':ping', 'x\r\n\r\ny']);
    }
  }
});
