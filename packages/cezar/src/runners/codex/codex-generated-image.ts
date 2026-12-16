import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ToolStatus, UiToolItem } from '@hearsay-tools/squawk/plugin';

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const COMPLETED_STATUSES = new Set(['completed', 'succeeded']);
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DATA_URL_RE = /^data:([^;,\s]+);base64,([\s\S]+)$/i;
const IMAGE_ITEM_TYPES = new Set(['imageGeneration', 'image_generation_call']);

export interface CodexGeneratedImage {
  readonly id?: string;
  readonly mediaType: string;
  readonly data: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

const hasBytes = (b: Uint8Array, offset: number, sig: readonly number[]): boolean =>
  b.length >= offset + sig.length && sig.every((byte, i) => b[offset + i] === byte);

function detectImageMediaType(b: Uint8Array): string | undefined {
  if (hasBytes(b, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (hasBytes(b, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (hasBytes(b, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || hasBytes(b, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return 'image/gif';
  if (hasBytes(b, 0, [0x52, 0x49, 0x46, 0x46]) && hasBytes(b, 8, [0x57, 0x45, 0x42, 0x50])) return 'image/webp';
  return undefined;
}

function decodeBase64Image(raw: string): { mediaType: string; data: string } | undefined {
  const match = DATA_URL_RE.exec(raw.trim());
  const payload = (match ? match[2]! : raw).replace(/\s+/g, '');
  if (payload.length < 16 || payload.length > MAX_BASE64_CHARS || !BASE64_RE.test(payload)) return undefined;
  const mediaType = detectImageMediaType(Buffer.from(payload.slice(0, 24), 'base64'));
  return mediaType ? { mediaType, data: payload } : undefined;
}

function readSavedImage(savedPath: string): { mediaType: string; data: string } | undefined {
  if (!isAbsolute(savedPath)) return undefined;
  try {
    const stat = statSync(savedPath);
    if (!stat.isFile() || stat.size < 8 || stat.size > MAX_IMAGE_BYTES) return undefined;
    const bytes = readFileSync(savedPath);
    const mediaType = detectImageMediaType(bytes);
    return mediaType ? { mediaType, data: bytes.toString('base64') } : undefined;
  } catch {
    return undefined;
  }
}

/** Extract a completed Codex generated image from `rawResponseItem/completed` (`image_generation_call`)
 *  or `item/completed` (`imageGeneration`). Returns undefined for non-image, failed, or in-progress items. */
export function extractCodexGeneratedImage(item: Record<string, unknown>): CodexGeneratedImage | undefined {
  const type = nonEmpty(item.type);
  if (!type || !IMAGE_ITEM_TYPES.has(type)) return undefined;
  const status = nonEmpty(item.status);
  if ((status && !COMPLETED_STATUSES.has(status)) || item.failure != null || item.error != null) return undefined;

  const decoded = typeof item.result === 'string' ? decodeBase64Image(item.result) : undefined;
  const savedPath = nonEmpty(item.savedPath) ?? nonEmpty(item.saved_path);
  const image = decoded ?? (savedPath ? readSavedImage(savedPath) : undefined);
  if (!image) return undefined;

  const id = nonEmpty(item.id);
  return id ? { id, ...image } : image;
}

/** Extract a deduplicated generated image from a Codex app-server notification. */
export function codexNotificationImage(
  method: string,
  params: Record<string, unknown>,
  emittedIds: Set<string>,
): { mediaType: string; data: string } | undefined {
  const expectedType = method === 'rawResponseItem/completed' ? 'image_generation_call'
    : method === 'item/completed' ? 'imageGeneration' : undefined;
  if (!expectedType || !isRecord(params.item) || nonEmpty(params.item.type) !== expectedType) return undefined;
  const image = extractCodexGeneratedImage(params.item);
  if (!image) return undefined;
  if (image.id) {
    if (emittedIds.has(image.id)) return undefined;
    emittedIds.add(image.id);
  }
  return { mediaType: image.mediaType, data: image.data };
}

/** Strip multi-MB base64/encrypted fields from Codex image-generation tool payloads before persisting. */
export function sanitizeCodexToolItem(item: Record<string, unknown>): Record<string, unknown> {
  const type = nonEmpty(item.type);
  if (!type || !IMAGE_ITEM_TYPES.has(type)) return item;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(item)) {
    if (key === 'result' || key === 'encrypted_content' || key === 'encryptedContent') continue;
    out[key] = value;
  }
  return out;
}

/** Map a Codex `imageGeneration` ThreadItem to a compact `UiToolItem` without raw base64 `result`. */
export function imageGenerationToolItem(
  raw: Record<string, unknown>,
  id: string,
  status: ToolStatus,
  wireError: string | undefined,
): UiToolItem {
  const input: Record<string, unknown> = {};
  const revisedPrompt = nonEmpty(raw.revisedPrompt) ?? nonEmpty(raw.revised_prompt);
  if (revisedPrompt) input.revisedPrompt = revisedPrompt;
  const savedPath = nonEmpty(raw.savedPath) ?? nonEmpty(raw.saved_path);
  if (savedPath) input.savedPath = savedPath;
  if (typeof raw.transparentBackground === 'boolean') input.transparentBackground = raw.transparentBackground;
  const generationId = nonEmpty(raw.generationId) ?? nonEmpty(raw.generation_id);
  if (generationId) input.generationId = generationId;
  const fileId = nonEmpty(raw.fileId) ?? nonEmpty(raw.file_id);
  if (fileId) input.fileId = fileId;
  if (isRecord(raw.failure)) input.failure = raw.failure;

  const failureError = isRecord(raw.failure) ? nonEmpty(raw.failure.message) ?? nonEmpty(raw.failure.type) : undefined;
  const error = wireError ?? failureError;
  return {
    kind: 'tool',
    id,
    name: 'imageGeneration',
    toolKind: 'other',
    title: 'Generate image',
    status: isRecord(raw.failure) ? 'failed' : status,
    ...(Object.keys(input).length > 0 ? { input } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}
