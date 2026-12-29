// real-clock: runs two real Squawk HTTP servers in one process tree with HSQ_DRY_RUN=1 mock agents
import '../../built-in-run-slots.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import '../../features/github/built-in-forges.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
sealTestRunners(claudeRunner);

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { hostsProjectsResponseSchema } from '@open-mercato/cezar-contract/hosts';
import { projectPaths } from '../../project-paths.ts';
import { artifactDirectory, publishArtifact } from '../../task-files/artifact-kind.ts';
import { cardKindsSealed, sealCardKinds } from '../../core/card-kind-registry.ts';
import { registerBuiltInCardKinds } from '../../core/manual-card.ts';
import { registerQuestionCardKind } from '../../core/question-card.ts';
import { waitForRunWrite } from '../../runs/lifecycle-listeners.testkit.ts';
import { isTerminalStatus } from '../../workflows/run/task-execution-ended.ts';
import { GatewayTestRig, TINY_PNG, waitForProjectDetails, type RunView } from './gateway.testkit.ts';

const EXPECTED_GATEWAY_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'; sandbox";

// The servers' completion gate reads card kinds (a question card closes on Finish), sealed as boot
// does: a squawk_ask question is a card (hearsay-tools/squawk#5226).
if (!cardKindsSealed()) {
  registerBuiltInCardKinds();
  registerQuestionCardKind();
  sealCardKinds();
}

type QuestionCardView = { kind: string; phase: string; payload?: { questions?: Array<{ question: string }> } };
const openQuestionCard = (run: object) =>
  // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
  (run as { cards?: QuestionCardView[] }).cards?.find((card) => card.kind === 'question' && card.phase === 'open');

describe('two-server host gateway integration (hearsay-tools/squawk#4540)', () => {
  const rig = new GatewayTestRig();

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rig.cleanup();
  });

  it('keeps private transcript evidence on the remote store across gateway history and SSE', { timeout: 30_000 }, async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    vi.stubEnv('HSQ_REMOTE', '1');
    const { gwBase, remoteProject, remoteStore } = await rig.startTwoServerGatewayFixture();
    const base = `${gwBase}/p/${remoteProject.id}/runs`;
    const open = await fetch(base);
    expect(open.status).toBe(200);
    await open.text();
    const store = remoteStore();
    const { id } = store.createRun({ title: 'Private', workflow: 'quick-task', task: 'Private', steps: [] });
    const note = { type: 'cockpit.note', tone: 'dim', text: 'Public note' };
    const { seq, ts } = store.eventLog.appendEvent(id, { ...note, evidence: { payload: 'PRIVATE' } });
    expect(JSON.stringify(store.eventLog.readEvents(id))).toContain('PRIVATE');
    const history = await (await fetch(`${base}/${id}/history`)).text();
    expect(history).not.toMatch(/PRIVATE|evidence/);
    expect(JSON.parse(history).events).toEqual([{ ...note, seq, ts }]);
    const stream = await fetch(`${base}/${id}/events`, { signal: AbortSignal.timeout(10_000) });
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
    let raw = '';
    try {
      while (!raw.split(/\r?\n\r?\n/).slice(0, -1).some(frame => frame.includes('Public note'))) {
        const part = await reader.read();
        if (part.done) break;
        raw += part.value;
      }
      expect(raw).not.toMatch(/PRIVATE|evidence/);
      const lines = raw.split('\n').filter(line => line.startsWith('data:') && line.includes('Public note'));
      expect(lines.map(line => JSON.parse(line.slice(5)))).toEqual([{ ...note, seq, ts }]);
    } finally { await reader.cancel(); }
  });

  it('begins a GitHub App on the host of the project, which needs settings access there', { timeout: 45_000 }, async () => {
    const remote = 'https://github.com/acme/app.git';
    const { mainOrigin, gwBase, localProject, remoteProject } = await rig.startTwoServerGatewayFixture({ localRemote: remote, remoteRemote: remote });
    const post = async (project: string, path: string, body: object) => {
      const response = await fetch(`${project}/github/login/app-registrations${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as { action?: string; error?: string } };
    };
    const onRemote = `${gwBase}/p/${remoteProject.id}`;
    const form = { name: 'squawk-acme-app', level: 'read' };
    vi.stubEnv('HSQ_REMOTE', '1');
    expect((await post(onRemote, '', form)).status).toBe(403);
    vi.stubEnv('HSQ_REMOTE', '');
    const begun = await post(onRemote, '', form);
    expect(begun.status).toBe(200);
    const state = new URL(begun.body.action!).searchParams.get('state')!;
    // The state is on the remote host only, so this server refuses it before a request to GitHub.
    expect(await post(`${mainOrigin}/api/v1/p/${localProject.id}`, '/finish', { code: 'abc', state })).toMatchObject({ status: 400, body: { error: expect.stringContaining('no open request') } });
  });

  it(
    'runs the full task flow (create -> ask -> answer -> diff + sandboxed files) on server B through server A gateway without touching server A task routes',
    { timeout: 45_000 },
    async () => {
      vi.stubEnv('HSQ_DRY_RUN', '1');
      vi.stubEnv('HSQ_AUTONAME', '0');
      vi.stubEnv('HSQ_REMOTE', '1');

      const {
        mainOrigin,
        remoteOrigin,
        gwBase,
        localProject,
        remoteProject,
        remoteRepo,
        remoteStore,
        localStartRun,
        localStore,
        mainRequestPaths,
      } = await rig.startTwoServerGatewayFixture({
        localRemote: 'https://user:secret-token@GitLab.Example.com/Acme/App.git',
        remoteRemote: 'ssh://git@gitlab.example.com:2222/acme/app.git',
      });

      // 1. Remote health through gateway: hosted mode, no boot project, CORS dropped.
      const healthRes = await fetch(`${gwBase}/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('access-control-allow-origin')).toBeNull();
      const health = healthResponseSchema.parse(await healthRes.json());
      expect(health.bootProject).toBeNull();
      expect(health.capabilities.localHandoff).toBe(false);
      expect(health.capabilities.settingsAdmin).toBe(false);

      // 2. GET /api/v1/hosts/projects returns local + remote projects with S1 field limits.
      await waitForProjectDetails(mainOrigin);
      await waitForProjectDetails(remoteOrigin);
      const hostsProjectsRes = await fetch(`${mainOrigin}/api/v1/hosts/projects`);
      expect(hostsProjectsRes.status).toBe(200);
      const rawHostsProjects = await hostsProjectsRes.json() as { hosts: Array<Record<string, unknown>> };
      const hostsProjects = hostsProjectsResponseSchema.parse(rawHostsProjects);
      expect(hostsProjects.local.projects.map((p) => p.id)).toContain(localProject.id);
      expect(hostsProjects.local.projects.find((p) => p.id === localProject.id)?.repoIdentity).toBe('gitlab.example.com/acme/app');
      expect(hostsProjects.hosts).toHaveLength(1);
      expect(hostsProjects.hosts[0]).toMatchObject({ id: 'remote-b', state: 'connected' });
      expect(hostsProjects.hosts[0]?.projects?.map((p) => p.id)).toEqual([remoteProject.id]);
      expect(hostsProjects.hosts[0]?.projects?.[0]?.repoIdentity).toBe('gitlab.example.com/acme/app');
      expect(Object.keys(rawHostsProjects.hosts[0]!).sort()).toEqual(['id', 'label', 'projects', 'state']);

      // 3. Create task on Server B through the gateway (mock:cezar-ask + mock:resume-cezar-done).
      const createRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: mainOrigin,
          cookie: 'session=must-not-cross',
          authorization: 'Bearer must-not-cross',
        },
        body: JSON.stringify({
          workflow: 'quick-task',
          task: 'mock:cezar-ask mock:resume-cezar-done',
          runner: 'claude',
        }),
      });
      const createText = await createRes.text();
      expect(createRes.status, createText).toBe(201);
      const { id: runId } = JSON.parse(createText) as { id: string };
      expect(runId).toBeTruthy();

      // 4. Open SSE stream on the run through the gateway and confirm anti-buffering headers pass through.
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/events`, {
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      expect(sseRes.headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
      const sseReader = sseRes.body!.getReader();
      expect((await sseReader.read()).done).toBe(false);
      sseAbort.abort();
      await sseReader.cancel().catch(() => undefined);

      // 5. Wait for question, answer through gateway, wait for completion, and read diff.
      // The question is an open question card (hearsay-tools/squawk#5226); the plain message answers
      // it as the run's one open question (spec R4).
      // Server B's store reports each state; the gateway then serves it.
      const store = remoteStore();
      const readRunThroughGateway = async (): Promise<RunView> => {
        const res = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}`);
        const text = await res.text();
        expect(res.status, text).toBe(200);
        return JSON.parse(text) as RunView;
      };
      await waitForRunWrite(store.lifecycle, () => {
        const run = store.getRun(runId)!;
        expect(isTerminalStatus(run.status) || (run.status === RUN_STATUS.waiting && openQuestionCard(run) !== undefined), run.status).toBe(true);
      });
      // bound: one read; the run holds this state until the test answers the card.
      const waitingRun = await readRunThroughGateway();
      expect(waitingRun).toMatchObject({ id: runId, status: RUN_STATUS.waiting });
      expect(openQuestionCard(waitingRun)?.payload?.questions?.[0]?.question).toContain('Which test library?');

      const answerRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: mainOrigin },
        body: JSON.stringify({ text: 'Library: Vitest' }),
      });
      expect(answerRes.status).toBe(200);
      expect(await answerRes.json()).toEqual({ delivered: true });

      await waitForRunWrite(store.lifecycle, () => {
        const { status } = store.getRun(runId)!;
        expect(isTerminalStatus(status), status).toBe(true);
      });
      // bound: one read; a terminal status is final.
      const finishedRun = await readRunThroughGateway();
      expect(finishedRun.id).toBe(runId);
      expect([RUN_STATUS.review, RUN_STATUS.done]).toContain(finishedRun.status);
      expect(finishedRun.worktreePath).toBeTruthy();

      const diffRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/diff`);
      expect(diffRes.status).toBe(200);
      expect(await diffRes.text()).toContain('notes.md');

      // 6. Forwarded worktree images, report previews, and HTML artifact downloads carry gateway sandbox CSP and nosniff.
      writeFileSync(join(finishedRun.worktreePath!, 'shot.png'), TINY_PNG);
      const rawFileRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/files?path=shot.png&raw=1`);
      expect(rawFileRes.status).toBe(200);
      expect(rawFileRes.headers.get('content-type')).toBe('image/png');
      expect(rawFileRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(rawFileRes.headers.get('content-security-policy')).toBe(EXPECTED_GATEWAY_CSP);

      const htmlSource = join(rig.makeTempDir('hsq-gw-artifact-'), 'report.html');
      writeFileSync(htmlSource, '<!doctype html><script>alert(1)</script>', 'utf8');
      const published = await publishArtifact(artifactDirectory(projectPaths(remoteRepo).write, runId), runId, htmlSource);
      const previewRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/artifacts/${published.id}`);
      expect(previewRes.status).toBe(200);
      expect(previewRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(previewRes.headers.get('content-security-policy')).toBe(EXPECTED_GATEWAY_CSP);
      expect(await previewRes.json()).toMatchObject({ type: 'file', content: '<!doctype html><script>alert(1)</script>' });

      const artifactRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/artifacts/${published.id}/download`);
      expect(artifactRes.status).toBe(200);
      expect(artifactRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(artifactRes.headers.get('content-security-policy')).toBe(EXPECTED_GATEWAY_CSP);
      expect(await artifactRes.text()).toContain('<script>alert(1)</script>');

      // 7. Zero requests reached Server A's own task routes.
      expect(localStartRun).not.toHaveBeenCalled();
      expect(localStore.queries.listRuns()).toEqual([]);
      expect(mainRequestPaths.filter((p) => p.startsWith('/api/v1/runs') || p.startsWith('/api/v1/p/'))).toEqual([]);
    },
  );
});
