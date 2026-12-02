import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { driveSeam } from '../../core/harness-parity-core.testkit.ts';
import { nativeRecording, sessionWire } from '../../workflows/runner-session-wires.testkit.ts';
import { OpencodeServerRunner } from './opencode-server-runner.ts';
import { onlyRunner, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeNativeSkillTriggers } from '../../core/runner-skill-trigger.testkit.ts';
import { opencodeRunner } from './definition.ts';

useRunners(onlyRunner(opencodeRunner, () => new OpencodeServerRunner()));
sealTestRunners();
describeNativeSkillTriggers('opencode');


it('reports a fresh session once when the requested native session is missing', async () => {
  const obs = await driveSeam('opencode', 'baseline', {
    spec: { resume: true, sessionId: 'ses_missing_skill', userPrompt: '', skill: { id: 'probe-project', args: 'fresh arguments' } },
  });
  expect(obs.v1.filter(event => event.type === 'session')).toEqual([
    { type: 'session', sessionId: obs.result.sessionId, resumed: false },
  ]);
  expect(obs.result.sessionId).not.toBe('ses_missing_skill');
  expect(obs.result.text).toContain('TRIGGER-FIXTURE');
});

it('omits resumeFallbackContextPrefix on a resumed session and injects it on a 404 lost-session fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-fallback-ctx-'));
  const argsFile = join(dir, 'args.ndjson');
  const stdinFile = join(dir, 'stdin.ndjson');
  const contextPrefix = '<cezar-context id="handoff">\n# Handoff\n</cezar-context>\n\n<cezar-context id="vision">\nOPENCODE-FALLBACK\n</cezar-context>\n\n---\n\n';
  try {
    const first = await driveSeam('opencode', 'baseline', {
      spec: { cwd: dir, userPrompt: 'start task', env: { CEZ_HANDOFF_FILE: '', CEZ_MOCK_ARGS_FILE: argsFile, CEZ_MOCK_STDIN_FILE: stdinFile } },
    });
    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const resumed = await driveSeam('opencode', 'baseline', {
      spec: {
        cwd: dir, userPrompt: 'keep going', resume: true, sessionId: first.result.sessionId,
        resumeFallbackContextPrefix: contextPrefix,
        env: { CEZ_HANDOFF_FILE: '', CEZ_MOCK_ARGS_FILE: argsFile, CEZ_MOCK_STDIN_FILE: stdinFile },
      },
    });
    expect(resumed.v1.filter(event => event.type === 'session')).toEqual([{ type: 'session', sessionId: first.result.sessionId, resumed: true }]);
    const resumedPrompts = sessionWire('opencode').prompts(nativeRecording(argsFile, stdinFile)).join('\n');
    expect(resumedPrompts).toContain('keep going');
    expect(resumedPrompts).not.toContain('OPENCODE-FALLBACK');
    expect(resumedPrompts).not.toContain('<cezar-context');

    for (const file of [argsFile, stdinFile]) writeFileSync(file, '');
    const fallback = await driveSeam('opencode', 'baseline', {
      spec: {
        cwd: dir, userPrompt: 'keep going', resume: true, sessionId: 'ses_missing_context',
        resumeFallbackContextPrefix: contextPrefix,
        env: { CEZ_HANDOFF_FILE: '', CEZ_MOCK_ARGS_FILE: argsFile, CEZ_MOCK_STDIN_FILE: stdinFile },
      },
    });
    expect(fallback.v1.filter(event => event.type === 'session')).toEqual([{ type: 'session', sessionId: fallback.result.sessionId, resumed: false }]);
    const fallbackPrompts = sessionWire('opencode').prompts(nativeRecording(argsFile, stdinFile)).join('\n');
    expect(fallbackPrompts).toContain('<cezar-context id="handoff">');
    expect(fallbackPrompts).toContain('OPENCODE-FALLBACK');
    expect(fallbackPrompts).toContain('keep going');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
