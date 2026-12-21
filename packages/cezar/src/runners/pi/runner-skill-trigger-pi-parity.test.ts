import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { AgentSession } from '../../core/agent-runner.ts';
import { driveSeam } from '../../core/harness-parity-core.testkit.ts';
import { seamEventLog } from '../../core/seam-event-log.testkit.ts';
import { fileIncludes } from '../../file-text.testkit.ts';
import { nativeRecording, sessionWire } from '../../workflows/runner-session-wires.testkit.ts';
import { PiRunner } from './pi-runner.ts';
import { onlyRunner, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeNativeSkillTriggers } from '../../core/runner-skill-trigger.testkit.ts';
import { piRunner } from './definition.ts';

useRunners(onlyRunner(piRunner, () => new PiRunner()));
sealTestRunners();
describeNativeSkillTriggers('pi');


it.each(['human', 'agent'] as const)('correlates a pi expanded mid-turn %s trigger before its reply', async origin => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-skill-consumption-'));
  const gate = join(dir, 'release');
  const stdin = join(dir, 'stdin.ndjson');
  const consumed: string[] = [];
  let live: AgentSession | undefined;
  let heldAtReply: boolean | undefined;
  let consumedAtReply: string[] = [];
  try {
    const log = seamEventLog();
    const obs = await driveSeam('pi', 'steer-tool', log.drive({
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
    expect(obs.v1.filter(event => event.type === 'error')).toEqual([]);
    expect(heldAtReply).toBe(false);
    expect(consumedAtReply).toEqual(origin === 'agent' ? ['skill-input'] : []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('omits resumeFallbackContextPrefix on a resumed pi session and injects it when bootstrap opens a fresh session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-fallback-ctx-'));
  const argsFile = join(dir, 'args.ndjson');
  const stdinFile = join(dir, 'stdin.ndjson');
  const contextPrefix = '<cezar-context id="handoff">\n# Handoff\n</cezar-context>\n\n<cezar-context id="vision">\nPI-FALLBACK\n</cezar-context>\n\n---\n\n';
  try {
    const first = await driveSeam('pi', 'baseline', {
      spec: { cwd: dir, userPrompt: 'start task', env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: argsFile, HSQ_MOCK_STDIN_FILE: stdinFile } },
    });
    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const resumed = await driveSeam('pi', 'baseline', {
      spec: {
        cwd: dir, userPrompt: 'keep going', resume: true, sessionId: first.result.sessionId,
        resumeFallbackContextPrefix: contextPrefix,
        env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: argsFile, HSQ_MOCK_STDIN_FILE: stdinFile },
      },
    });
    expect(resumed.v1.filter(event => event.type === 'session')).toEqual([{ type: 'session', sessionId: first.result.sessionId, resumed: true }]);
    const resumedPrompts = sessionWire('pi').prompts(nativeRecording(argsFile, stdinFile)).join('\n');
    expect(resumedPrompts).toContain('keep going');
    expect(resumedPrompts).not.toContain('PI-FALLBACK');

    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const fallback = await driveSeam('pi', 'baseline', {
      spec: {
        cwd: dir, userPrompt: 'keep going', resume: true, sessionId: join(dir, 'empty-session.jsonl'),
        resumeFallbackContextPrefix: contextPrefix,
        env: { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: argsFile, HSQ_MOCK_STDIN_FILE: stdinFile },
      },
    });
    expect(fallback.v1.filter(event => event.type === 'session')).toEqual([{ type: 'session', sessionId: fallback.result.sessionId, resumed: false }]);
    const fallbackPrompts = sessionWire('pi').prompts(nativeRecording(argsFile, stdinFile)).join('\n');
    expect(fallbackPrompts).toContain('<cezar-context id="handoff">');
    expect(fallbackPrompts).toContain('PI-FALLBACK');
    expect(fallbackPrompts).toContain('keep going');

    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const follow = seamEventLog();
    await driveSeam('pi', 'baseline', follow.drive({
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
    expect(sessionWire('pi').prompts(nativeRecording(argsFile, stdinFile))).toEqual([
      'continue opening',
      'immediate human follow-up',
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
