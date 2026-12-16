import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../../core/agent-runner.js';
import { UNSET_TOOL_GRANT } from '../../core/tool-grant.testkit.ts';
import { CodexAppServerRunner } from './codex-app-server-runner.js';
import { createCodexUiState, mapCodexNotification } from './codex-ui-mapper.ts';
import { codexRunner } from './definition.ts';

sealTestRunners(codexRunner);

const spawnHook = vi.hoisted(() => ({ override: null as null | (() => unknown) }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => spawnHook.override ? spawnHook.override() : actual.spawn(...args) };
});

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]).toString('base64');
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]).toString('base64');
const WEBP_B64 = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x24, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]).toString('base64');
const GIF_B64 = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00', 'binary').toString('base64');

const tempDirs: string[] = [];
afterEach(() => {
  spawnHook.override = null;
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function runCodexTurn(frames: Array<{ method: string; params: Record<string, unknown> }>): Promise<AgentEvent[]> {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(emitter, {
    stdin, stdout, stderr: new PassThrough(), exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null, killed: false, pid: 4244, kill: () => true,
  }) as unknown as ChildProcessWithoutNullStreams;
  const send = (frame: unknown) => { stdout.write(`${JSON.stringify(frame)}\n`); };

  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { id?: number; method?: string };
      if (msg.method === 'initialize') send({ id: msg.id, result: { userAgent: 'codex-test' } });
      else if (msg.method === 'configRequirements/read') send({ id: msg.id, result: {} });
      else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr_main' } } });
      else if (msg.method === 'turn/start') {
        send({ id: msg.id, result: { turn: { id: 'turn_1' } } });
        send({ method: 'turn/started', params: { threadId: 'thr_main', turn: { id: 'turn_1' } } });
        for (const frame of frames) send(frame);
        send({ method: 'turn/completed', params: { threadId: 'thr_main', turn: { id: 'turn_1', status: 'completed' } } });
      }
    }
  });
  stdin.on('end', () => {
    stdout.end();
    Object.assign(child, { exitCode: 0 });
    emitter.emit('exit', 0, null);
    emitter.emit('close', 0, null);
  });

  spawnHook.override = () => child;
  const events: AgentEvent[] = [];
  const session = new CodexAppServerRunner({ bin: 'codex', timeoutMs: 0 }).startSession(
    { toolGrant: UNSET_TOOL_GRANT, userPrompt: 'draw a mockup', cwd: process.cwd() },
    (event) => events.push(event),
    { autoEndAfterFirstTurn: true },
  );
  await session.result;
  return events;
}

describe('Codex generated image emission (hearsay-tools/squawk#5465)', () => {
  it.each([
    ['PNG', PNG_B64, 'image/png', PNG_B64],
    ['JPEG', JPEG_B64, 'image/jpeg', JPEG_B64],
    ['WebP', WEBP_B64, 'image/webp', WEBP_B64],
    ['GIF', GIF_B64, 'image/gif', GIF_B64],
    ['data URI PNG', `data:image/png;base64,${PNG_B64}`, 'image/png', PNG_B64],
  ])('emits an image event from rawResponseItem/completed (%s)', async (_label, result, mediaType, data) => {
    const events = await runCodexTurn([{
      method: 'rawResponseItem/completed',
      params: { threadId: 'thr_main', turnId: 'turn_1', item: { type: 'image_generation_call', id: 'ig_1', status: 'completed', result } },
    }]);
    expect(events.filter((e) => e.type === 'image')).toEqual([{ type: 'image', mediaType, data }]);
  });

  it('emits an image from item/completed imageGeneration and strips base64 from tool events', async () => {
    const events = await runCodexTurn([
      { method: 'item/started', params: { threadId: 'thr_main', item: { type: 'imageGeneration', id: 'ig_2', status: 'inProgress', revisedPrompt: 'Mockup', result: PNG_B64 } } },
      { method: 'item/completed', params: { threadId: 'thr_main', item: { type: 'imageGeneration', id: 'ig_2', status: 'completed', revisedPrompt: 'Mockup', failure: null, result: PNG_B64 } } },
    ]);
    expect(events.filter((e) => e.type === 'image')).toEqual([{ type: 'image', mediaType: 'image/png', data: PNG_B64 }]);
    expect(JSON.stringify(events.find((e) => e.type === 'tool-call' && e.id === 'ig_2'))).not.toContain(PNG_B64);
    expect(JSON.stringify(events.find((e) => e.type === 'tool-result' && e.toolCallId === 'ig_2'))).not.toContain(PNG_B64);
  });

  it('falls back to savedPath when imageGeneration omits result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-gen-img-'));
    tempDirs.push(dir);
    const savedPath = join(dir, 'concept.png');
    writeFileSync(savedPath, Buffer.from(PNG_B64, 'base64'));
    const events = await runCodexTurn([{
      method: 'item/completed',
      params: { threadId: 'thr_main', item: { type: 'imageGeneration', id: 'ig_saved', status: 'completed', failure: null, savedPath, fileId: 'file_1' } },
    }]);
    expect(events.filter((e) => e.type === 'image')).toEqual([{ type: 'image', mediaType: 'image/png', data: PNG_B64 }]);
  });

  it('deduplicates notifications sharing the same item id', async () => {
    const events = await runCodexTurn([
      { method: 'rawResponseItem/completed', params: { threadId: 'thr_main', item: { type: 'image_generation_call', id: 'ig_dup', status: 'completed', result: PNG_B64 } } },
      { method: 'item/completed', params: { threadId: 'thr_main', item: { type: 'imageGeneration', id: 'ig_dup', status: 'completed', failure: null, result: PNG_B64 } } },
    ]);
    expect(events.filter((e) => e.type === 'image')).toHaveLength(1);
  });

  it('ignores foreign-thread image events and strips base64 from child tool-result', async () => {
    const events = await runCodexTurn([
      { method: 'rawResponseItem/completed', params: { threadId: 'thr_child', item: { type: 'image_generation_call', id: 'ig_c1', status: 'completed', result: PNG_B64 } } },
      { method: 'item/completed', params: { threadId: 'thr_child', item: { type: 'imageGeneration', id: 'ig_c2', status: 'completed', failure: null, result: PNG_B64 } } },
    ]);
    expect(events.filter((e) => e.type === 'image')).toEqual([]);
    expect(JSON.stringify(events.find((e) => e.type === 'tool-result' && e.toolCallId === 'ig_c2'))).not.toContain(PNG_B64);
  });

  it('skips failed, incomplete, or non-image payloads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codex-gen-bad-'));
    tempDirs.push(dir);
    const textPath = join(dir, 'not-an-image.txt');
    writeFileSync(textPath, 'plain text not an image');
    // oxlint-disable-next-line cez/test-enum-literal -- Codex wire status, not RunStatus
    const failedItem = { type: 'image_generation_call', id: 'ig_fail', status: 'failed', result: PNG_B64 };
    const events = await runCodexTurn([
      { method: 'rawResponseItem/completed', params: { threadId: 'thr_main', item: failedItem } },
      { method: 'rawResponseItem/completed', params: { threadId: 'thr_main', item: { type: 'image_generation_call', id: 'ig_prog', status: 'in_progress', result: PNG_B64 } } },
      { method: 'rawResponseItem/completed', params: { threadId: 'thr_main', item: { type: 'image_generation_call', id: 'ig_bad', status: 'completed', result: Buffer.from('not-an-image-bytes').toString('base64') } } },
      { method: 'item/completed', params: { threadId: 'thr_main', item: { type: 'imageGeneration', id: 'ig_lim', status: 'completed', failure: { type: 'usageLimitExceeded', limitId: 'img', resetsAt: null }, result: PNG_B64 } } },
      { method: 'item/completed', params: { threadId: 'thr_main', item: { type: 'imageGeneration', id: 'ig_txt', status: 'completed', failure: null, savedPath: textPath } } },
    ]);
    expect(events.filter((e) => e.type === 'image')).toEqual([]);
  });
});

describe('Codex UI mapper imageGeneration items (hearsay-tools/squawk#5465)', () => {
  it('maps imageGeneration to a clean tool card without raw base64 result', () => {
    const mapped = mapCodexNotification({
      method: 'item/completed',
      params: { item: { type: 'imageGeneration', id: 'ig_ui_1', status: 'completed', revisedPrompt: 'Dark cockpit', savedPath: '/tmp/c.png', transparentBackground: false, failure: null, generationId: 'gen_1', result: PNG_B64 } },
    }, createCodexUiState());
    expect(mapped.events).toEqual([{
      type: 'item.completed',
      item: { kind: 'tool', id: 'ig_ui_1', name: 'imageGeneration', toolKind: 'other', title: 'Generate image', status: 'completed', input: { revisedPrompt: 'Dark cockpit', savedPath: '/tmp/c.png', transparentBackground: false, generationId: 'gen_1' } },
    }]);
    expect(JSON.stringify(mapped.events)).not.toContain(PNG_B64);
  });

  it('marks imageGeneration with failure as failed and surfaces failure type', () => {
    const mapped = mapCodexNotification({
      method: 'item/completed',
      params: { item: { type: 'imageGeneration', id: 'ig_ui_fail', status: 'completed', revisedPrompt: null, failure: { type: 'usageLimitExceeded', limitId: 'img', resetsAt: null }, result: PNG_B64 } },
    }, createCodexUiState());
    // oxlint-disable-next-line cez/test-enum-literal -- UiToolItem ToolStatus, not RunStatus
    const expectedStatus = 'failed';
    expect(mapped.events).toEqual([{
      type: 'item.completed',
      item: { kind: 'tool', id: 'ig_ui_fail', name: 'imageGeneration', toolKind: 'other', title: 'Generate image', status: expectedStatus, error: 'usageLimitExceeded', input: { failure: { type: 'usageLimitExceeded', limitId: 'img', resetsAt: null } } },
    }]);
    expect(JSON.stringify(mapped.events)).not.toContain(PNG_B64);
  });
});
