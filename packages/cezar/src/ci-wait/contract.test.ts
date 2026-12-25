import '../features/pull-requests/boot.testkit.ts';
import '../features/automations/agent-tools.testkit.ts';
import '../features/conversations/boot.testkit.ts';
import '../features/preview/agent-tools.testkit.ts';
import './tools.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { WAIT_KIND } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { request } from 'node:http';
import { ciWaitRequestSchema, ciWaitSchema, ciWaitResultSchema, ciWaitReceiptSchema } from '@open-mercato/cezar-contract/ci-wait';
import { previewServeResultSchema, type PreviewServeRequest, type PreviewServeResult } from '@open-mercato/cezar-contract/preview';
import { type SquawkWaitAnswer, squawkWaitRequestSchema } from '@open-mercato/cezar-contract/wait-tools';
import { squawkServerInstructions, squawkToolEnvNames, squawkTools, actionToolDefinition, askToolDefinition, doneToolDefinition, waitToolDefinition, waitAnswerHint } from './tools.ts';
import { waitInvalidInput } from './errors.ts';

describe('CI wait contract', () => {
  it('accepts standing watch upsert, rejects removed merge_or_blocked, and requires bounded evidence for blocked results only', () => {
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr: 'https://github.com/org/repo/pull/12', until: 'merge_or_blocked' }).success).toBe(false);
    const standingParsed = squawkWaitRequestSchema.parse({
      kind: WAIT_KIND.pr, pr: 'https://github.com/org/repo/pull/12',
      watch: { wake_on: ['checks_settled', 'feedback', 'merge_blocked'], checks: 'all', seen: 'v1:e30' },
    });
    expect(standingParsed).toMatchObject({ watch: { wake_on: ['checks_settled', 'feedback', 'merge_blocked'], checks: 'all', seen: 'v1:e30' } });
    expect(squawkWaitRequestSchema.parse(standingParsed)).toEqual(standingParsed);
    expect(squawkWaitRequestSchema.safeParse({
      kind: WAIT_KIND.pr, pr: 'https://github.com/org/repo/pull/12',
      watch: { wake_on: ['feedback', 'feedback'] },
    }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr: 'https://github.com/org/repo/pull/12', until: 'merge', watch: { wake_on: ['feedback'] } }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr: 'https://github.com/org/repo/pull/12', wake_on_conflict: false, watch: { wake_on: ['feedback'] } }).success).toBe(false);
    expect(squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.pr, pr: 'https://github.com/org/repo/pull/12', checks: 'all', watch: { wake_on: ['feedback'] } }).success).toBe(false);
    const blocked = { outcome: 'blocked', headSha: 'a'.repeat(40), observedAt: new Date().toISOString(), checks: [], totalChecks: 0, truncated: false,
      mergeBlock: { reason: 'no_pending_merge', isInMergeQueue: false, autoMergeEnabled: false,
        event: { kind: 'queue_removal', createdAt: '2026-11-04T06:33:39Z', reason: 'failed_checks' } } };
    expect(ciWaitResultSchema.parse(blocked)).toEqual(blocked);
    const { mergeBlock, ...withoutEvidence } = blocked;
    expect(ciWaitResultSchema.safeParse(withoutEvidence).success).toBe(false);
    expect(ciWaitResultSchema.safeParse({ ...blocked, outcome: 'merged' }).success).toBe(false);
    expect(ciWaitResultSchema.safeParse({ ...blocked, mergeBlock: { ...mergeBlock, event: { ...mergeBlock.event, reason: 'x'.repeat(257) } } }).success).toBe(false);
  });
  it('defaults timeout and rejects model-supplied authority and malformed PR URLs', () => {
    expect(ciWaitRequestSchema.parse({ pr: 'https://github.com/org/repo/pull/12' })).toEqual({ pr: 'https://github.com/org/repo/pull/12', until: 'checks', wake_on_conflict: true, checks: 'required', timeout_seconds: 1800 });
    expect(ciWaitRequestSchema.safeParse({ pr: 'https://github.com/org/repo/pull/12', checks: 'some' }).success).toBe(false);
    for (const pr of ['http://github.com/a/b/pull/1', 'https://user@github.com/a/b/pull/1', 'https://github.com:443/a/b/pull/1', 'https://github.com/a/b/pull/0', 'https://github.com/a/b/pull/1?q=x', 'https://github.com/a/b/pull/1#x', 'https://github.com/a/b/pull/1/', 'https://github.com/a/b/pull/9007199254740993']) {
      expect(ciWaitRequestSchema.safeParse({ pr }).success, pr).toBe(false);
    }
    for (const timeout_seconds of [0, 7201, 1.5]) expect(ciWaitRequestSchema.safeParse({ pr: 'https://github.com/a/b/pull/1', timeout_seconds }).success).toBe(false);
    expect(ciWaitRequestSchema.safeParse({ pr: 'https://github.com/a/b/pull/1', runId: 'elsewhere' }).success).toBe(false);
  });
  it('accepts /pull/N and /pulls/N on any HTTPS host and a non-default port (hearsay-tools/squawk#4472)', () => {
    for (const pr of ['https://git.example.com/o/r/pulls/7', 'https://git.example.com/o/r/pull/7', 'https://git.example.com:3000/o/r/pulls/7', 'https://github.com/o/r/pulls/7']) {
      expect(ciWaitRequestSchema.safeParse({ pr }).success, pr).toBe(true);
    }
    for (const pr of ['https://git.example.com/o/r/-/merge_requests/7', 'https://git.example.com:443/o/r/pulls/7', 'https://git.example.com:65536/o/r/pulls/7',
      'https://github.com:8443/o/r/pull/7', 'https://git.example.com/o.x/r/pulls/7', 'https://git.example.com/o/../pulls/7', 'http://git.example.com/o/r/pulls/7']) {
      expect(ciWaitRequestSchema.safeParse({ pr }).success, pr).toBe(false);
    }
  });
  it('bounds persisted results and does not salvage malformed state as successful CI', () => {
    expect(ciWaitSchema.safeParse({ phase: 'registered' }).success).toBe(false);
    expect(ciWaitResultSchema.safeParse({ outcome: 'passed', headSha: 'a'.repeat(40), observedAt: new Date().toISOString(), checks: Array.from({length:101}, () => ({name:'check',state:'SUCCESS',link:''})), totalChecks:101, truncated:false }).success).toBe(false);
  });
});

it('rejects a persisted result larger than the total 32 KiB wire budget', () => {
  expect(ciWaitResultSchema.safeParse({ outcome:'passed',headSha:'a'.repeat(40),observedAt:new Date().toISOString(),checks:Array.from({length:100},()=>({name:'build',state:'SUCCESS',link:'https://example.com/'+ 'x'.repeat(2000)})),totalChecks:100,truncated:false }).success).toBe(false);
});


it('returns a bounded wire receipt without persisted authority or delivery state', () => {
  const receipt = {
    waitId: '4a6b6bf4-798c-4dc7-aede-e583428f667a',
    prUrl: 'https://github.com/org/repo/pull/12',
    repository: 'org/repo',
    prNumber: 12,
    headSha: 'a'.repeat(40),
    registeredAt: '2026-09-22T13:00:00.000Z',
    deadline: '2026-09-22T13:30:00.000Z',
    phase: 'registered',
  };
  expect(ciWaitReceiptSchema.safeParse(receipt).success).toBe(true);
  expect(ciWaitReceiptSchema.parse(receipt)).toEqual(receipt);
  for (const privateState of [
    { id: receipt.waitId },
    { generation: 'session-generation' },
    { turnId: 'originating-turn' },
    { wakeId: 'delivery-input' },
    { deliveredAt: receipt.deadline },
  ]) {
    expect(ciWaitReceiptSchema.safeParse({ ...receipt, ...privateState }).success).toBe(false);
  }
  const { waitId, ...identity } = receipt;
  const stored = ciWaitSchema.safeParse({ ...identity, id: waitId, generation: 'session-generation', turnId: 'originating-turn', timeoutSeconds: 1800 });
  expect(stored.success).toBe(true);
  // A wait stored before hearsay-tools/squawk#4392 has no scope; the supervisor reads it as "all".
  expect(stored.data?.checks).toBeUndefined();
});

it.each([
  'manager_disposed', 'capability_revoked', 'run_missing', 'run_not_running', 'run_stopping',
  'session_replaced', 'session_closed', 'run_cancelled', 'finish_requested', 'generation_mismatch',
  'worker_wait_pending', 'worker_execution_stopped',
  'root_finish_pending', 'registration_aborted', 'turn_changed',
])('accepts the specific registration refusal %s without losing its diagnostic', async code => {
  const { ciWaitErrorSchema } = await import('@open-mercato/cezar-contract/ci-wait');
  expect(ciWaitErrorSchema.parse({ code, message: 'Blocking state; retry after resolving it.' }))
    .toEqual({ code, message: 'Blocking state; retry after resolving it.' });
  expect(ciWaitErrorSchema.safeParse({ code: 'invented_refusal', message: 'no' }).success).toBe(false);
});

// hearsay-tools/cezarion#1234: `squawk_ask` follows `squawk_wait`, and `squawk_done` closes the lifecycle
// tools, ahead of the preview tools.
describe('squawk_done tool contract', () => {
  it('lists squawk_ask and squawk_done with the wait tools and gives each a trigger line', () => {
    for (const env of [{}, { HSQ_PREVIEW: '1' }]) {
      expect(squawkTools(env).map(tool => tool.definition.name).slice(0, 4)).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done']);
      expect(squawkServerInstructions(env)).toContain('- squawk_done: load when the task is complete and verified.');
      expect(squawkServerInstructions(env)).toContain('- squawk_ask: load for a user decision or missing input');
    }
    expect(doneToolDefinition.description).toBe(`Finish the task, or in a workflow step that is not the last, finish that step. Call it when the goal is fully achieved and verified and you have no question for the user; end your turn after it answers. Squawk closes the session at the end of this turn and cancels every open wait; after a step, Squawk starts the next step, and the answer names it. It refuses, naming what to do first, while owned workers are live or uncollected, a worker question is unanswered, one of your questions or another blocking card is still open, a command you wait for is still running (process_wait_active: end your turn to get its result, or cancel the wait with squawk_cancel_wait), or input for you is still to be delivered (input_pending: ready wait results and queued messages are returned directly in delivered to handle in this turn before calling squawk_done again; items already handed to the harness stay listed in owed until your turn ends). It also refuses a native subagent (native_subagent): return your result to the agent that started you, and only that agent calls squawk_done. A result or message that arrives after it is accepted is delivered with a note, and the task still finishes when that turn ends; a new message from the user, a new request or instruction, a failed result, or a wait or question you register withdraws it, so call squawk_done again when the task is complete.`);
    expect(doneToolDefinition.inputSchema).toMatchObject({ type: 'object', additionalProperties: false, properties: { summary: { type: 'string', maxLength: 2000 } } });
    expect(doneToolDefinition.inputSchema).not.toHaveProperty('required');
  });
});

// #781: the private preview route answers the agent a typed result with a recovery hint,
// so a bad call is something the agent can fix, never a bare 400.
describe('private preview-serve route', () => {
  const controllers: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(controllers.splice(0).map(owner => owner.close())); });
  async function session(registerPreview?: (request: PreviewServeRequest) => Promise<PreviewServeResult>) {
    const { CiToolController } = await import('./controller.ts');
    const owner = await CiToolController.start(); controllers.push(owner);
    const notWait = async (): Promise<never> => { throw new Error('not a CI test'); };
    return owner.provision({ registerWait: notWait, ask: notWait, cancelWait: notWait, finishTurn: notWait, registerPreview });
  }
  // One connection per call, as client.ts does: see raw() in controller.test.ts (hearsay-tools/cezarion#1484).
  function post(env: Record<string, string>, body: string, token = env.HSQ_TOOL_TOKEN!, toolName = 'squawk_preview_serve') {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = request({ socketPath: env.HSQ_TOOL_SOCKET, agent: false, path: `/api/v1/tools/${toolName}`, method: 'POST', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' } }, res => {
        let text = ''; res.on('data', chunk => text += chunk); res.on('end', () => resolve({ status: res.statusCode!, body: text }));
      }); req.on('error', reject); req.end(body);
    });
  }
  const valid = { command: 'npm run dev -- --port 5173 --strictPort', port: 5173 };

  it('answers an invalid body 200 with invalid_input naming the field and a valid example call', async () => {
    vi.stubEnv('HSQ_PREVIEW', '1');
    const registerPreview = vi.fn(async () => ({ ok: true, code: 'registered' as const, message: 'm', hint: 'h' }));
    const { env } = await session(registerPreview);
    const response = await post(env, JSON.stringify({ port: 'x' }));
    expect(response.status).toBe(200);
    const result = previewServeResultSchema.parse(JSON.parse(response.body));
    expect(result).toMatchObject({ ok: false, code: 'invalid_input' });
    expect(result.message).toMatch(/`(command|port)`/);
    expect(result.hint).toContain('"port"');
    expect(result.hint).toContain('{ "command": "npm run dev -- --port 5173 --strictPort", "port": 5173 }');
    const port = previewServeResultSchema.parse(JSON.parse((await post(env, JSON.stringify({ command: 'vite', port: '5173abc' }))).body));
    expect(port.message).toBe('`port` must be an integer between 1 and 65535 (got "5173abc").');
    expect(previewServeResultSchema.parse(JSON.parse((await post(env, '{')).body)).code).toBe('invalid_input');
    expect(registerPreview).not.toHaveBeenCalled();
  });

  it('refuses a missing or unknown token with 401 before anything else', async () => {
    vi.stubEnv('HSQ_PREVIEW', '1');
    const registerPreview = vi.fn(async () => ({ ok: true, code: 'registered' as const, message: 'm', hint: 'h' }));
    const { env } = await session(registerPreview);
    expect((await post(env, JSON.stringify(valid), '')).status).toBe(401);
    expect((await post(env, JSON.stringify(valid), 'invalid')).status).toBe(401);
    expect(registerPreview).not.toHaveBeenCalled();
  });

  it('answers preview_disabled when the session\'s Preview is not unset or exactly 1, without registering', async () => {
    const registerPreview = vi.fn(async () => ({ ok: true, code: 'registered' as const, message: 'm', hint: 'h' }));
    for (const value of ['', '0', 'true', ' 1']) {
      // The session's capability env is the process env when it is provisioned.
      vi.stubEnv('HSQ_PREVIEW', value);
      const { env } = await session(registerPreview);
      const response = await post(env, JSON.stringify(valid));
      expect(response.status).toBe(200);
      expect(previewServeResultSchema.parse(JSON.parse(response.body))).toMatchObject({ ok: false, code: 'preview_disabled', hint: expect.stringMatching(/Do not retry/) });
    }
    expect(registerPreview).not.toHaveBeenCalled();
  });

  it('follows the served bit: a profile env or a later process env change cannot contradict it', async () => {
    const { startPreviewRuntime, closePreviewRuntime } = await import('../features/preview/runtime.ts');
    const { testHome } = await import('../home/test-home.testkit.ts');
    const registerPreview = vi.fn(async () => ({ ok: true, code: 'registered' as const, message: 'm', hint: 'h' }));
    const fakeHost = () => ({ close: async () => undefined }) as never;
    try {
      // Served off: a profile env saying 1 neither lists nor admits the tools, and the child reads 0.
      startPreviewRuntime({ home: testHome(), env: { HSQ_PREVIEW: '0' }, cockpitPort: () => 4321 }, fakeHost);
      const { CiToolController } = await import('./controller.ts');
      const owner = await CiToolController.start(); controllers.push(owner);
      const notWait = async (): Promise<never> => { throw new Error('not a CI test'); };
      const off = owner.provision({ registerWait: notWait, ask: notWait, cancelWait: notWait, finishTurn: notWait, registerPreview }, { HSQ_PREVIEW: '1' });
      expect(off.env).toMatchObject({ HSQ_PREVIEW: '0' });
      expect(previewServeResultSchema.parse(JSON.parse((await post(off.env, JSON.stringify(valid))).body))).toMatchObject({ ok: false, code: 'preview_disabled' });
      await closePreviewRuntime();
      // Served on: turning the process env off afterwards changes nothing for a new session.
      startPreviewRuntime({ home: testHome(), env: {}, cockpitPort: () => 4321 }, fakeHost);
      vi.stubEnv('HSQ_PREVIEW', '0');
      const on = owner.provision({ registerWait: notWait, ask: notWait, cancelWait: notWait, finishTurn: notWait, registerPreview }, { HSQ_PREVIEW: '0' });
      expect(on.env).toMatchObject({ HSQ_PREVIEW: '1' });
      expect(JSON.parse((await post(on.env, JSON.stringify(valid))).body)).toMatchObject({ ok: true, code: 'registered' });
      expect(registerPreview).toHaveBeenCalledOnce();
    } finally {
      await closePreviewRuntime();
    }
  });

  it('answers headless when the session has no preview registration', async () => {
    vi.stubEnv('HSQ_PREVIEW', '1');
    const { env } = await session();
    expect(previewServeResultSchema.parse(JSON.parse((await post(env, JSON.stringify(valid))).body))).toMatchObject({ ok: false, code: 'headless', hint: expect.stringMatching(/Do not retry/) });
  });

  it('hands the parsed request to registerPreview and returns its result; a failure is unavailable', async () => {
    vi.stubEnv('HSQ_PREVIEW', '1');
    const registered = { ok: true, code: 'registered' as const, message: 'Registered `:5173` (npm) for this task.', hint: 'Continue your work.' };
    const registerPreview = vi.fn(async () => registered);
    const { env } = await session(registerPreview);
    const response = await post(env, JSON.stringify({ ...valid, label: 'vite', extra: 'dropped' }));
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual(registered);
    expect(registerPreview).toHaveBeenCalledWith({ ...valid, label: 'vite' }, expect.any(AbortSignal));
    const failing = await session(async () => { throw new Error('secret-sensitive'); });
    const failed = await post(failing.env, JSON.stringify(valid));
    expect(failed.body).not.toContain('secret-sensitive');
    expect(previewServeResultSchema.parse(JSON.parse(failed.body))).toMatchObject({ ok: false, code: 'unavailable' });
  });

  it('the MCP adapter returns the result as JSON plus the hint, isError when not ok', async () => {
    vi.stubEnv('HSQ_PREVIEW', '1');
    const { invokePreviewTool } = await import('../features/preview/tools.ts');
    const { env } = await session();
    vi.stubEnv('HSQ_TOOL_SOCKET', env.HSQ_TOOL_SOCKET!); vi.stubEnv('HSQ_TOOL_TOKEN', env.HSQ_TOOL_TOKEN!);
    const result = await invokePreviewTool(valid);
    expect(result.isError).toBe(true);
    const [json, hint] = result.content[0]!.text.split('\n');
    expect(JSON.parse(json!)).toMatchObject({ ok: false, code: 'headless' });
    expect(hint).toBe(JSON.parse(json!).hint);
    vi.stubEnv('HSQ_TOOL_SOCKET', '');
    const unavailable = await invokePreviewTool(valid);
    expect(unavailable.isError).toBe(true);
    expect(JSON.parse(unavailable.content[0]!.text.split('\n')[0]!)).toMatchObject({ code: 'unavailable', hint: expect.stringMatching(/Retry once/) });
  });

  it('refuses every removed cezar_* tool name with 404 unknown_tool and no runtime alias', async () => {
    vi.stubEnv('HSQ_PREVIEW', '1');
    vi.stubEnv('HSQ_AUTOMATIONS', '1');
    const { env } = await session();
    for (const removed of [
      'cezar_wait', 'cezar_ask', 'cezar_cancel_wait', 'cezar_done',
      'cezar_preview_serve', 'cezar_preview_stop',
      'cezar_schedule_task', 'cezar_scheduled_tasks', 'cezar_automation',
    ]) {
      const response = await post(env, '{}', env.HSQ_TOOL_TOKEN!, removed);
      expect(response.status, removed).toBe(404);
      expect(JSON.parse(response.body), removed).toEqual({ code: 'unknown_tool', message: 'Unknown tool' });
    }
  });
});

it('squawk_wait advertises request fields with their bounds and omits dropped task kind', () => {
  const schema = waitToolDefinition.inputSchema as { properties: Record<string, any> };
  expect(schema.properties.kind.enum).toEqual(['pr', 'request', 'timer', 'process']);
  expect(schema.properties.worker_ids).toBeUndefined();
  expect(schema.properties.peer_ids).toBeUndefined();
  expect(schema.properties.ids).toBeUndefined();
  expect(schema.properties.for).toBeUndefined();
  expect(schema.properties.request_ids).toMatchObject({ type: 'array', minItems: 1, maxItems: 32 });
  expect(schema.properties.request_ids.description).toMatch(/^kind "request":/);
  expect(schema.properties.mode.enum).toEqual(['one', 'any', 'all']);
  expect(schema.properties.mode.description).toMatch(/^kind "request":/);
  // One flat field serves every kind: it advertises ci's bounds and names the others in the description.
  expect(schema.properties.timeout_seconds).toMatchObject({ minimum: 1, maximum: 7200 });
  expect(schema.properties.timeout_seconds.description).toMatch(/kind "request".*7200.*600/);
  expect(waitToolDefinition.description).not.toMatch(/kind "task"/);
  expect(waitToolDefinition.description).toMatch(/task_wait/);
  expect(waitToolDefinition.description).toMatch(/kind "request"/);
  expect(squawkTools().find(tool => tool.definition.name === 'squawk_cancel_wait')!.definition.description).toMatch(/task/);
});

// hearsay-tools/cezarion#1446: the process kind, and the exit-file recipe every runner can follow.
it('squawk_wait advertises the process fields and tells the agent how to write the exit file', () => {
  const schema = waitToolDefinition.inputSchema as { properties: Record<string, any> };
  expect(schema.properties.pid).toMatchObject({ type: 'integer', minimum: 2 });
  expect(schema.properties.pid.description).toMatch(/^kind "process":/);
  expect(schema.properties.exit_file).toMatchObject({ type: 'string', maxLength: 4096 });
  expect(schema.properties.exit_file.description).toMatch(/^kind "process":/);
  expect(schema.properties.timeout_seconds.description).toMatch(/kind "process": 1–7200, default 1800/);
  expect(schema.properties.note).toMatchObject({ type: 'string', maxLength: 512, description: expect.stringMatching(/^Any kind: /) });
  expect(schema.properties.kind.description).toMatch(/"process" wakes you when a background command ends/);
  const description = waitToolDefinition.description;
  expect(description).toContain('Times in the answers, such as `deadline`, are UTC.');
  // The tool list also loads inside omp, a standalone binary: the description names no path of its own.
  expect(description).toContain('`hsq job start <name> -- <command> [args...]` (your instructions give the full command for this session under "Long commands")');
  expect(description).toContain('pass the `pid` and `exitFile` it prints as `pid` and `exit_file`');
  expect(description).toContain(`the job outlives this session; Squawk does not stop it.`);
  expect(description).toContain('To end a job early, run `hsq job stop <name>`; never `kill` its `pid`');
  expect(description).toContain(`Its files are in $TMPDIR, the task's temp directory, which Squawk keeps across its own restart and, after the task ends, while a job in it runs, so \`hsq job status <name>\` still finds the job after a Continue.`);
  expect(description).toContain('For files that must outlive the task, pass `--dir` with a directory you keep; a process wait accepts that job\'s `exitFile` too.');
  expect(description).toContain('Do not start a long command with `&`, `nohup`, `setsid` or your own background-task tool');
  // An agent whose batch wrote its exit file outside $TMPDIR started a watcher to copy it in.
  expect(description).toContain('For a command that is already running, or that writes its own status file somewhere else, pass only its `pid` and leave `exit_file` out.');
  expect(description).toContain('Never start a watcher or helper process to copy a file into $TMPDIR.');
  expect(schema.properties.exit_file.description).toMatch(/Leave it out for a command that is already running/);
  const pid = squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.process, pid: 1 });
  expect(waitInvalidInput(pid.success ? undefined : pid.error)).toBe('`pid` must be an integer of at least 2: the `pid` that the job start command printed (kind "process").');
});

it('accepts old observations and the new bounded conflict metadata', () => {
 const old = {outcome:'passed',headSha:'a'.repeat(40),observedAt:new Date().toISOString(),checks:[],totalChecks:0,truncated:false};
 expect(ciWaitResultSchema.safeParse(old).success).toBe(true);
 expect(ciWaitResultSchema.safeParse({...old,outcome:'conflicting',mergeable:'CONFLICTING',mergeStateStatus:'DIRTY'}).success).toBe(true);
 expect(ciWaitResultSchema.safeParse({...old,mergeable:'DIRTY'}).success).toBe(false);
 expect(ciWaitResultSchema.safeParse({...old,mergeStateStatus:'x'.repeat(65)}).success).toBe(false);
});

// hearsay-tools/cezarion#1465: the Anthropic tool API refuses a top-level union in an input schema.
it('advertises every cezar tool input as one flat object', () => {
  for (const { definition } of squawkTools({ HSQ_AUTOMATIONS: '1', HSQ_PREVIEW: '1' })) {
    expect(definition.inputSchema.type, definition.name).toBe('object');
    for (const key of ['oneOf', 'anyOf', 'allOf']) expect(definition.inputSchema, definition.name).not.toHaveProperty(key);
  }
  const scheduled = squawkTools({ HSQ_AUTOMATIONS: '1' }).find(tool => tool.definition.name === 'squawk_scheduled_tasks')!.definition.inputSchema;
  expect((scheduled.properties as Record<string, { enum?: string[] }>).action!.enum).toEqual(['list', 'show', 'update', 'pause', 'enable', 'cancel']);
  expect(scheduled.required).toEqual(['action']);
});

it('forwards HSQ_AUTOMATIONS including the explicit opt-out to adapters', () => {
  expect(squawkToolEnvNames({ HSQ_AUTOMATIONS: '1' })).toContain('HSQ_AUTOMATIONS');
  expect(squawkToolEnvNames({})).toContain('HSQ_AUTOMATIONS');
  expect(squawkToolEnvNames({ HSQ_AUTOMATIONS: '0' })).toContain('HSQ_AUTOMATIONS');
});

it('tells the agent when to enable a scheduled task and which ones to change', () => {
  const tools = squawkTools({ HSQ_AUTOMATIONS: '1' });
  expect(tools.find(tool => tool.definition.name === 'squawk_schedule_task')!.definition.description).toMatch(/enable: true only when the user/);
  expect(tools.find(tool => tool.definition.name === 'squawk_scheduled_tasks')!.definition.description).toMatch(/only the schedules the user asked you to manage/);
});

it('keeps legacy unavailable wait hints uncertain without an effect receipt', () => {
  const hint = waitAnswerHint({ ok: false, code: 'unavailable', message: 'transport failed' });
  expect(hint).toContain('Outcome unknown');
  expect(hint).not.toContain('Not registered');
  expect(hint).toContain('do not add a fallback wait');
});

describe('wait result guidance', () => {
  const receipt = { ok: true as const, wait_id: '4a6b6bf4-798c-4dc7-aede-e583428f667a', kind: WAIT_KIND.timer,
    deadline: '2026-11-05T14:00:00.000Z', open_waits: [] };
  const cases: Array<[string, SquawkWaitAnswer, string]> = [
    ['unknown transport outcome', { ok: false, effect: 'unknown', code: 'outcome_unknown', message: 'lost response' }, 'Outcome unknown. Retry the same operation_id'],
    ['retained deadline refusal', { ok: false, effect: 'refused', code: 'duplicate_deadline', message: 'retained' }, 'The retained wait remains active; do not cancel it'],
    ['known refusal', { ok: false, effect: 'refused', code: 'capacity', message: 'full' }, 'Not registered by this call'],
    ['receipt outside recent history', { ...receipt, replayed: true, wait_phase: 'unavailable' }, 'current wait state is unavailable. Inspect task history'],
    ['cancelled receipt', { ...receipt, replayed: true, wait_phase: 'cancelled' }, 'already settled; inspect its result'],
    ['resolved receipt', { ...receipt, replayed: true, wait_phase: 'resolved' }, 'already settled; inspect its result'],
    ['open operation replay', { ...receipt, replayed: true, wait_phase: 'open' }, 'Existing wait retained. This is its real ID and deadline'],
    ['semantic duplicate', { ...receipt, deduplicated: true, wait_phase: 'open' }, 'Existing wait retained. This is its real ID and deadline'],
    ['new registration', { ...receipt, effect: 'applied', wait_phase: 'open' }, 'Registered. End your turn to wait'],
  ];
  it.each(cases)('%s gives guidance consistent with its effect and current state', (_name, answer, guidance) => {
    expect(waitAnswerHint(answer)).toContain(guidance);
  });
});

it('names the accepted timeout range above the request bound and rejects kind task', () => {
  const request = { kind: WAIT_KIND.request, request_ids: ['11111111-1111-4111-8111-111111111111'] };
  const result = squawkWaitRequestSchema.safeParse({ ...request, timeout_seconds: 7201 });
  expect(result.success).toBe(false);
  expect(waitInvalidInput(result.success ? undefined : result.error)).toBe('`timeout_seconds` must be an integer between 1 and 7200 (kind "pr", "process" or "request").');
  const taskResult = squawkWaitRequestSchema.safeParse({ kind: WAIT_KIND.task, ids: ['11111111-1111-4111-8111-111111111111'] });
  expect(taskResult.success).toBe(false);
  expect(waitInvalidInput(taskResult.success ? undefined : taskResult.error)).toContain('task_wait');
});

it('accepts stuck observations and advertises the fixed queued-check bound', () => {
 expect(ciWaitResultSchema.safeParse({outcome:'stuck',headSha:'a'.repeat(40),observedAt:new Date().toISOString(),checks:[],totalChecks:0,truncated:false,diagnostic:'build queued for 16 min'}).success).toBe(true);
 expect(waitToolDefinition.description).toContain('"stuck"');
 expect(waitToolDefinition.description).toContain('at least 15 minutes');
});

it('advertises squawk_ask context limit with artifact fallback and start_task payload fields on squawk_action', () => {
  expect(askToolDefinition.description).toContain('20,000 characters');
  expect(askToolDefinition.description).toContain('hsq artifact publish');
  const askContext = (askToolDefinition.inputSchema.properties as Record<string, { maxLength?: number; description?: string }>).context;
  expect(askContext?.maxLength).toBe(20_000);
  expect(askContext?.description).toContain('20,000 characters');
  expect(askContext?.description).toContain('hsq artifact publish');

  expect(actionToolDefinition.description).toContain('kind "start_task"');
  for (const field of ['"task"', '"title"', '"workflow"', '"skill"', '"runner"', '"model"', '"effort"', '"worktree"', '"noWorktree"', '"autonomous"']) {
    expect(actionToolDefinition.description).toContain(field);
  }
  expect(actionToolDefinition.description).toContain('"workflow" and "skill" are mutually exclusive');
});

it('sends work that continues the request to a worker and names the three uses of a start_task card', () => {
  const { description } = actionToolDefinition;
  expect(description).toContain('goes to a supervised worker (task_start), not to a card');
  expect(description).toContain('Use start_task only when the user asked for a separate task, when you found unrelated work this task does not need (set blocking to false), or when you cannot start the workers the work needs.');
});
