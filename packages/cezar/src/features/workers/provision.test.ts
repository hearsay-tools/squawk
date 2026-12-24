import '../conversations/boot.testkit.ts';
import './boot.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from '../../core/built-in-runner-ids.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../core/every-runner.testkit.ts';
import { fixture } from './service.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import type { LaunchPartContext } from '../../core/launch-registry.ts';
import { coreSessionCredentialLaunchPart } from '../../core/session-credential-launch-part.ts';
import { launchRunSnapshot } from '../../workflows/run/launch-context.ts';
import { CoreSessionController, type SessionRunManager } from '../../core/session-controller.ts';
import { projectPaths } from '../../project-paths.ts';
import { DEFAULT_GRANTS } from '../../runs/task-rights.ts';
import { conversationsLaunchPart } from '../conversations/launch-part.ts';
import { bundledCliInvocation, workersLaunchPart } from './launch-part.ts';
import { buildChildEnv } from '../../core/agent-env.ts';
import * as transport from '../../core/session-transport.ts';

describe('session provisioning', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const provision = async (id = f.parent.id) => {
    const context: LaunchPartContext = {
      runId: id,
      dataDir: f.root,
      repoRoot: f.root,
      home: testHome(),
      cockpit: undefined,
      env: Object.freeze({}),
      projectId: 'project',
      session: {
        url: 'http://127.0.0.1:12345/api/v1/delegation',
        issueCredential: (projectId, runId, generation) => f.credentials.issue(projectId, runId, generation),
        revokeCredential: (runId, generation) => f.credentials.revoke(runId, generation),
        registerSessionSecret: token => f.store.redaction.registerSessionSecret(token),
      },
      run: launchRunSnapshot(f.store, id),
      ensureRootDelegation: () => {
        if (!f.store.getRun(id)?.delegation) f.store.commitDelegation([{ id, delegation: { role: 'root', permissions: [...DEFAULT_GRANTS.root.operate], receipts: [] } }]);
      },
    };
    const credential = await coreSessionCredentialLaunchPart.contribute(context);
    const enriched = { ...context, env: Object.freeze({ ...context.env, ...credential?.env }) };
    const workers = await workersLaunchPart.contribute(enriched);
    const conversations = await conversationsLaunchPart.contribute(enriched);
    if (!credential && !workers && !conversations) return undefined;
    return {
      env: { ...credential?.env, ...workers?.env, ...conversations?.env },
      instructions: [workers?.prompt, conversations?.prompt].filter(Boolean).join('\n\n'),
      restrictCrossSessionMessaging: credential?.restrictCrossSessionMessaging === true || workers?.restrictCrossSessionMessaging === true || conversations?.restrictCrossSessionMessaging === true,
      revoke: () => { credential?.revoke?.(); workers?.revoke?.(); conversations?.revoke?.(); },
    };
  };
  it('delegation emits controller authority env without retired CEZ_ aliases', async () => {
    const session = (await provision(f.parent.id))!;
    expect(session.env.HSQ_DELEGATION_URL).toBe('http://127.0.0.1:12345/api/v1/delegation');
    expect(session.env.HSQ_DELEGATION_TOKEN).toBeTypeOf('string');
    expect(session.env.HSQ_DELEGATION_TOKEN).not.toBe('');
    expect(session.env).not.toHaveProperty('CEZ_DELEGATION_URL');
    expect(session.env).not.toHaveProperty('CEZ_DELEGATION_TOKEN');
    expect(f.credentials.authenticate(session.env.HSQ_DELEGATION_TOKEN!)).toMatchObject({
      projectId: 'project',
      runId: f.parent.id,
    });
    session.revoke(); expect(f.credentials.authenticate(session.env.HSQ_DELEGATION_TOKEN!)).toBeUndefined();
  });
  it('rotates session identity, revokes on teardown, and never includes a token in instructions/events', async () => {
    const first = (await provision())!; const old = f.credentials.authenticate(first.env.HSQ_DELEGATION_TOKEN!)!;
    expect(first.instructions).toContain('worker spawn'); expect(first.instructions).toContain('--effort'); expect(first.instructions).toContain('wait --request'); expect(first.instructions).not.toContain(first.env.HSQ_DELEGATION_TOKEN!);
    expect(first.instructions).toContain('Destroy also accepts a running worker: it requests stop, waits up to 30 seconds for termination, stops the worker scope, then removes the worktree and branch.');
    const second = (await provision())!;
    expect(f.credentials.authenticate(first.env.HSQ_DELEGATION_TOKEN!)).toBeUndefined();
    expect(f.credentials.authenticate(second.env.HSQ_DELEGATION_TOKEN!)).toMatchObject({ runId: f.parent.id });
    // Finishing the previous wrapper must not revoke the newer session.
    first.revoke(); expect(f.credentials.authenticate(second.env.HSQ_DELEGATION_TOKEN!)).toBeDefined();
    f.store.eventLog.appendEvent(f.parent.id, { type: 'text', text: `echo ${second.env.HSQ_DELEGATION_TOKEN}` });
    expect(JSON.stringify(f.store.eventLog.readEvents(f.parent.id))).not.toContain(second.env.HSQ_DELEGATION_TOKEN!);
    vi.stubEnv('HSQ_REDACT_SECRETS', '0');
    f.store.eventLog.appendEvent(f.parent.id, { type: 'text', text: `echo ${second.env.HSQ_DELEGATION_TOKEN}` });
    expect(JSON.stringify(f.store.eventLog.readEvents(f.parent.id))).not.toContain(second.env.HSQ_DELEGATION_TOKEN!);
    second.revoke(); expect(f.credentials.authenticate(second.env.HSQ_DELEGATION_TOKEN!)).toBeUndefined();
    expect(old.runId).toBe(f.parent.id);
  });
  it.each(BUILT_IN_RUNNER_IDS.flatMap(backend => ['0', '1'].map(full => ({ backend, full }))))('passes only session-specific env to $backend with full-env=$full', async ({ backend, full }) => {
    const session = (await provision())!;
    const env = buildChildEnv({ backend, source: { HSQ_HOME: '/live/home', HSQ_ENV_PASSTHROUGH: 'HSQ_HOME', HSQ_AGENT_ENV_FULL: full, HSQ_DELEGATION_TOKEN: 'parent-token', HSQ_DELEGATION_URL: 'http://evil' }, extraEnv: session.env });
    expect(env.HSQ_HOME).toBeUndefined();
    expect(env.HSQ_DELEGATION_TOKEN).toBe(session.env.HSQ_DELEGATION_TOKEN); expect(env.HSQ_DELEGATION_URL).toBe('http://127.0.0.1:12345/api/v1/delegation');
  });
  it('teaches runner selection and live message delivery in the parent instructions', async () => {
    const { instructions } = (await provision())!;
    expect(instructions).toContain('--runner <runner>, --model <model>, --effort <low|medium|high|xhigh|max|auto>');
    expect(instructions).toContain('--request-id <UUID> --runner <runner>');
    expect(instructions).toContain('inbox remains a fallback read during an active turn; it acknowledges only the messages it returns');
    // Messages reach a live session mid-turn; nothing promises turn-boundary delivery.
    expect(instructions).toContain('Messages reach the recipient\'s live session as soon as they are accepted, including mid-turn');
    expect(instructions).toContain('receipts report queued, delivered and consumed separately');
    expect(instructions).toContain('conversation <recipient-run-id> [--before <cursor>] for history or investigation; it does not acknowledge messages');
  });
  it('defaults to inheriting runner/model/effort and names no specific provider or model', async () => {
    const { instructions } = (await provision())!;
    const inheritIdx = instructions.indexOf('By default, omit --runner, --model and --effort so the worker inherits your active runner, account, model and effort.');
    const discoverIdx = instructions.search(/Only when a task requires a different runner, model or effort, use .* discover runners, then .* discover models --runner=<name> before choosing one\./);
    expect(inheritIdx).toBeGreaterThanOrEqual(0);
    expect(discoverIdx).toBeGreaterThan(inheritIdx);
    const normalized = (['worker', 'discover', 'task'] as const).reduce(
      (acc, cmd) => acc.replaceAll(bundledCliInvocation(cmd), `<${cmd}>`),
      instructions,
    );
    for (const runner of BUILT_IN_RUNNER_IDS) expect(normalized).not.toMatch(new RegExp(`\\b${runner}\\b`, 'i'));
    expect(normalized).not.toMatch(/\b(gpt-|sonnet|opus|haiku|gemini)\b/i);
  });
  // hearsay-tools/cezarion#1149: a parent that never reads --help still learns --attach and its ignored-only rule.
  it('teaches --attach and the parent-file reference in the parent instructions', async () => {
    const { instructions } = (await provision())!;
    expect(instructions).toMatch(/--attach <path> \(repeatable; copies a git-ignored file from your worktree[^)]*commit those instead\)/);
    expect(instructions).toContain('baseline-file, parent-attachment or parent-file references');
  });
  // hearsay-tools/cezarion#2440: listing --effort alone leaves the choice to inherited defaults.
  it('teaches deliberate effort selection, supported levels and inheritance in the parent instructions', async () => {
    const { instructions } = (await provision())!;
    expect(instructions).toMatch(/Only when a task requires a different runner, model or effort, use .* discover runners, then .* discover models --runner=<name> before choosing one\./);
    expect(instructions).toContain('When overrides are allowed and effortLevels is nonempty, choose an explicit --effort level for the task from that list.');
    expect(instructions).toContain('Do not leave effort on auto by habit.');
    expect(instructions).toContain('An empty effortLevels list advertises no levels; absent metadata means support is unknown.');
    expect(instructions).toContain('Do not guess supported levels or override locked native settings.');
    expect(instructions).toContain('--effort <low|medium|high|xhigh|max|auto>');
    expect(instructions).toContain('Omitting --effort or using --effort auto applies the same rules: same-runner workers inherit the parent\'s effort; workers on another runner leave effort to that runner.');
    expect(instructions).toContain('--runner, --model and --effort fill only the steps that leave those fields unset');
    expect(instructions).toContain('--runner <runner> --effort <level> --context');
    expect(instructions).toContain('Pass --effort only with a level the selected model advertises when overrides are allowed.');
  });
  it('teaches per-step settings when workflow models have no shared effort level', async () => {
    const { instructions } = (await provision())!;
    expect(instructions).toContain('A spawn --effort pin applies to every agent step whose effort is unset.');
    expect(instructions).toContain('Use a shared effort only when every affected step\'s model advertises that level; otherwise use a workflow with compatible per-step effort settings.');
    expect(instructions).toContain('A high-only model and a low-only model need separate step settings.');
    expect(instructions).toContain('Omission and auto do not clear an inherited effort pin.');
  });
  it('teaches that several waits can be open, messages close none, and cancel-wait stops one', async () => {
    const { instructions } = (await provision())!;
    expect(instructions).toContain('Several waits can be open at once (workers, peers, CI, timers)');
    expect(instructions).toContain('Messages wake you and close no wait');
    expect(instructions).toContain('cancel-wait <wait-id> stops one wait');
  });
  // hearsay-tools/cezarion#1995, hearsay-tools/squawk#4704, hearsay-tools/squawk#4808: peer wait teaches task_wait and request wait keeps squawk_wait kind request.
  it('teaches the peer wait with task_wait and squawk_wait kind request', async () => {
    const { instructions } = (await provision())!;
    expect(instructions).toMatch(/wait --peer <task-id> \[--peer <another-task-id>\] --timeout-seconds <1-7200> \(or task_wait,/);
    expect(instructions).toContain('end your turn only when parked');
    expect(instructions).toContain('(or squawk_wait with kind "request") to register a request wait');
    expect(instructions).toContain("except a named peer's message to a peer wait");
  });
  it("tells a shared worker that it shares its parent's worktree, and the parent about --workspace shared (hearsay-tools/squawk#3819)", async () => {
    const notice = "You share your parent's worktree: do not write there unless your task says so.";
    const shared = await f.service.spawn(f.caller, { task: 'review', workspace: 'shared', requestId: randomUUID() });
    const isolated = await f.service.spawn(f.caller, { task: 'build', baseline: 'HEAD', requestId: randomUUID() });
    const instructions = (await provision(shared.workerId))!.instructions;
    expect(instructions).toContain(`Your Squawk code is @${f.store.getRun(shared.workerId)!.squawkCode}.`);
    expect(instructions).toContain(`Your parent's code is @${f.store.getRun(f.parent.id)!.squawkCode}.`);
    expect(instructions).toContain('grant no permissions');
    expect(instructions).toContain(`Your parent run ID is ${f.parent.id}. ${notice}`);
    expect((await provision(isolated.workerId))!.instructions).not.toContain(notice);
    const root = (await provision())!.instructions;
    expect(root).toContain('--workspace shared (the worker runs in your worktree at your HEAD, with no worktree or branch of its own and no --baseline; see spawn --help)');
    expect(root).not.toContain(notice);
  });
  it('never promotes invalid/worker records to roots', async () => {
    const ordinary = f.store.createRun({ title: 'ordinary', task: 'ordinary', workflow: 'quick-task', steps: [] });
    f.store.updateRun(ordinary.id, { delegation: { role: 'invalid' } });
    expect(await provision(ordinary.id)).toBeUndefined();
    const { workerId } = await f.service.spawn(f.caller, { task: 'worker', baseline: 'HEAD', requestId: randomUUID() });
    const worker = (await provision(workerId))!;
    // hearsay-tools/squawk#3819: a root's worker may start one shared worker; a worker with no spawn grant keeps the old sentence.
    expect(worker.instructions).toMatch(new RegExp(String.raw`You may start one shared-workspace Squawk worker at a time; destroy it before you start the next\. Run .* worker spawn --help first\. You cannot control peers`));
    expect(worker.instructions).not.toContain('You cannot spawn');
    expect(worker.instructions).toContain('wait --request'); expect(worker.instructions).toContain(f.parent.id); expect(worker.instructions).toContain('message reply');
    // hearsay-tools/squawk#4779: supervised workers (direct and sub-workers) notify their supervisor via squawk_ask.
    expect(worker.instructions).toContain('Ask your parent with hsq message request, or raise a question with squawk_ask to notify your parent.');
    // hearsay-tools/cezarion#1327: a park notice quotes the worker's last message to its waiting parent.
    expect(worker.instructions).toContain(`Squawk tells your parent what you wait on and quotes your last message`);
    expect(worker.instructions).not.toContain(`Squawk sends you a notice`);
    const root = (await provision())!;
    expect(root.instructions).toContain(`Squawk sends you a notice from it naming what it waits on, at most one per wait; like any message it wakes you and closes no wait`);
    expect(root.instructions).not.toContain('Squawk tells your parent');
    expect(root.instructions).toContain('Supervised task questions arrive as inbox notices naming the task ID and ask sequence');
    expect(root.instructions).toContain("answer <worker-id> --ask <askSeq> '<answer>'");
    expect(root.instructions).toContain('Legacy routed questions still accept');
    // hearsay-tools/cezarion#1234: an open question takes the parent's own words.
    expect(root.instructions).toContain("one '<header>: <answer>' line per question (an option's label, or your own words for a question without options)");
    const granted = f.store.getRun(workerId)!.delegation!;
    expect(granted).toMatchObject({ role: 'worker', spawnGrant: { kinds: ['shared'], live: 1 } });
    expect(root.instructions).toContain('A worker may start one shared-workspace worker of its own at a time.');
    expect(root.instructions).toContain('Workers cannot message peers.');
    setRunStatus(f.store, workerId, RUN_STATUS.running);
    await expect(f.service.spawn(f.credentials.authenticate(worker.env.HSQ_DELEGATION_TOKEN!)!, { task: 'no', workspace: 'isolated', baseline: 'HEAD', requestId: randomUUID() }))
      .rejects.toMatchObject({ code: 'denied_scope', message: expect.stringContaining('Allowed: --workspace shared') });
    // A worker another worker started: its parent is that worker, and its questions notify that worker too.
    const direct = f.store.getRun(workerId)!.delegation!;
    const supervisorRunId = randomUUID();
    f.store.commitDelegation([{ id: workerId, delegation: { ...direct, supervisorRunId } as typeof direct }]);
    f.store.updateRun(workerId, { supervisorRunId });
    const supervised = (await provision(workerId))!.instructions;
    expect(supervised).toContain(`Your parent run ID is ${supervisorRunId}.`);
    expect(supervised).toContain('Ask your parent with hsq message request, or raise a question with squawk_ask to notify your parent.');
    f.store.commitDelegation([{ id: workerId, delegation: direct }]);
    f.store.updateRun(workerId, { supervisorRunId: f.parent.id });
    expect(root.instructions).toContain('Message, steer and diff apply to workers you started yourself; a worker that one of your workers started is reached through that worker.');
    const { spawnGrant: _grant, ...ungranted } = granted as typeof granted & { spawnGrant?: unknown };
    f.store.commitDelegation([{ id: workerId, delegation: ungranted as typeof granted }]);
    expect((await provision(workerId))!.instructions).toContain(`You cannot spawn Squawk workers. You cannot control peers`);
  });
  // hearsay-tools/cezarion#2279: both roles may use native subagents; each mechanism has its own
  // purpose, and `cez message` is the only channel to another Squawk task.
  it('gives native subagents and Cezar workers distinct purposes, for roots and workers', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'worker', baseline: 'HEAD', requestId: randomUUID() });
    const worker = (await provision(workerId))!.instructions;
    const root = (await provision())!.instructions;
    expect(root).toContain('Use native subagents for work that needs no separate worktree: research, code reading and focused analysis.');
    expect(root).toContain('For example, a subagent reads the parser and summarizes how it handles errors.');
    expect(root).toContain(`Use Squawk workers for work that needs its own worktree, its own commits or a lifecycle Squawk tracks.`);
    expect(root).toContain(`Also use a Squawk worker when the task needs a model available only through another runner, even if the work is research or analysis.`);
    expect(root).toContain(`Native subagents need no Squawk worker, worktree, collection or destruction.`);
    expect(worker).toContain('You may use native subagents for research, code reading and focused analysis.');
    expect(worker).not.toContain(`Also use a Squawk worker`);
    for (const text of [root, worker]) {
      expect(text).toContain('You may message your own native subagents with your runner\'s tools.');
      expect(text).toMatch(new RegExp(String.raw`Reach another Squawk task only through .* message; never use your runner's native tools for that\.`));
    }
  });
  it('always starts the listener; one failed listener leaves ordinary execution unprovisioned and logs once without secrets', async () => {
    const listen = vi.spyOn(transport, 'startSessionTransport'); const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('HSQ_DELEGATION', '0'); const on = await CoreSessionController.start(); expect(listen).toHaveBeenCalledTimes(1); expect(on.url).toBeDefined(); await on.close();
    listen.mockRejectedValue(Error('unavailable'));
    const broken = await CoreSessionController.start();
    broken.attachProject({ home: testHome(), id: 'project', root: f.root, dataDir: projectPaths(f.root).write, store: f.store, manager: f.manager as unknown as SessionRunManager });
    expect(broken.url).toBeUndefined(); expect(warn).toHaveBeenCalledTimes(1); await broken.close();
  });
  // hearsay-tools/cezarion#2784: the per-task switches decide what a root session is taught and issued.
  describe('task access', () => {
    const root = (access: { allowWorkers?: boolean; allowMessaging?: boolean }) =>
      f.store.createRun({ title: 'root', task: 'root', workflow: 'quick-task', steps: [], ...access });
    it('a record with no saved choice gets workers and messaging', async () => {
      const legacy = root({});
      const session = (await provision(legacy.id))!;
      expect(session.env.HSQ_DELEGATION_TOKEN).toBeTypeOf('string');
      expect(session.instructions).toContain(' spawn --baseline parent-head');
      expect(session.instructions).not.toContain('off for this task');
      expect(f.store.getRun(legacy.id)?.delegation).toMatchObject({ role: 'root' });
    });
    it('workers off keeps messaging and teaches no spawn', async () => {
      const session = (await provision(root({ allowWorkers: false, allowMessaging: true }).id))!;
      expect(session.env.HSQ_DELEGATION_TOKEN).toBeTypeOf('string');
      expect(session.instructions).toContain(`Squawk workers are off for this task. A human can turn them on in the task menu.`);
      expect(session.instructions).not.toContain(' spawn --baseline parent-head');
      expect(session.instructions).not.toContain('You still manage the workers you own');
      expect(session.instructions).toContain('wait --peer <task-id>');
      expect(session.instructions).not.toContain('Task messaging is off');
    });
    it('messaging off keeps workers and says peers are unreachable', async () => {
      const session = (await provision(root({ allowWorkers: true, allowMessaging: false }).id))!;
      expect(session.instructions).toContain(' spawn --baseline parent-head');
      expect(session.instructions).toContain('Task messaging is off for this task: you cannot list, message or wait on peer tasks');
    });
    it('both off issues no credential and keeps the governed-session cross-session controls', async () => {
      const run = root({ allowWorkers: false, allowMessaging: false });
      const session = (await provision(run.id))!;
      // The endpoint without a token: discovery refuses rather than reach the cockpit.
      expect(session).toMatchObject({ restrictCrossSessionMessaging: true, env: { HSQ_DELEGATION_URL: 'http://127.0.0.1:12345/api/v1/delegation' } });
      expect(session.env).not.toHaveProperty('HSQ_DELEGATION_TOKEN');
      expect(session.instructions).toContain('Squawk workers are off for this task');
      expect(session.instructions).toContain('Task messaging is off for this task');
      expect(session.instructions).toContain('they reach you at your next session');
      expect(session.instructions).not.toMatch(/index\.[jt]s' message/);
      expect(f.store.getRun(run.id)?.delegation).toBeUndefined();
    });
    it('both off still issues a credential while a peer request it accepted is open', async () => {
      const lone = root({});
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      await f.service.send(f.caller, { id: randomUUID(), recipientRunId: lone.id, kind: 'request', text: 'Check this', timeoutSeconds: 600 });
      f.store.updateRun(lone.id, { allowWorkers: false, allowMessaging: false });
      const session = (await provision(lone.id))!;
      expect(session.env.HSQ_DELEGATION_TOKEN).toBeTypeOf('string');
      expect(session.instructions).toContain('message reply');
      expect(session.instructions).toContain('Task messaging is off for this task');
    });
    it('both off still issues a credential to manage workers the task already owns', async () => {
      await f.service.spawn(f.caller, { task: 'worker', baseline: 'HEAD', requestId: randomUUID() });
      f.store.updateRun(f.parent.id, { allowWorkers: false, allowMessaging: false });
      const session = (await provision())!;
      expect(session.env.HSQ_DELEGATION_TOKEN).toBeTypeOf('string');
      expect(session.instructions).toContain('You still manage the workers you own');
      expect(session.instructions).toContain('Message, steer and diff apply to workers you started yourself; a worker that one of your workers started is reached through that worker.');
      expect(session.instructions).toContain(`Squawk workers are off for this task.`);
    });
  });
});
