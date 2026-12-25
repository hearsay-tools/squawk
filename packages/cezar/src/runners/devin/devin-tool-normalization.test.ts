import { describe, expect, it } from 'vitest';
import { devinTool, devinMcpTool, devinNativeToolName } from './tool-normalization.ts';
import { devinUsage } from './usage.ts';
import { devinLogin } from './login-probe.ts';

describe('devin tool normalization', () => {
  it('normalizes cognition.ai/inferenceToolName exec + terminal_exit + content text', () => {
    const start = devinTool({
      toolCallId: 'exec:0#abc',
      title: 'Ran echo',
      kind: 'execute',
      rawInput: { command: 'echo hello-acp', cwd: '/tmp' },
      _meta: { 'cognition.ai/inferenceToolName': 'exec' },
    });
    expect(start).toEqual({ name: 'Bash', input: { command: 'echo hello-acp', cwd: '/tmp' } });

    const done = devinTool({
      toolCallId: 'exec:0#abc',
      status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: 'hello-acp' } }],
      _meta: { 'cognition.ai/inferenceToolName': 'exec', terminal_exit: { exit_code: 0, signal: null } },
    });
    expect(done).toEqual({ name: 'Bash', output: 'hello-acp', exitCode: 0 });
  });

  it('extracts native tool names from toolCallId prefix and MCP prefixes', () => {
    expect(devinNativeToolName({ toolCallId: 'read_file:1#deadbeef' })).toBe('read_file');
    expect(devinMcpTool({ name: 'mcp_squawk_squawk_done' })).toEqual({ server: 'squawk', tool: 'squawk_done' });
    expect(devinMcpTool({ name: 'mcp__squawk__squawk_wait' })).toEqual({ server: 'squawk', tool: 'squawk_wait' });
    expect(devinMcpTool({ name: 'squawk__squawk_ask' })).toEqual({ server: 'squawk', tool: 'squawk_ask' });
    expect(devinTool({ name: 'mcp_squawk_squawk_done' })).toEqual({ name: 'squawk_done', title: 'squawk_done' });
  });

  it('normalizes ACP prompt usage payloads', () => {
    expect(devinUsage({ totalTokens: 120, inputTokens: 100, outputTokens: 20, cachedReadTokens: 80 })).toEqual({
      input: 100, output: 20, total: 120, cacheRead: 80,
    });
    expect(devinUsage({ bad: true })).toBeUndefined();
  });

  it('parses devin auth status output and env keys', async () => {
    expect(devinLogin.parse({ stdout: 'Logged in (via Devin).\n', stderr: '', exitCode: 0 })).toBe('connected');
    expect(devinLogin.parse({ stdout: 'Not logged in.\n', stderr: '', exitCode: 0 })).toBe('disconnected');
    expect(await devinLogin.inspect?.({ stdout: 'Not logged in.\n', stderr: '', exitCode: 0 }, { DEVIN_API_KEY: 'sk-test' })).toBe('connected');
    expect(devinLogin.parse({ stdout: '', stderr: 'boom', exitCode: 1 })).toBeNull();
  });
});
