import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { AgentSession } from '../../core/agent-runner.ts';
import { driveSeam } from '../../core/harness-parity-core.testkit.ts';
import { seamEventLog } from '../../core/seam-event-log.testkit.ts';
import { fileIncludes } from '../../file-text.testkit.ts';
import { nativeRecording, sessionWire } from '../../workflows/runner-session-wires.testkit.ts';
import { OmpRunner } from './omp-runner.ts';
import { onlyRunner, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeNativeSkillTriggers } from '../../core/runner-skill-trigger.testkit.ts';
import { ompRunner } from './definition.ts';

useRunners(onlyRunner(ompRunner, () => new OmpRunner()));
sealTestRunners();
describeNativeSkillTriggers('omp');

it('passes an omp mid-message skill token unchanged for native expansion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-mid-message-skill-'));
  const stdinFile = join(dir, 'stdin.ndjson');
  const prompt = 'Say hi, then run /skill:probe-project';
  try {
    const obs = await driveSeam('omp', 'baseline', {
      spec: { cwd: dir, userPrompt: prompt, env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_STDIN_FILE: stdinFile } },
    });
    expect(obs.failure).toBeUndefined();
    expect(obs.v1.filter(event => event.type === 'error')).toEqual([]);
    expect(obs.result.text).toContain('TRIGGER-FIXTURE');
    const input = readFileSync(stdinFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(input.filter(row => row.userText)).toEqual([{ userText: prompt, imageCount: 0 }]);
    expect(obs.v2.filter(event => event.type === 'item.completed' && event.item.kind === 'message' && event.item.role === 'user'))
      .toMatchObject([{ item: { text: prompt } }]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it.each(['human', 'agent'] as const)('correlates an omp expanded mid-turn %s trigger before its reply', async origin => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-skill-consumption-'));
  const gate = join(dir, 'release');
  const stdin = join(dir, 'stdin.ndjson');
  const consumed: string[] = [];
  let live: AgentSession | undefined;
  let heldAtReply: boolean | undefined;
  let consumedAtReply: string[] = [];
  try {
    const log = seamEventLog();
    const obs = await driveSeam('omp', 'steer-tool', log.drive({
      spec: { env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_STEER_GATE: gate, HSQ_MOCK_STDIN_FILE: stdin } },
      sessionOptions: { onAgentInputConsumed: ids => consumed.push(...ids) },
      onEvent: entry => {
        if ('v1' in entry && entry.v1.type === 'text' && entry.v1.text.includes('TRIGGER-FIXTURE')) {
          heldAtReply = live?.holdsHumanInput();
          consumedAtReply = [...consumed];
        }
      },
      whileOpen: async (session, { v1 }) => {
        live = session;
        await log.until(() => v1.some(event => event.type === 'tool-call'));
        const content = [{ type: 'skill' as const, id: 'probe-project', args: 'mid-turn </skill> arguments  ' }];
        if (origin === 'human') {
          expect(session.sendMessage(content)).toBe(true);
          expect(session.holdsHumanInput()).toBe(true);
        } else {
          const ack = session.sendAgentMessage(content, ['skill-input']);
          expect(ack).not.toBe(false);
          await ack;
        }
        // The mock admits the steer into the held turn before the gate lets that turn end.
        await fileIncludes(stdin, '"streamingBehavior":"steer"');
        writeFileSync(gate, '');
        await log.until(() => v1.some(event => event.type === 'turn-end'));
      },
    }));
    const expanded = obs.v2.filter(event => event.type === 'item.completed' && event.item.kind === 'message' && event.item.role === 'user');
    expect(expanded).toMatchObject([{ item: { skillInput: { id: expect.any(String), source: origin } } }]);
    expect(obs.v1.filter(event => event.type === 'error')).toEqual([]);
    expect(heldAtReply).toBe(false);
    expect(consumedAtReply).toEqual(origin === 'agent' ? ['skill-input'] : []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('carries opening submission identity on the omp skill item', async () => {
  const obs = await driveSeam('omp', 'baseline', {
    spec: { userPrompt: 'Attachment: /tmp/fixture.pdf', skill: { id: 'probe-project', args: 'fixture arguments  ' } },
  });
  expect(obs.v2.filter(event => event.type === 'item.completed' && event.item.kind === 'message' && event.item.role === 'user'))
    .toMatchObject([{ item: { skillInput: { id: expect.any(String), source: 'opening' } } }]);
});

it('omits resumeFallbackContextPrefix on a resumed omp session and injects it when bootstrap opens a fresh session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'omp-fallback-ctx-'));
  const argsFile = join(dir, 'args.ndjson');
  const stdinFile = join(dir, 'stdin.ndjson');
  const contextPrefix = '<cezar-context id="handoff">\n# Handoff\n</cezar-context>\n\n<cezar-context id="vision">\nOMP-FALLBACK\n</cezar-context>\n\n---\n\n';
  try {
    const first = await driveSeam('omp', 'baseline', {
      spec: { cwd: dir, userPrompt: 'start task', env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: argsFile, HSQ_MOCK_STDIN_FILE: stdinFile } },
    });
    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const resumed = await driveSeam('omp', 'baseline', {
      spec: {
        cwd: dir, userPrompt: 'keep going', resume: true, sessionId: first.result.sessionId,
        resumeFallbackContextPrefix: contextPrefix,
        env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: argsFile, HSQ_MOCK_STDIN_FILE: stdinFile },
      },
    });
    expect(resumed.v1.filter(event => event.type === 'session')).toEqual([{ type: 'session', sessionId: first.result.sessionId, resumed: true }]);
    const resumedPrompts = sessionWire('omp').prompts(nativeRecording(argsFile, stdinFile)).join('\n');
    expect(resumedPrompts).toContain('keep going');
    expect(resumedPrompts).not.toContain('OMP-FALLBACK');

    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const fallback = await driveSeam('omp', 'baseline', {
      spec: {
        cwd: dir, userPrompt: 'keep going', resume: true, sessionId: join(dir, 'empty-session.jsonl'),
        resumeFallbackContextPrefix: contextPrefix,
        env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: argsFile, HSQ_MOCK_STDIN_FILE: stdinFile, HSQ_MOCK_OMP_RESUME_MOVED: '1' },
      },
    });
    expect(fallback.v1.filter(event => event.type === 'session')).toEqual([{ type: 'session', sessionId: fallback.result.sessionId, resumed: false }]);
    const fallbackPrompts = sessionWire('omp').prompts(nativeRecording(argsFile, stdinFile)).join('\n');
    expect(fallbackPrompts).toContain('<cezar-context id="handoff">');
    expect(fallbackPrompts).toContain('OMP-FALLBACK');
    expect(fallbackPrompts).toContain('keep going');

    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const follow = seamEventLog();
    await driveSeam('omp', 'baseline', follow.drive({
      spec: {
        cwd: dir, userPrompt: 'continue opening', resume: true, sessionId: first.result.sessionId,
        resumeFallbackContextPrefix: contextPrefix,
        env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: argsFile, HSQ_MOCK_STDIN_FILE: stdinFile },
      },
      whileOpen: async (session, { v1 }) => {
        expect(session.sendMessage([{ type: 'text', text: 'immediate human follow-up' }])).toBe(true);
        expect(session.holdsHumanInput()).toBe(true);
        await follow.until(() => v1.filter(event => event.type === 'turn-end').length >= 2);
        expect(session.holdsHumanInput()).toBe(false);
      },
    }));
    expect(sessionWire('omp').prompts(nativeRecording(argsFile, stdinFile))).toEqual([
      'continue opening',
      'immediate human follow-up',
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
