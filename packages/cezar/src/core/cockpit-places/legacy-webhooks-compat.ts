/**
 * Transcripts saved before `cockpit.note` hold raw `handoff` and `webhook.*` lines. They carry
 * delivery data, so core hides them unless a plugin claims the type and draws the line.
 */
export function isLegacyWebhookEventType(type: string): boolean {
  return type === 'handoff' || type.startsWith('webhook.');
}
