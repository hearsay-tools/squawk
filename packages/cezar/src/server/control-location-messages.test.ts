import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { describe, expect, it } from 'vitest';
import { taskHelp } from '../task-cli/cli.ts';
import { unavailableProviderMessage } from './provider-action-gate.ts';
import { registerBundledRunners } from '../core/bundled-runners.testkit.ts';

await registerBundledRunners();
sealTestRunners();

// Full literals from 8dfacd3d0: changing the source of a location must not change messages.
describe('control direction message bytes', () => {
  it('preserves the CLI help line', () => {
    expect(taskHelp().split('\n')).toContain('notify: start notifies the task webhook set in Settings → General only with --notify;');
  });

  it('preserves both provider refusals', () => {
    expect(unavailableProviderMessage(['codex'], {
      providers: [{ provider: 'codex', status: 'connected', enabled: false }],
    })).toBe('Codex is disabled. Enable it in Settings → Agent defaults → Providers.');
    expect(unavailableProviderMessage(['codex'], {
      providers: [{ provider: 'codex', status: 'disconnected', enabled: true }],
    })).toBe('Codex credentials are unavailable. Authorize it in Settings → Agent defaults → Providers.');
  });
});
