import { describe, expect, it } from 'vitest';
import { runRecordSchema } from './run-decode.ts';

/**
 * The run store keeps rows that older versions wrote, and every reader parses them with
 * `runRecordSchema`. A new top-level `RunRecord` field is optional or has a default, so such a
 * row still parses. Only the fields every version has written may be required.
 */
const REQUIRED_SINCE_THE_FIRST_VERSION = ['createdAt', 'id', 'status', 'steps', 'task', 'title', 'tokensUsed', 'workflow'];

describe('RunRecord fields', () => {
  it('requires only the fields every stored row has', () => {
    const shape = runRecordSchema.shape as Record<string, { safeParse(value: unknown): { success: boolean } }>;
    const required = Object.keys(shape).filter(key => !shape[key]!.safeParse(undefined).success).sort();
    expect(required, 'A new RunRecord field must be optional or have a default, so a row an older version wrote still parses.')
      .toEqual(REQUIRED_SINCE_THE_FIRST_VERSION);
  });
});
