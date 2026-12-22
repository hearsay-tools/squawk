import { attachedArtifacts, isCardImageName, type CardAttachment } from '@open-mercato/cezar-contract/card-attachments';
import type { RunStore } from '../../runs/store.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import { artifactDirectory, readArtifactMetadataForIndex } from '../../task-files/artifact-kind.ts';

export interface CardAttachmentRefusal {
  readonly code: 'attachment_not_found' | 'invalid_request' | 'unavailable';
  readonly message: string;
}

/** A `squawk_ask` whose attachments were refused. The message names the field, so the tool shows it. */
export class AskAttachmentRefusal extends Error {
  readonly code: CardAttachmentRefusal['code'];
  constructor(refusal: CardAttachmentRefusal) {
    super(refusal.message);
    this.name = 'AskAttachmentRefusal';
    this.code = refusal.code;
  }
}

/**
 * Why Squawk refuses the artifacts a card names, or undefined (`.ai/specs/2026-12-22-decision-cards.md`
 * §2): each must be a published artifact of `runId` or of a worker that `runId` owns, and an `image`
 * must be a raster file the cockpit draws. The message names the field, never an artifact of another
 * task. Storage that cannot be read proves nothing, so it is `unavailable`, not `attachment_not_found`.
 */
export async function cardAttachmentRefusal(
  store: RunStore,
  runId: string,
  attachments: readonly CardAttachment[],
): Promise<CardAttachmentRefusal | undefined> {
  const artifacts = attachedArtifacts(attachments);
  if (!artifacts.length) return undefined;
  const owners = new Set([runId, ...supervisedRunsOf(store, runId).map((worker) => worker.id)]);
  for (const { index, type, ref } of artifacts) {
    const field = `attachments.${index}.artifact`;
    const missing = { code: 'attachment_not_found' as const, message: `\`${field}\` names no published artifact of this task or of a worker it owns. Publish the file with \`hsq artifact publish\`, then pass the runId and id it prints.` };
    if (!owners.has(ref.runId)) return missing;
    const read = await readArtifactMetadataForIndex(artifactDirectory(store.claims.sourceDataDir(ref.runId), ref.runId), ref.runId, ref.artifactId);
    if (read.state === 'missing') return missing;
    if (read.state === 'indeterminate') return { code: 'unavailable', message: `\`${field}\` could not be read now. Retry once.` };
    if (type === 'image' && !isCardImageName(read.artifact.name)) {
      return { code: 'invalid_request', message: `\`${field}\` must name a PNG, JPEG, WebP or GIF file. Use an attachment of type "artifact" for another file.` };
    }
  }
  return undefined;
}
