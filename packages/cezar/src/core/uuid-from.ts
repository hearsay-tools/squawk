import { createHash } from 'node:crypto';

/** Inbox slots per run: its undelivered inputs and its open peer requests (`inboxSlotsUsed`). */
export const INBOX_LIMIT = 32;

/** A UUID-shaped (version 4 layout) identifier derived from a stable key. */
export function uuidFrom(key: string): string {
  const hex = createHash('sha256').update(key).digest('hex');
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
