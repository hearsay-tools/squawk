// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { describe, expect, it } from 'vitest';
import { attachedArtifacts, CARD_ATTACHMENT_LIMITS as L, cardAttachmentsInputSchema, cardAttachmentsSchema, isCardImageName } from './card-attachments.ts';
import { squawkActionRequestSchema, supervisorCardSchema, type SupervisorCard } from './cards.ts';
import { squawkAskRequestSchema } from './wait-tools.ts';

const CARD_OPEN: SupervisorCard['phase'] = 'open';
const artifact = { runId: '00000000-0000-4000-8000-000000000001', artifactId: '00000000-0000-4000-8000-000000000002' };
const image = { type: 'image', artifact, alt: 'Before' } as const;
const table = { type: 'table', columns: ['Option', 'Cost'], rows: [['A', '1'], ['B', '2']] } as const;
const checklist = { type: 'checklist', items: [{ text: 'Tests pass', checked: true }, { text: 'Docs', checked: false }] } as const;
const markdown = { type: 'markdown', text: '**Note**' } as const;
const link = { type: 'artifact', artifact, label: 'Full report' } as const;
const every = cardAttachmentsInputSchema.parse([image, table, checklist, markdown, link]);
const row = (cells: number, text = 'x') => Array.from({ length: cells }, () => text);

/** The field path of every issue: a refusal names the field from it. */
const failing = (attachments: unknown) => cardAttachmentsInputSchema.safeParse(attachments).error?.issues.map((issue) => issue.path.join('.')) ?? [];

describe('card attachments', () => {
  it('takes each of the five types on squawk_action set and on squawk_ask', () => {
    const action = squawkActionRequestSchema.parse({ action: 'set', kind: 'manual', title: 'Check', attachments: every });
    expect(action).toMatchObject({ attachments: every });
    const questions = [{ header: 'Env', question: 'Ship?' }];
    expect(squawkAskRequestSchema.parse({ context: 'c', questions, attachments: every }).attachments).toEqual(every);
  });

  it.each([
    ['the most items', Array.from({ length: L.items }, () => markdown)],
    ['the widest and longest table', [{ type: 'table', columns: row(L.columns), rows: Array.from({ length: L.rows }, () => row(L.columns)) }]],
    ['the longest cell', [{ type: 'table', columns: ['a'], rows: [['x'.repeat(L.cell)]] }]],
    ['the longest checklist', [{ type: 'checklist', items: Array.from({ length: L.checklistItems }, () => ({ text: 'x'.repeat(L.checklistText), checked: false })) }]],
    ['the longest Markdown', [{ type: 'markdown', text: 'x'.repeat(L.markdownBytes) }]],
    ['the longest alt and label', [{ ...image, alt: 'x'.repeat(L.label) }, { ...link, label: 'x'.repeat(L.label) }]],
  ])('takes %s', (_name, attachments) => {
    expect(failing(attachments)).toEqual([]);
  });

  it.each([
    ['a seventh item', Array.from({ length: L.items + 1 }, () => markdown), ''],
    ['an unknown type', [{ type: 'video', url: 'https://example.com' }], '0.type'],
    ['an image without alt', [{ type: 'image', artifact }], '0.alt'],
    ['a long alt', [{ ...image, alt: 'x'.repeat(L.label + 1) }], '0.alt'],
    ['a URL in place of an artifact', [{ ...image, artifact: 'https://example.com/a.png' }], '0.artifact'],
    ['an artifact id that is no UUID', [{ ...link, artifact: { ...artifact, artifactId: '../x' } }], '0.artifact.artifactId'],
    ['a long label', [{ ...link, label: 'x'.repeat(L.label + 1) }], '0.label'],
    ['a seventh column', [{ type: 'table', columns: row(L.columns + 1), rows: [row(L.columns + 1)] }], '0.columns,0.rows.0'],
    ['a twenty-first row', [{ type: 'table', columns: ['a'], rows: Array.from({ length: L.rows + 1 }, () => ['x']) }], '0.rows'],
    ['a long cell', [{ type: 'table', columns: ['a'], rows: [['x'.repeat(L.cell + 1)]] }], '0.rows.0.0'],
    ['a row that does not fit its columns', [table, { ...table, rows: [['A', '1'], ['B']] }], '1.rows.1'],
    ['a thirteenth checklist item', [{ type: 'checklist', items: Array.from({ length: L.checklistItems + 1 }, () => ({ text: 'x', checked: true })) }], '0.items'],
    ['a long checklist item', [{ type: 'checklist', items: [{ text: 'x'.repeat(L.checklistText + 1), checked: true }] }], '0.items.0.text'],
    ['Markdown over the limit in characters', [{ type: 'markdown', text: 'x'.repeat(L.markdownBytes + 1) }], '0.text'],
    ['Markdown over the limit in bytes only', [{ type: 'markdown', text: 'ż'.repeat(L.markdownBytes / 2 + 1) }], '0.text'],
  ])('refuses %s and names the field', (_name, attachments, field) => {
    expect(failing(attachments)).not.toEqual([]);
    expect(failing(attachments).join()).toBe(field);
  });

  it('refuses more than 16 KiB for one card, counted in bytes of JSON', () => {
    const notes = (text: string) => Array.from({ length: 5 }, () => ({ type: 'markdown', text }));
    expect(failing(notes('x'.repeat(3_200)))).toEqual([]);
    expect(failing(notes('x'.repeat(3_300)))).toEqual(['']);
    expect(failing(notes('ż'.repeat(1_650)))).toEqual(['']);
  });

  it('names the attachments field through both tools', () => {
    const attachments = [{ ...image, alt: '' }];
    const paths = (result: { error?: { issues: { path: PropertyKey[] }[] } | undefined }) => result.error?.issues.map((issue) => issue.path.join('.'));
    expect(paths(squawkActionRequestSchema.safeParse({ action: 'set', kind: 'manual', title: 'Check', attachments }))).toEqual(['attachments.0.alt']);
    expect(paths(squawkAskRequestSchema.safeParse({ context: 'c', questions: [{ header: 'Env', question: 'Ship?' }], attachments }))).toEqual(['attachments.0.alt']);
  });

  it('decodes a saved card with and without attachments', () => {
    const saved = {
      id: artifact.runId, kind: 'manual', authority: 'supervisor', blocking: false, notify: 'while-open', phase: CARD_OPEN,
      title: 'Check', payload: {}, createdAt: '2026-12-22T10:00:00.000Z', updatedAt: '2026-12-22T10:00:00.000Z', createdByRunId: 'run-1',
    };
    expect(supervisorCardSchema.parse(saved)).toEqual(saved);
    expect(supervisorCardSchema.parse({ ...saved, attachments: every }).attachments).toEqual(every);
    // Redaction can lengthen stored Markdown in bytes, so a stored card is not measured again.
    expect(cardAttachmentsSchema.safeParse([{ type: 'markdown', text: 'ż'.repeat(L.markdownBytes / 2 + 1) }]).success).toBe(true);
  });

  it('lists the artifacts a card names, with the index of each attachment', () => {
    expect(attachedArtifacts(every)).toEqual([{ index: 0, type: 'image', ref: artifact }, { index: 4, type: 'artifact', ref: artifact }]);
  });

  it.each([['shot.png', true], ['shot.JPEG', true], ['a.jpg', true], ['a.webp', true], ['a.gif', true], ['a.svg', false], ['a.html', false], ['.png', false], ['png', false]])('%s as an image: %s', (name, expected) => {
    expect(isCardImageName(name)).toBe(expected);
  });
});
