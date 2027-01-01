import { describe, expect, it } from 'vitest';
import type { AgentEvent } from './agent-runner.ts';
import { settlePiFamilyExit, type PiFamilyExit } from './pi-rpc-turn.ts';
import { ompRpcError, piRpcError } from './pi-rpc-wire.ts';
import { ompRequestedTools } from './runner-tool-grants.ts';
import type { UiEvent } from './ui-events.ts';

// The OMP runner is the plugin hearsay-tools/squawk-plugin-omp. It reads these through the plugin kit,
// and no built-in runner calls them, so this file is their only test here.

describe('ompRequestedTools', () => {
  const defaults = ['read', 'edit'];

  it('leaves the OMP default set alone for an unset grant, and names it when a bash allowlist must leave bash out', () => {
    expect(ompRequestedTools({ kind: 'unset' }, defaults)).toBeUndefined();
    expect(ompRequestedTools({ kind: 'unset', bashAllowlist: [] }, defaults)).toBeUndefined();
    expect(ompRequestedTools({ kind: 'unset', bashAllowlist: ['git status'] }, defaults)).toBe(defaults);
  });

  it.each(['step-default', 'inherited', 'explicit'] as const)('asks for the list of a %s grant, an empty one included', (kind) => {
    expect(ompRequestedTools({ kind, tools: ['Read'] }, defaults)).toEqual(['Read']);
    expect(ompRequestedTools({ kind, tools: [] }, defaults)).toEqual([]);
  });
});

describe('ompRpcError', () => {
  it('reads the error that OMP sends as a string, and every other shape as pi does', () => {
    expect(ompRpcError({ error: 'No model', message: 'other' })).toBe('No model');
    expect(piRpcError({ error: 'No model', message: 'other' })).toBe('other');
    expect(ompRpcError({ error: { message: 'bad model' } })).toBe('bad model');
    expect(ompRpcError({ command: 'set_model' })).toBe('omp RPC command set_model failed');
    expect(ompRpcError({})).toBe('omp RPC command unknown failed');
  });
});

describe('the Pi-family session core under the OMP name', () => {
  function settle(over: Partial<PiFamilyExit>) {
    const events: AgentEvent[] = [];
    const ui: UiEvent[] = [];
    const run = () => settlePiFamilyExit({
      cli: 'omp', settleEvent: 'session_settled', exitCode: 0, signalCode: null, terminatedBySquawk: false, timedOut: false,
      limitMs: 60_000, stderr: [], stderrDetail: stderr => stderr.trim(), turnOpen: false, tokensUsed: 1, stopReason: 'end_turn',
      emitUi: event => ui.push(event), onEvent: event => events.push(event), result: () => ({ text: '', tokensUsed: 1, toolCalls: [] }), ...over,
    });
    return { run, events, ui };
  }

  it('names OMP and its settle event when the stream ends inside a turn', () => {
    const { run, events, ui } = settle({ turnOpen: true, tokensUsed: 0 });
    run();
    expect(events).toEqual([
      { type: 'note', message: 'omp RPC session ended before session_settled' },
      { type: 'note', message: 'token usage not reported by omp CLI' },
      { type: 'done' },
    ]);
    expect(ui).toEqual([{ type: 'session.ended', reason: 'end_turn' }]);
  });

  it('names OMP in a timeout, a stray signal and a failed exit', () => {
    const timeout = settle({ timedOut: true });
    timeout.run();
    expect(timeout.events).toEqual([{ type: 'error', message: 'omp CLI timed out after 1m and was killed' }, { type: 'done' }]);
    expect(settle({ exitCode: null, signalCode: 'SIGKILL' }).run).toThrow('omp CLI was killed by signal SIGKILL');
    expect(settle({ exitCode: 2, stderr: ['No model\n'] }).run).toThrow('omp CLI exited with code 2 — No model');
  });
});
