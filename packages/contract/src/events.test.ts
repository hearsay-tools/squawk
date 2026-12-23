import { describe, expect, it } from 'vitest';
import { cockpitNoteEventSchema, cockpitNotePayloadSchema } from './events.ts';

describe('cockpitNotePayloadSchema and cockpitNoteEventSchema', () => {
  it('allows LF line breaks in detail while keeping text and icon single-line', () => {
    const payload = {
      text: 'Handed off to the pager',
      detail: 'First line\nSecond line\n\nFourth line',
      tone: 'dim' as const,
      icon: 'send',
      iconSlot: 'handoff',
      showClock: true,
    };
    expect(cockpitNotePayloadSchema.parse(payload)).toEqual(payload);
    const ts = new Date(0).toISOString();
    expect(cockpitNoteEventSchema.parse({ type: 'cockpit.note', seq: 1, ts, ...payload, evidence: { secret: true } }))
      .toEqual({ type: 'cockpit.note', seq: 1, ts, ...payload });
  });

  it('rejects CR, other control chars, line/paragraph separators, untrimmed detail, and >2000 code points', () => {
    for (const detail of [
      'a\r\nb',
      'a\rb',
      'a\tb',
      'a\x00b',
      'a\u2028b',
      'a\u2029b',
      '\nleading',
      'trailing\n',
      '   ',
      '\n\n',
      'x'.repeat(2001),
    ]) {
      expect(cockpitNotePayloadSchema.safeParse({ text: 'Note', detail, tone: 'dim' }).success, JSON.stringify(detail)).toBe(false);
    }
    expect(cockpitNotePayloadSchema.safeParse({ text: 'Line 1\nLine 2', tone: 'dim' }).success).toBe(false);
    expect(cockpitNotePayloadSchema.safeParse({ text: 'Note', detail: '😀'.repeat(2000), tone: 'dim' }).success).toBe(true);
    expect(cockpitNotePayloadSchema.safeParse({ text: 'Note', detail: '😀'.repeat(2001), tone: 'dim' }).success).toBe(false);
  });
});
