import { z } from 'zod';
import { utf8Bytes } from './utf8.ts';

/**
 * Typed evidence on a Supervisor Card (`.ai/specs/2026-12-22-decision-cards.md` §2): `squawk_action`
 * `set` and `squawk_ask` take it, the card keeps it, and the cockpit draws it under every card view.
 */
export const CARD_ATTACHMENT_LIMITS = {
  items: 6,
  /** All attachments of one card, JSON-encoded. */
  bytes: 16 * 1024,
  /** An image's `alt` and an artifact link's `label`. */
  label: 200,
  columns: 6, rows: 20, cell: 200,
  checklistItems: 12, checklistText: 200,
  markdownBytes: 4 * 1024,
} as const;
const L = CARD_ATTACHMENT_LIMITS;

export const CARD_ATTACHMENT_TYPES = ['image', 'table', 'checklist', 'markdown', 'artifact'] as const;

/** One published artifact snapshot: the `runId` and `id` that `hsq artifact publish` prints. */
export const cardArtifactRefSchema = z.object({ runId: z.uuid(), artifactId: z.uuid() }).strict();
export type CardArtifactRef = z.infer<typeof cardArtifactRefSchema>;

const label = z.string().trim().min(1).max(L.label);
const cell = z.string().max(L.cell);

/** One attachment as a card stores it. Redaction can change a stored text's byte size, so only
 *  `cardAttachmentsInputSchema` checks the byte limits. */
export const cardAttachmentSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('image'), artifact: cardArtifactRefSchema, alt: label }).strict(),
  z.object({
    type: z.literal('table'),
    columns: z.array(cell).min(1).max(L.columns),
    rows: z.array(z.array(cell).max(L.columns)).min(1).max(L.rows),
  }).strict(),
  z.object({
    type: z.literal('checklist'),
    items: z.array(z.object({ text: z.string().trim().min(1).max(L.checklistText), checked: z.boolean() }).strict()).min(1).max(L.checklistItems),
  }).strict(),
  z.object({ type: z.literal('markdown'), text: z.string().trim().min(1).max(L.markdownBytes) }).strict(),
  z.object({ type: z.literal('artifact'), artifact: cardArtifactRefSchema, label }).strict(),
], { error: `Must be one of ${CARD_ATTACHMENT_TYPES.join(', ')}` });
export type CardAttachment = z.infer<typeof cardAttachmentSchema>;

export const cardAttachmentsSchema = z.array(cardAttachmentSchema).max(L.items);

/** The `attachments` field of `squawk_action` `set` and `squawk_ask`. */
export const cardAttachmentsInputSchema = cardAttachmentsSchema.superRefine((attachments, ctx) => {
  attachments.forEach((attachment, index) => {
    if (attachment.type === 'markdown' && attachment.text.length <= L.markdownBytes && utf8Bytes(attachment.text) > L.markdownBytes) {
      ctx.addIssue({ code: 'custom', path: [index, 'text'], message: `Must be at most ${L.markdownBytes} bytes` });
    }
    if (attachment.type === 'table') {
      attachment.rows.forEach((row, rowIndex) => {
        if (row.length !== attachment.columns.length) {
          ctx.addIssue({ code: 'custom', path: [index, 'rows', rowIndex], message: `Must have one cell for each of the ${attachment.columns.length} columns` });
        }
      });
    }
  });
  if (utf8Bytes(JSON.stringify(attachments)) > L.bytes) {
    ctx.addIssue({ code: 'custom', message: `All attachments together must be at most ${L.bytes} bytes of JSON` });
  }
});

/** The artifact snapshots a card names, with the index of the attachment that names each. */
export function attachedArtifacts(attachments: readonly CardAttachment[]): { index: number; type: 'image' | 'artifact'; ref: CardArtifactRef }[] {
  return attachments.flatMap((attachment, index) =>
    attachment.type === 'image' || attachment.type === 'artifact' ? [{ index, type: attachment.type, ref: attachment.artifact }] : []);
}

const CARD_IMAGE_NAME = /.\.(?:png|jpe?g|webp|gif)$/i;

/** True when an artifact of this file name can be an `image` attachment. */
export function isCardImageName(name: string): boolean {
  return CARD_IMAGE_NAME.test(name);
}
