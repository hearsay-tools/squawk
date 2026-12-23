import { expect, it } from 'vitest';
import { ENTRY_STABILITY, markStability, readStabilityMark } from './public-entries.ts';

const entriesOf = (stability: string) => [...ENTRY_STABILITY].filter(([, value]) => value === stability).map(([key]) => key).sort();

it('classifies the entries as the specs 2026-12-21-installable-plugins and 2026-12-22-webhooks-external-plugin list them', () => {
  expect(entriesOf('stable')).toEqual([
    './cockpit-kit', './cockpit-kit/test', './plugin', './plugin/cli', './plugin/contract/attention-constants',
    './plugin/contract/project-limits', './plugin/contract/zoned-time', './plugin/feature', './plugin/test',
  ]);
  expect(entriesOf('unstable').filter(key => !key.startsWith('./plugin/contract/'))).toEqual([
    './plugin/acp', './plugin/contract', './plugin/managed-cli', './plugin/model-settings', './plugin/pi-rpc', './plugin/runtime',
  ]);
  expect(entriesOf('not a plugin entry')).toEqual(['.', './app-type', './package.json']);
});

it('writes one mark, also when a build marks the same file again', () => {
  const marked = markStability('/** Notes. */\nexport {};\n', 'unstable');
  expect(readStabilityMark(marked)).toBe('unstable');
  expect(markStability(marked, 'stable')).toBe('/** @stability stable */\n/** Notes. */\nexport {};\n');
  expect(readStabilityMark('/** Notes. */\nexport {};\n')).toBeUndefined();
});
