import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { openWebhookHost, type WebhookHost } from './host.testkit.ts';
import { agentWebhooksPrompt } from './prompt.ts';

let kit: WebhookHost;
afterEach(() => kit?.close());

describe('the text', () => {
  it('is absent when no webhook is exposed, so the default prompt is unchanged', () => {
    expect(agentWebhooksPrompt('hsq webhook', [])).toBeUndefined();
  });

  it('lists each webhook with its description on one line, and the send and list commands', () => {
    const text = agentWebhooksPrompt('hsq webhook', [
      { id: 'a', name: 'Friction reports', description: 'Tool friction.\n\nInstead of a GitHub issue.' },
      { id: 'b', name: 'Status' },
    ])!;
    expect(text.split('\n')[0]).toBe('## Project webhooks');
    expect(text).toContain('- "Friction reports": Tool friction. Instead of a GitHub issue.\n- "Status"\n');
    expect(text).toContain("hsq webhook send '<name>' --message-file <report.md>");
    expect(text).toContain('hsq webhook list prints the current list');
  });
});

describe('the part of a session prompt', () => {
  const webhook = (id: string, extra: Record<string, unknown>) => ({ id, name: id, url: `https://${id}.example/hook`, token: 'never-in-a-prompt', tasks: false, ...extra });
  const friction = webhook('friction', { name: 'Friction reports', description: 'Friction you hit with tools.\nNot GitHub issues.', agent: true });
  const promptOf = async (webhooks: unknown[], options?: { cockpit: boolean }) => {
    kit = await openWebhookHost({ webhooks });
    return kit.host.launchPrompt((await kit.host.seedRun()).id, options);
  };

  it('names the exposed webhooks and an absolute command, never an address or a token', async () => {
    const prompt = await promptOf([friction, webhook('tasks', { name: 'Task bot', agent: false })]);
    expect(prompt).toContain('- "Friction reports": Friction you hit with tools. Not GitHub issues.');
    expect(prompt).not.toMatch(/Task bot|\.example|never-in-a-prompt/);
    const entry = /'([^']+index\.(?:ts|js))' webhook send /.exec(prompt)?.[1];
    expect(entry && existsSync(entry)).toBe(true);
  });

  it('is absent when no webhook is exposed to agents', async () => {
    expect(await promptOf([webhook('tasks', { agent: false })])).toBe('');
  });

  it('is absent without a cockpit to send through', async () => {
    expect(await promptOf([friction], { cockpit: false })).toBe('');
  });
});
