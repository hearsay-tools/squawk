import { describe, expect, it } from 'vitest';
import { RUN_STATUS } from './test-factories.testkit.ts';
import {
  taskWaitHttpEntrySchema,
  taskWaitHttpRequestSchema,
  taskWaitHttpResponseSchema,
} from './task-wait.ts';

describe('task-wait HTTP contract schemas', () => {
  it('applies defaults on taskWaitHttpRequestSchema', () => {
    expect(taskWaitHttpRequestSchema.parse({ ids: [' run-1 '] })).toEqual({
      ids: ['run-1'],
      mode: 'any',
      for: ['attention'],
      timeoutSeconds: 120,
      holdSeconds: 25,
    });
  });

  it('rejects duplicate for values, empty ids, unknown fields, out-of-range timeouts, and invalid one mode', () => {
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1'], for: ['message'] }).success).toBe(true);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1'], for: ['attention', 'attention'] }).success).toBe(false);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1'], for: [] }).success).toBe(false);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['   '] }).success).toBe(false);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1', 'r2'], mode: 'one' }).success).toBe(false);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1'], mode: 'one' }).success).toBe(true);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1'], holdSeconds: 61 }).success).toBe(false);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1'], timeoutSeconds: 7_201 }).success).toBe(false);
    expect(taskWaitHttpRequestSchema.safeParse({ ids: ['r1'], until: 'attention' }).success).toBe(false);
  });

  it('parses per-target entries and response envelopes strictly', () => {
    const entry = taskWaitHttpEntrySchema.parse({
      id: 'r1',
      status: RUN_STATUS.done,
      attention: 'none',
      attentionLabel: 'done',
      matched: true,
      reason: 'settled',
    });
    expect(entry.matched).toBe(true);
    expect(taskWaitHttpEntrySchema.safeParse({ id: 'r1', status: 'missing', matched: true, reason: 'deleted' }).success).toBe(true);
    expect(taskWaitHttpEntrySchema.safeParse({ id: 'r1', status: 'unreadable', matched: false }).success).toBe(true);
    expect(taskWaitHttpEntrySchema.safeParse({ id: 'r1', status: 'unknown', matched: false }).success).toBe(true);
    expect(taskWaitHttpEntrySchema.safeParse({ id: 'r1', status: RUN_STATUS.running, matched: true, reason: 'message' }).success).toBe(true);

    const response = taskWaitHttpResponseSchema.parse({
      done: true,
      timedOut: false,
      for: ['attention', 'settled'],
      mode: 'any',
      runs: [entry],
    });
    expect(response.runs).toHaveLength(1);
    expect(taskWaitHttpResponseSchema.safeParse({ ...response, extra: true }).success).toBe(false);
  });
});
