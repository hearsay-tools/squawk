/**
 * Legacy compatibility rules for the bundled `webhooks` feature so upgrades keep opening
 * saved runs (`run.notify`) and persisted transcripts (`handoff`, `webhook.*`).
 * Kept isolated here so every other Cockpit Place file stays feature-blind.
 */
import { z } from 'zod';
import { cockpitNoteEventSchema, type CockpitNotePayload, type RunEvent } from '@open-mercato/cezar-contract/events';

export const LEGACY_NOTIFY_OPTION_ID = 'notify';

export const legacyInitialRunFieldsSchema = z.strictObject({
  notify: z.boolean().optional(),
});

export type LegacyInitialRunFields = z.infer<typeof legacyInitialRunFieldsSchema>;

export function ownsLegacyNotifyOption(id: string, bundledFeature: string | undefined): boolean {
  return id === LEGACY_NOTIFY_OPTION_ID && bundledFeature === 'webhooks';
}

export function assertLegacyNotifyOptionOwnership(
  seam: string,
  id: string,
  bundledFeature: string | undefined,
): void {
  if (id === LEGACY_NOTIFY_OPTION_ID && !ownsLegacyNotifyOption(id, bundledFeature)) {
    throw new Error(`${seam}: reserved id '${LEGACY_NOTIFY_OPTION_ID}'.`);
  }
}

export function isLegacyWebhookEventType(type: string): boolean {
  return type === 'handoff' || type.startsWith('webhook.');
}

export function isAllowedLegacyWebhookEventType(type: string, bundledFeature: string | undefined): boolean {
  return isLegacyWebhookEventType(type) && bundledFeature === 'webhooks';
}

/**
 * Only the owning bundled translator sees its own historical handoff transition. Never pass
 * a note's private payload to a translator or translate the public note a second time.
 */
export function replayLegacyHandoffNote(
  event: RunEvent,
  eventTypes: readonly string[],
  translate: (event: RunEvent) => CockpitNotePayload | null,
): void {
  if (event.type !== 'cockpit.note' || !eventTypes.includes('handoff')) return;
  if (!cockpitNoteEventSchema.safeParse(event).success) return;
  const evidence = event.evidence as { type?: unknown; notify?: unknown } | undefined;
  if (evidence?.type === 'handoff' && typeof evidence.notify === 'boolean') {
    translate({ type: 'handoff', seq: event.seq, ts: event.ts, notify: evidence.notify });
  }
}
