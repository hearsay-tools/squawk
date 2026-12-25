import '../../ci-wait/tools.testkit.ts';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import type { AgentEvent } from '../../core/agent-runner.ts';
import type { UiEvent } from '../../core/ui-events.ts';
import { devinRunner } from './definition.ts';
import { DevinRunner } from './devin-runner.ts';
import { discoverDevinModels } from './devin-model-catalog.ts';

sealTestRunners(devinRunner);
const bin = join(import.meta.dirname, '../../../scripts/mock-devin.mjs');
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
async function workspace() { const dir = await mkdtemp(join(tmpdir(), 'devin-runner-')); dirs.push(dir); return dir; }

describe('DevinRunner', () => {
  it('runs a baseline turn over ACP, sets model + effort, and reports usage', async () => {
    const cwd = await workspace();
    const wire = join(cwd, 'wire.ndjson');
    const events: AgentEvent[] = [];
    const ui: UiEvent[] = [];
    const result = await new DevinRunner({ bin }).run({
      cwd,
      toolGrant: { kind: 'unset' },
      systemPrompt: 'Stay concise.',
      userPrompt: 'Hello Devin',
      model: 'swe-2-1-medium',
      effort: 'high',
      env: { HSQ_MOCK_STDIN_FILE: wire },
    }, event => events.push(event));
    expect(result.sessionId).toMatch(/^mock-devin-/);
    expect(result.text).toContain('Hello Devin');
    expect(result.tokensUsed).toBe(7);
    expect(events.some(e => e.type === 'done')).toBe(true);
    const sent = (await readFile(wire, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
    expect(sent.some(m => m.method === 'session/set_config_option' && m.params.configId === 'model' && m.params.value === 'swe-2-1-medium')).toBe(true);
    expect(sent.some(m => m.method === 'session/set_config_option' && m.params.configId === 'thought_level' && m.params.value === 'high')).toBe(true);
    expect(ui).toEqual([]);
  });

  it('resumes a known session via session/load with replay suppressed and falls back when unknown', async () => {
    const cwd = await workspace();
    const runner = new DevinRunner({ bin });
    const first = await runner.run({ cwd, toolGrant: { kind: 'unset' }, userPrompt: 'First turn' });
    expect(first.sessionId).toBeTruthy();

    const resumed = await runner.run({
      cwd,
      toolGrant: { kind: 'unset' },
      resume: true,
      sessionId: first.sessionId,
      userPrompt: 'Second turn',
    });
    expect(resumed.sessionId).toBe(first.sessionId);
    expect(resumed.text).not.toContain('Replayed historical turn');
    expect(resumed.text).toContain('Second turn');

    const notes: string[] = [];
    const fallback = await runner.run({
      cwd,
      toolGrant: { kind: 'unset' },
      resume: true,
      sessionId: 'missing-session-id',
      resumeFallbackSystemPrompt: 'Fresh system prompt.',
      userPrompt: 'Third turn',
    }, event => { if (event.type === 'note') notes.push(event.message); });
    expect(fallback.sessionId).toMatch(/^mock-devin-/);
    expect(fallback.sessionId).not.toBe('missing-session-id');
    expect(notes.some(n => n.includes('could not resume session missing-session-id'))).toBe(true);
  });

  it('discovers models and thought_level efforts from ACP configOptions', async () => {
    const cwd = await workspace();
    const prev = process.env.HSQ_DEVIN_BIN;
    process.env.HSQ_DEVIN_BIN = bin;
    try {
      const models = await discoverDevinModels({ cwd });
      expect(models).toEqual([
        { id: 'swe-2-high', label: 'SWE-2 High', description: '', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'swe-2-1-medium', label: 'SWE-2.1 Medium', description: '', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', description: '', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
      ]);
    } finally {
      if (prev === undefined) delete process.env.HSQ_DEVIN_BIN;
      else process.env.HSQ_DEVIN_BIN = prev;
    }
  });
});
