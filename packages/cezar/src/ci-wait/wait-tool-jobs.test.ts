import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

type Schema = { properties: Record<string, { description?: string }> };

// Sealing the CLI is permanent. Boot the tool and its registries together for each case.
async function freshWaitTool() {
  vi.resetModules();
  await import('../features/pull-requests/boot.testkit.ts');
  await import('../features/conversations/boot.testkit.ts');
  await import('./tools.testkit.ts');
  const { waitToolDefinition } = await import('./tools.ts');
  const fields = () => (waitToolDefinition.inputSchema as Schema).properties;
  return { waitToolDefinition, fields };
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');

// `squawk_wait` names `hsq job` only while that command can run (spec
// 2026-11-26-launch-slot-and-bundled-jobs § 7). This file seals the CLI without the jobs feature.
describe('squawk_wait without the jobs feature', () => {
  it('names no job command once the sealed CLI has no job command', async () => {
    const { waitToolDefinition, fields } = await freshWaitTool();
    const { registerBuiltInCliCommands, sealBuiltInCliCommands } = await import('../built-in-cli-commands.ts');
    registerBuiltInCliCommands();
    sealBuiltInCliCommands();
    const description = waitToolDefinition.description;
    expect(description).not.toMatch(/hsq job|Long commands|job start/);
    expect(description).toContain('kind "process" wakes you when a background command ends. Pass its `pid`, and as `exit_file` a file that the command writes its exit code to');
    expect(description).toContain('For a command that is already running, or that writes its own status file somewhere else, pass only its `pid` and leave `exit_file` out.');
    expect(fields().pid!.description).toBe('kind "process": the PID of the background command.');
    expect(fields().exit_file!.description).toBe('kind "process": optional. A file that your own wrapper writes the exit code to, in $TMPDIR or the worktree, with a new name for each command. Leave it out for a command that is already running or that writes its status file somewhere else.');
  });

  it('names hsq job while the CLI table is unsealed, as a contract test or a tool server sees it', async () => {
    const { waitToolDefinition, fields } = await freshWaitTool();
    expect(waitToolDefinition.description).toContain('`hsq job start <name> -- <command> [args...]`');
    expect(fields().exit_file!.description).toContain('`hsq job start`');
    expect(fields().pid!.description).toContain('the job start command printed');
    // The text the default install sends, byte for byte (updated in hearsay-tools/squawk#5866 for the note of every kind and the repeat rule).
    expect(digest(waitToolDefinition.description)).toBe('f5203618b74dc6526a9931cdd9bffa00e2a3935ff4f1f2a00fb0c0b5ee1afc6c');
  });
});
