import { runnerDefinition } from './runner-registry.ts';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDeliveryControl, DELIVERY_PROBE, readDeliveryControl, type DeliveryControlOptions, type DeliveryKind } from '../../scripts/mock-delivery-control.mjs';
import { readMockRecords } from '../mock-records.testkit.ts';
import { sessionWire } from '../workflows/runner-session-wires.testkit.ts';
import type { WireRow } from '../workflows/native-session-wire.testkit.ts';
import type { AgentEvent, AgentSession } from './agent-runner.ts';
import { driveSeam, exemptionFor, HARNESS_ADAPTERS } from './harness-parity.testkit.ts';
import { agentEventLog, type AgentEventLog } from './agent-event-log.testkit.ts';
import { heldSignal } from './owned-input-delivery.testkit.ts';
import { httpDeliveryControlRunners } from './parity-exemptions.testkit.ts';
import type { UiEvent } from './ui-events.ts';
import { runnerGolden } from './runner-golden.testkit.ts';

// These tests exercise the native mocks as test infrastructure: ignoring a configured
// control would make delivery tests silently run the ordinary scenario.
const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), 'cez-native-delivery-')); roots.push(root);
  return root;
}
function reader(control: { path: string }, kinds: Parameters<typeof readDeliveryControl>[0] = ['reject', 'hold-ack', 'hold-response']) {
  vi.stubEnv('HSQ_MOCK_DELIVERY_CONTROL', control.path);
  return readDeliveryControl(kinds);
}

describe('native delivery control module', () => {
  it.each([
    { kind: 'hold-ack', match: '' },
    { kind: 'hold-ack', match: 'x', persistent: true },
    { kind: 'other', match: 'x' },
    { kind: 'reject', match: 'x', extra: 1 },
    { kind: 'reject', match: 'x', probe: true },
    { kind: 'hold-response', match: 'x', probe: 1 },
  ])('refuses an invalid control %j', options => {
    expect(() => createDeliveryControl(tempRoot(), options as unknown as DeliveryControlOptions)).toThrow();
  });

  it.each([
    ['an empty variable', () => ''],
    ['a relative path', () => 'control.json'],
    ['a missing file', () => join(tempRoot(), 'missing.json')],
    ['invalid JSON', () => { const path = join(tempRoot(), 'bad.json'); writeFileSync(path, '{'); return path; }],
  ])('fails closed on %s', (_name, path) => {
    vi.stubEnv('HSQ_MOCK_DELIVERY_CONTROL', path());
    expect(() => readDeliveryControl(['hold-response'])).toThrow(/^HSQ_MOCK_DELIVERY_CONTROL: /);
  });

  it('runs unconfigured on an unsupported kind until an input matches, then exits with the variable named', () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'reject', match: 'reject-owned-turn' });
    const delivery = reader(control, ['hold-response']);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
    try {
      expect(delivery.holdResponse('other')).toBeUndefined();
      expect(() => delivery.holdResponse('x reject-owned-turn')).toThrow('exit 1');
      expect(stderr).toHaveBeenCalledWith('HSQ_MOCK_DELIVERY_CONTROL: this native mock does not support reject\n');
    } finally { stderr.mockRestore(); exit.mockRestore(); }
  });

  it('claims a rejection once across readers', () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'reject', match: 'reject-owned-turn' });
    const first = reader(control), second = reader(control);
    expect(first.rejects('other')).toBe(false);
    expect(first.rejects('x reject-owned-turn')).toBe(true);
    expect(second.rejects('x reject-owned-turn')).toBe(false);
    expect(first.rejects('x reject-owned-turn')).toBe(false);
  });

  it('keeps a persistent rejection until lift', () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'reject', match: 'reject-owned-turn', persistent: true });
    const first = reader(control), second = reader(control);
    expect(first.rejects('reject-owned-turn')).toBe(true);
    expect(second.rejects('reject-owned-turn')).toBe(true);
    control.lift();
    expect(first.rejects('reject-owned-turn')).toBe(false);
    expect(second.rejects('reject-owned-turn')).toBe(false);
  });

  it('holds a matching acknowledgement until release without blocking', async () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'hold-ack', match: 'delay-owned-ack' });
    const delivery = reader(control);
    const plain = vi.fn();
    delivery.ack('other', plain);
    expect(plain).toHaveBeenCalledTimes(1);
    const held = vi.fn();
    const acknowledged = new Promise<void>(resolve => { delivery.ack('x delay-owned-ack', () => { held(); resolve(); }); });
    expect(held).not.toHaveBeenCalled();
    expect(control.held()).toBe(true);
    control.release();
    await acknowledged;
    expect(held).toHaveBeenCalledTimes(1);
    // A release is permanent: a later match is acknowledged at once.
    const later = vi.fn();
    delivery.ack('delay-owned-ack again', later);
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('holds a matching response until release', async () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'hold-response', match: 'mock:hold' });
    const delivery = reader(control);
    expect(delivery.holdResponse('other')).toBeUndefined();
    expect(control.held()).toBe(false);
    let resolved = false;
    const pending = delivery.holdResponse('mock:hold')!.then(() => { resolved = true; });
    expect(control.held()).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(resolved).toBe(false);
    control.release();
    await pending;
    expect(resolved).toBe(true);
  });

  it('probes once per hold, behind everything the current event-loop turn writes', async () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'hold-response', match: 'mock:hold', probe: true });
    const delivery = reader(control);
    const wire: string[] = [];
    const probe = () => delivery.probe(marker => wire.push(marker));
    probe();
    const pending = delivery.holdResponse('mock:hold')!;
    probe();
    probe();
    wire.push('same turn');
    await Promise.resolve().then(() => wire.push('microtask'));
    await new Promise(resolve => setImmediate(resolve));
    expect(wire).toEqual(['same turn', 'microtask', DELIVERY_PROBE]);
    control.release();
    await pending;
  });

  it('holds a steer acknowledgement by its own kind', async () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'hold-steer-ack', match: 'm' });
    const delivery = reader(control, ['hold-ack', 'hold-steer-ack']);
    const prompt = vi.fn(), steer = vi.fn();
    delivery.ack('m', prompt);
    expect(prompt).toHaveBeenCalledTimes(1);
    const acknowledged = new Promise<void>(resolve => { delivery.steerAck('m', () => { steer(); resolve(); }); });
    expect(steer).not.toHaveBeenCalled();
    control.release();
    await acknowledged;
  });

  it('applies only its own kind', async () => {
    const control = createDeliveryControl(tempRoot(), { kind: 'hold-response', match: 'm' });
    const delivery = reader(control);
    expect(delivery.rejects('m')).toBe(false);
    const send = vi.fn();
    delivery.ack('m', send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(control.held()).toBe(false);
  });
});

// What each native wire can carry. A runner that acknowledges agent input with its local write
// never sees a provider refusal or a held acknowledgement; its runners/<id>/mock.ts declares those
// kinds as the named exemptions U13 and U12.
const KIND_CRITERION: Partial<Record<DeliveryKind, string>> = { reject: 'U13', 'hold-ack': 'U12' };
const ENV_BASE = { HSQ_HANDOFF_FILE: '', HSQ_MOCK_ARGS_FILE: '' };
type Wire = { v1: readonly AgentEvent[]; v2: readonly UiEvent[] };
/** A native delivery control whose `held.when()` resolves on the mock's held-marker write. */
function deliveryControl(options: DeliveryControlOptions) {
  const native = createDeliveryControl(tempRoot(), options);
  return { ...native, held: heldSignal(native) };
}
/** A baseline turn on a fresh native subprocess, then `exercise` once it has ended. `log` waits on
 * the session's events and hints, never on a clock. */
function seam(runner: string, path: string, exercise?: (session: AgentSession, wire: Wire, log: AgentEventLog) => Promise<void>) {
  const log = agentEventLog();
  return driveSeam(runner, 'baseline', {
    spec: { env: { ...ENV_BASE, HSQ_MOCK_DELIVERY_CONTROL: path } },
    sessionOptions: log.options(),
    onEvent: entry => { if ('v1' in entry) log.push(entry.v1); },
    whileOpen: async (session, wire) => {
      session.result.then(log.settle, log.settle);
      await log.until(() => wire.v1.some(event => event.type === 'turn-end' || event.type === 'error'));
      expect(wire.v1.filter(event => event.type === 'error')).toEqual([]);
      await exercise?.(session, wire, log);
    },
  });
}
/** Wakes `log` on each file a mock writes under `dir` (its markers and records) until the returned
 * function runs. */
function wakeOnFiles(log: AgentEventLog, dir: string): () => void {
  const watcher = watch(dir, () => log.wake());
  return () => watcher.close();
}
const send = (session: AgentSession, text: string) => {
  const ack = session.sendAgentMessage([{ type: 'text', text }]);
  if (!ack) throw new Error('expected a reserved submission');
  const state = { settled: false, rejected: false };
  const done = ack.then(() => { state.settled = true; }, () => { state.settled = true; state.rejected = true; });
  return { state, done };
};
const echoed = (wire: Wire, marker: string) => wire.v1.some(event => event.type === 'text' && event.text.includes(marker));
/** Resolves once the runner has mapped the control's probe frame. The mock writes it behind every
 * frame it let out for the held input, on the wire that carries them, so an assertion that follows
 * sees what each of those frames did, settled promises included. */
async function probed(wire: Wire, log: AgentEventLog): Promise<void> {
  await log.until(() => JSON.stringify([wire.v1, wire.v2]).includes(DELIVERY_PROBE), 'the runner maps the probe frame');
  // Runs every promise reaction that a frame before the probe queued.
  await new Promise(resolve => setImmediate(resolve));
}
const turnEnds = (wire: Wire) => wire.v1.filter(event => event.type === 'turn-end').length;

describe.each(BUILT_IN_RUNNER_IDS)('%s native delivery control', runner => {
  const exempt = (kind: DeliveryKind) => KIND_CRITERION[kind] !== undefined && exemptionFor(KIND_CRITERION[kind], runner) !== undefined;

  it('rejects one matching input, and a reopened process accepts it', async () => {
    if (exempt('reject')) return;
    const rejectOnce = deliveryControl({ kind: 'reject', match: 'reject-owned-turn' });
    await seam(runner, rejectOnce.path, async (session, wire) => {
      const input = send(session, 'mock:agent-echo reject-owned-turn');
      await input.done;
      expect(input.state.rejected).toBe(true);
      expect(echoed(wire, 'reject-owned-turn')).toBe(false);
    });
    await seam(runner, rejectOnce.path, async (session, wire, log) => {
      const input = send(session, 'mock:agent-echo reject-owned-turn');
      await input.done;
      expect(input.state.rejected).toBe(false);
      await log.until(() => echoed(wire, 'reject-owned-turn') && turnEnds(wire) === 2);
    });
  }, 60_000);

  it('keeps a persistent rejection across processes until lift, without affecting another fixture', async () => {
    if (exempt('reject')) return;
    const options = { kind: 'reject', match: 'reject-owned-turn', persistent: true } as const;
    const persistent = deliveryControl(options), other = deliveryControl(options);
    const rejected = (path: string) => seam(runner, path, async session => {
      const input = send(session, 'mock:agent-echo reject-owned-turn');
      await input.done;
      expect(input.state.rejected).toBe(true);
    });
    await rejected(persistent.path);
    await rejected(persistent.path);
    persistent.lift();
    await seam(runner, persistent.path, async (session, wire, log) => {
      const input = send(session, 'mock:agent-echo reject-owned-turn');
      await input.done;
      expect(input.state.rejected).toBe(false);
      await log.until(() => echoed(wire, 'reject-owned-turn'));
    });
    await rejected(other.path);
  }, 60_000);

  it('accepts a matching input on the same process once the rejection is lifted', async () => {
    if (exempt('reject')) return;
    const persistent = deliveryControl({ kind: 'reject', match: 'reject-owned-turn', persistent: true });
    await seam(runner, persistent.path, async (session, wire, log) => {
      const rejected = send(session, 'mock:agent-echo reject-owned-turn first');
      await rejected.done;
      expect(rejected.state.rejected).toBe(true);
      persistent.lift();
      // A runner that fails its session on a rejected input (OpenCode's rejected prompt POST) needs a
      // reopened process for the retry (the cell above); the others keep the session open.
      if (runnerGolden(runner, 'rejectedAgentInput') === 'ends-session') { expect(session.sendAgentMessage([{ type: 'text', text: 'retry' }])).toBe(false); return; }
      const accepted = send(session, 'mock:agent-echo reject-owned-turn second');
      await accepted.done;
      expect(accepted.state.rejected).toBe(false);
      await log.until(() => echoed(wire, 'reject-owned-turn second'));
    });
  }, 60_000);

  it('holds the acknowledgement until release, then accepts later matches at once', async () => {
    if (exempt('hold-ack')) return;
    const holdAck = deliveryControl({ kind: 'hold-ack', match: 'delay-owned-ack' });
    await seam(runner, holdAck.path, async (session, wire, log) => {
      const input = send(session, 'mock:agent-echo delay-owned-ack');
      await holdAck.held.when();
      if (runnerDefinition(runner).mock.promptResponseEndsTurn) {
        // The mock holds the response that ends the turn; the turn's first agent work already
        // acknowledged the prompt.
        await log.until(() => echoed(wire, 'delay-owned-ack'));
        await input.done;
        expect(input.state.rejected).toBe(false);
        expect(turnEnds(wire)).toBe(1);
        holdAck.release();
      } else {
        // The turn's content and its end follow on the wire while the ACK is held, so the runner
        // has read past the point where it could settle the input.
        await log.until(() => echoed(wire, 'delay-owned-ack') && turnEnds(wire) === 2);
        expect(input.state.settled).toBe(false);
        holdAck.release();
        await input.done;
        expect(input.state.rejected).toBe(false);
      }
      await log.until(() => echoed(wire, 'delay-owned-ack') && turnEnds(wire) === 2);
    });
    await seam(runner, holdAck.path, async (session, wire, log) => {
      const input = send(session, 'mock:agent-echo delay-owned-ack');
      await input.done;
      await log.until(() => echoed(wire, 'delay-owned-ack'));
    });
  }, 60_000);

  it('admits the input but sends no turn content until release', async () => {
    const holdResponse = deliveryControl({ kind: 'hold-response', match: 'hold-owned-response', probe: true });
    await seam(runner, holdResponse.path, async (session, wire, log) => {
      const input = send(session, 'mock:agent-echo hold-owned-response');
      await holdResponse.held.when();
      await probed(wire, log);
      // ACP acknowledges an idle prompt at its turn's first agent work, which is held here.
      if (runnerDefinition(runner).mock.promptResponseEndsTurn) expect(input.state.settled).toBe(false);
      else {
        // The input is admitted while its content is held.
        await input.done;
        expect(input.state.rejected).toBe(false);
      }
      expect(echoed(wire, 'hold-owned-response')).toBe(false);
      expect(turnEnds(wire)).toBe(1);
      holdResponse.release();
      await input.done;
      expect(input.state.rejected).toBe(false);
      await log.until(() => echoed(wire, 'hold-owned-response') && turnEnds(wire) === 2);
      // A release is permanent: a later matching input on the same process is not held.
      const later = send(session, 'mock:agent-echo hold-owned-response later');
      await later.done;
      await log.until(() => echoed(wire, 'hold-owned-response later') && turnEnds(wire) === 3);
    });
    await seam(runner, holdResponse.path, async (session, wire, log) => {
      const reopened = send(session, 'mock:agent-echo hold-owned-response reopened');
      await reopened.done;
      await log.until(() => echoed(wire, 'hold-owned-response reopened'));
    });
  }, 60_000);

  for (const kind of ['reject', 'hold-ack'] as const) {
    const criterion = KIND_CRITERION[kind]!;
    if (exempt(kind)) it(`${kind} is the named exemption ${criterion}, and the mock fails closed`, async () => {
      expect(exemptionFor(criterion, runner)?.kind).toBe('capability-absent');
      const unsupported = deliveryControl({ kind, match: 'unsupported-control' });
      // Unmatched inputs run as if unconfigured: a mixed-runner fixture reaches this mock too.
      expect((await driveSeam(runner, 'baseline', { spec: { env: { ...ENV_BASE, HSQ_MOCK_DELIVERY_CONTROL: unsupported.path } } }))
        .v1.some(event => event.type === 'turn-end')).toBe(true);
      const observation = await driveSeam(runner, 'baseline', {
        spec: { userPrompt: 'mock:agent-echo unsupported-control', env: { ...ENV_BASE, HSQ_MOCK_DELIVERY_CONTROL: unsupported.path } } });
      expect(observation.v1.some(event => event.type === 'turn-end')).toBe(false);
      expect(JSON.stringify(observation)).toContain(`HSQ_MOCK_DELIVERY_CONTROL: this native mock does not support ${kind}`);
    }, 60_000);
  }

  it('fails closed on a malformed control and never completes a turn', async () => {
    const path = join(tempRoot(), 'native-delivery-control.json');
    writeFileSync(path, '{');
    const observation = await driveSeam(runner, 'baseline', { spec: { env: { ...ENV_BASE, HSQ_MOCK_DELIVERY_CONTROL: path } } });
    expect(observation.v1.some(event => event.type === 'turn-end')).toBe(false);
    expect(JSON.stringify(observation)).toContain('HSQ_MOCK_DELIVERY_CONTROL');
  }, 60_000);
});

it('fails closed on an empty control variable', async () => {
  const observation = await driveSeam(BUILT_IN_RUNNER_IDS[0]!, 'baseline', { spec: { env: { ...ENV_BASE, HSQ_MOCK_DELIVERY_CONTROL: '' } } });
  expect(observation.v1.some(event => event.type === 'turn-end')).toBe(false);
  expect(JSON.stringify(observation)).toContain('HSQ_MOCK_DELIVERY_CONTROL');
}, 60_000);

// Scenario branches that answer a prompt before the ordinary turn: a configured control still
// decides their admission and acknowledgement, or it would fall through to a successful turn.
describe('controls reach every scenario branch', () => {
  it.each([
    ['pi', 'mock:autonomous reject-owned-turn'],
    ['omp', 'mock:ack-only reject-owned-turn'],
  ] as const)('%s rejects %s', async (runner, text) => {
    const rejectOnce = createDeliveryControl(tempRoot(), { kind: 'reject', match: 'reject-owned-turn' });
    await seam(runner, rejectOnce.path, async session => {
      const input = send(session, text);
      await input.done;
      expect(input.state.rejected).toBe(true);
    });
  }, 60_000);

  it.each([
    ['pi', 'mock:autonomous delay-owned-ack'],
    ['omp', 'mock:ack-only delay-owned-ack'],
    ['omp', 'mock:deferred-turn-start delay-owned-ack'],
  ] as const)('%s holds the acknowledgement of %s', async (runner, text) => {
    const holdAck = deliveryControl({ kind: 'hold-ack', match: 'delay-owned-ack', probe: true });
    await seam(runner, holdAck.path, async (session, wire, log) => {
      const input = send(session, text);
      await holdAck.held.when();
      await probed(wire, log);
      expect(input.state.settled).toBe(false);
      holdAck.release();
      await input.done;
      expect(input.state.rejected).toBe(false);
    });
  }, 60_000);

  it('pi holds the response of mock:autonomous', async () => {
    const holdResponse = deliveryControl({ kind: 'hold-response', match: 'hold-owned-response', probe: true });
    await seam('pi', holdResponse.path, async (session, wire, log) => {
      const input = send(session, 'mock:autonomous hold-owned-response');
      await holdResponse.held.when();
      await input.done;
      await probed(wire, log);
      expect(turnEnds(wire)).toBe(1);
      holdResponse.release();
      await log.until(() => turnEnds(wire) === 2);
    });
  }, 60_000);
});

describe.each(httpDeliveryControlRunners())('%s HTTP delivery control', runner => {
  it('matches the prompt text, not its JSON encoding', async () => {
    const persistent = createDeliveryControl(tempRoot(), { kind: 'reject', match: 'line one\nline "two"', persistent: true });
    await seam(runner, persistent.path, async session => {
      const input = send(session, 'mock:agent-echo line one\nline "two"');
      await input.done;
      expect(input.state.rejected).toBe(true);
    });
  }, 60_000);

  // hearsay-tools/cezarion#2127: busy input uses a different native HTTP acknowledgement.
  it('holds a busy input acknowledgement through the native turn end', async () => {
    const holdAck = deliveryControl({ kind: 'hold-ack', match: 'delay-owned-ack' });
    const releaseTurn = join(tempRoot(), 'release-turn');
    const requests = join(tempRoot(), 'requests.ndjson');
    const log = agentEventLog();
    await driveSeam(runner, 'hold-gated', {
      spec: { env: { ...ENV_BASE, HSQ_MOCK_DELIVERY_CONTROL: holdAck.path,
        HSQ_MOCK_RELEASE_FILE: releaseTurn, HSQ_MOCK_ARGS_FILE: requests } },
      sessionOptions: log.options(),
      onEvent: entry => { if ('v1' in entry) log.push(entry.v1); },
      whileOpen: async (session, wire) => {
        session.result.then(log.settle, log.settle);
        // The mock writes its request records and the held marker in these directories.
        const stopWatching = [wakeOnFiles(log, dirname(requests)), wakeOnFiles(log, dirname(holdAck.path))];
        try {
          // The native request record proves the opening turn reached the server. Its
          // content stays behind releaseTurn, so host load cannot end it before the steer.
          await log.until(() => existsSync(requests) && sessionWire(runner).started(readMockRecords<WireRow>(requests)));
          const input = send(session, 'busy delay-owned-ack');
          void input.done.then(log.wake);
          try {
            await log.until(() => holdAck.held() || input.state.settled);
            writeFileSync(releaseTurn, '');
            await log.until(() => turnEnds(wire) === 1);
            expect(input.state.settled).toBe(false);
            expect(holdAck.held()).toBe(true);
            expect(echoed(wire, 'busy delay-owned-ack')).toBe(true);
          } finally { writeFileSync(releaseTurn, ''); holdAck.release(); }
          await input.done;
          expect(input.state.rejected).toBe(false);
        } finally { for (const stop of stopWatching) stop(); }
      },
    });
  }, 60_000);
});

// A held response keeps pi's prompt queue in order: the next prompt's turn and user message
// follow the held turn's settlement, exactly as on an unconfigured wire.
it('pi keeps turn framing for a prompt queued behind a held response', async () => {
  const frames = async (env: Record<string, string>, control?: { path: string; held(): boolean; release(): void }) => {
    const child = spawn(process.execPath, [HARNESS_ADAPTERS.pi!.mockBin, '--mode', 'rpc'], {
      cwd: tempRoot(), env: { ...process.env, ...ENV_BASE, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    const lines: Array<Record<string, unknown>> = [];
    const settledTwice = () => lines.filter(frame => frame.type === 'agent_settled').length === 2;
    // Each stdout chunk checks the frames again; a child that closes first fails the wait.
    const framed = new Promise<void>((resolve, reject) => {
      let buffer = '';
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString();
        for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
          const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
          try { lines.push(JSON.parse(line)); } catch { /* not a frame */ }
        }
        if (settledTwice()) resolve();
      });
      child.once('close', () => reject(new Error(`pi mock closed before two agent_settled frames: ${JSON.stringify(lines.map(frame => frame.type))}`)));
    });
    try {
      for (const [id, text] of [['p1', 'mock:agent-echo held one'], ['p2', 'mock:agent-echo held two']]) {
        child.stdin.write(`${JSON.stringify({ id, type: 'prompt', message: text })}\n`);
      }
      if (control) {
        // The mock writes its held marker in the control's directory. A child that closes before
        // it rejects `framed`, which ends this wait too.
        const marker = watch(dirname(control.path));
        try {
          await Promise.race([framed, new Promise<void>(resolve => {
            marker.on('change', () => { if (control.held()) resolve(); });
            if (control.held()) resolve();
          })]);
        } finally { marker.close(); }
        // Frames that settle without the hold would compare two ordinary runs.
        expect(control.held(), 'the mock held the first prompt').toBe(true);
        control.release();
      }
      await framed;
      return lines.flatMap(frame => {
        if (['agent_start', 'turn_start', 'agent_settled'].includes(String(frame.type))) return [String(frame.type)];
        const message = frame.message as { role?: string; content?: Array<{ text?: string }> } | undefined;
        return frame.type === 'message_start' && message?.role === 'user' ? [`user:${message.content?.[0]?.text}`] : [];
      });
    } finally { child.kill(); }
  };
  const ordinary = await frames({});
  const hold = deliveryControl({ kind: 'hold-response', match: 'held one' });
  expect(await frames({ HSQ_MOCK_DELIVERY_CONTROL: hold.path }, hold)).toEqual(ordinary);
  expect(ordinary.filter(frame => frame.startsWith('user:'))).toEqual(['user:mock:agent-echo held one', 'user:mock:agent-echo held two']);
}, 60_000);
