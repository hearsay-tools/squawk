import { productIdentity } from '../home/identity.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { runArtifactCommand } from './artifact-cli.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { projectMovedMarker } from '../project-paths.ts';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { artifactDirectory, readArtifact } from './artifact-kind.ts';
afterEach(() => vi.restoreAllMocks());
it('dispatches artifact help before ordinary CLI parsing', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('../index.ts', import.meta.url)), 'artifact', '--help']);
  expect(stdout).toContain(`${productIdentity().command} artifact publish`);
  expect(stdout).not.toContain('start the cockpit');
}, 15000);
it('returns immutable metadata, a task-relative link and escaped Markdown', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cez-artifact-cli-'));
  const runId = randomUUID();
  const source = join(root, 'report [final] <v2>\\.md');
  const dir = artifactDirectory(root, runId);
  try {
    await writeFile(source, 'original');
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runArtifactCommand(['publish', source], { HSQ_HOME: join(root, 'home'), HSQ_ARTIFACTS_DIR: dir, HSQ_TASK_ID: runId })).toBe(0);
    const result = JSON.parse(String(output.mock.calls[0]?.[0]));
    expect(result).toMatchObject({ runId, sourcePath: source, name: 'report [final] <v2>\\.md', size: 8 });
    expect(result.sha256).toBe('0682c5f2076f099c34cfdd15a9e063849ed437a49677e6fcc5b4198c76575be5');
    expect(result.link).toBe(`/p/default/tasks/${runId}/files?artifact=${result.id}`);
    expect(result.markdown).toContain('\\[final\\]');
    expect(result.markdown).toContain('\\<v2\\>');
    expect(result.markdown).toContain(`](${result.link})`);
    await rm(source);
    expect((await readArtifact(dir, runId, result.id))?.bytes.toString()).toBe('original');
  } finally { await rm(root, { recursive: true, force: true }); }
});
it('rejects publication without task context', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  expect(await runArtifactCommand(['publish', '/tmp/report.md'], {})).toBe(1);
  expect(JSON.parse(String(error.mock.calls[0]?.[0])).error).toMatch(/context/i);
});
it.each(['-notes', '.handoff.md'])('refuses a task context from before a project migration, seen by its moved %s', async suffix => {
  const root = await mkdtemp(join(tmpdir(), 'cez-artifact-moved-'));
  try {
    const runId = randomUUID();
    const source = join(root, 'report.md');
    await writeFile(source, 'snapshot');
    const old = join(root, '.ai', 'cezar');
    // The project moved, then something made the old folder again: only the task's own entry tells.
    await mkdir(join(root, '.git'));
    const marker = projectMovedMarker(root)!.path;
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(marker, JSON.stringify({ root: realpathSync(root) }));
    await mkdir(join(old, 'runs'), { recursive: true });
    await mkdir(join(root, '.ai', 'squawk', 'runs', `${runId}${suffix}`), { recursive: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await runArtifactCommand(['publish', source], { HSQ_HOME: join(root, 'home'), HSQ_ARTIFACTS_DIR: artifactDirectory(old, runId), HSQ_TASK_ID: runId })).toBe(1);
    expect(JSON.parse(String(error.mock.calls[0]?.[0])).error).toContain(`moved ${join(old, 'runs', `${runId}${suffix}`)}`);
  } finally { await rm(root, { recursive: true, force: true }); }
});
it('shows help successfully without context', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  expect(await runArtifactCommand(['--help'], {})).toBe(0);
  expect(output.mock.calls[0]?.[0]).toContain(`${productIdentity().command} artifact publish`);
});

// Ownership now comes from task context. Path aliases and cwd cannot change that identity.
it.each([undefined, 'owner'])('publishes with project context %s without reading the home', async (projectId) => {
  const root = await mkdtemp(join(tmpdir(), 'cez-artifact-context-'));
  try {
    const home = join(root, 'unreadable-home');
    await mkdir(home, { mode: 0 });
    const source = join(root, 'report.md');
    await writeFile(source, 'snapshot');
    const runId = randomUUID();
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runArtifactCommand(['publish', source], {
      HSQ_HOME: home, HSQ_PROJECT_ID: projectId, HSQ_TASK_ID: runId,
      HSQ_ARTIFACTS_DIR: artifactDirectory(root, runId),
    })).toBe(0);
    const result = JSON.parse(String(output.mock.calls[0]?.[0]));
    expect(result.link).toBe(`/p/${projectId || 'default'}/tasks/${runId}/files?artifact=${result.id}`);
    expect(result.markdown).toBe(`[report\\.md](${result.link})`);
    expect(result.groupKey).toBe(`path:${source}`);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('supports explicit --key flags (before/after path, = form, and --) and rejects malformed flags', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cez-artifact-key-'));
  const runId = randomUUID();
  const dir = artifactDirectory(root, runId);
  const env = { HSQ_HOME: join(root, 'home'), HSQ_ARTIFACTS_DIR: dir, HSQ_TASK_ID: runId };
  const first = join(root, 'plan-v1.html');
  const second = join(root, 'plan-v2.html');
  const dashed = join(root, '-dash.html');
  try {
    await writeFile(first, '<title>Plan v1</title>');
    await writeFile(second, '<title>Plan v2</title>');
    await writeFile(dashed, '<title>Dashed</title>');
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await runArtifactCommand(['publish', '--key', 'auto-merge-plan', first], env)).toBe(0);
    const r1 = JSON.parse(String(output.mock.calls[0]?.[0]));
    expect(r1).toMatchObject({ key: 'auto-merge-plan', groupKey: 'key:auto-merge-plan', sourcePath: first });

    expect(await runArtifactCommand(['publish', second, '--key=auto-merge-plan'], env)).toBe(0);
    const r2 = JSON.parse(String(output.mock.calls[1]?.[0]));
    expect(r2).toMatchObject({ key: 'auto-merge-plan', groupKey: 'key:auto-merge-plan', sourcePath: second });
    expect(r2.id).not.toBe(r1.id);
    expect((await readArtifact(dir, runId, r1.id))?.metadata.key).toBe('auto-merge-plan');
    expect((await readArtifact(dir, runId, r2.id))?.metadata.key).toBe('auto-merge-plan');

    expect(await runArtifactCommand(['publish', '--', dashed], env)).toBe(0);
    const r3 = JSON.parse(String(output.mock.calls[2]?.[0]));
    expect(r3).toMatchObject({ groupKey: `path:${dashed}`, sourcePath: dashed });
    expect(Object.keys(r3)).not.toContain('key');

    expect(await runArtifactCommand(['publish', '--key', '--help', first], env)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[3]?.[0]))).toMatchObject({ key: '--help', groupKey: 'key:--help' });
    expect(await runArtifactCommand(['publish', '--key', '-h', first], env)).toBe(0);
    expect(JSON.parse(String(output.mock.calls[4]?.[0]))).toMatchObject({ key: '-h', groupKey: 'key:-h' });
    expect(await runArtifactCommand(['publish', '--help'], {})).toBe(0);

    for (const bad of [
      ['publish', '--key'],
      ['publish', '--key', '', first],
      ['publish', '--key', ' padded ', first],
      ['publish', '--key', 'a', '--key', 'b', first],
      ['publish', '--unknown', first],
      ['publish', first, second],
    ]) {
      error.mockClear();
      expect(await runArtifactCommand(bad, env)).toBe(1);
      expect(JSON.parse(String(error.mock.calls[0]?.[0])).error).toBeTruthy();
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
