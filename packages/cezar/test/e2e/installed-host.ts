import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import '../../src/core-registries.testkit.ts';
import { projectPaths } from '../../src/project-paths.ts';
import { setRunStatus } from '../../src/runs/run-store.testkit.ts';
import { RunStore } from '../../src/runs/store.ts';
import { artifactDirectory, publishArtifact } from '../../src/task-files/artifact-kind.ts';
import { cleanChildEnv, initFixtureRepo } from './copy-out.ts';

/** An installed Squawk: its CLI, the project it serves and its home. */
export interface Host {
  cli: string;
  cwd: string;
  home: string;
}

/** `hsq <args>` with no terminal. */
export function hsq({ cli, cwd, home }: Host, ...args: string[]): Promise<{ code: unknown; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = execFile(process.execPath, [cli, ...args], { cwd, env: cleanChildEnv(home), timeout: 60_000 },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin?.end();
  });
}

/** Fill a new Git project with one finished task that published a report and a text file. */
export async function publishFiles(repo: string) {
  await initFixtureRepo(repo, []);
  const data = projectPaths(repo).write;
  const store = RunStore.open(data);
  try {
    const { id } = store.createRun({ title: 'Release test', workflow: 'quick-task', task: 'Publish files', steps: [] });
    const publish = async (name: string, content: string) => {
      const source = join(repo, name);
      await writeFile(source, content);
      return publishArtifact(artifactDirectory(data, id), id, source, { key: 'release' });
    };
    const html = await publish('release.html', '<title>Release notes</title>');
    const text = await publish('changes.txt', 'New features');
    setRunStatus(store, id, RUN_STATUS.done);
    return { html, text, runId: id };
  } finally {
    store.close();
  }
}

/** Boot the installed cockpit, pass `check` the API URL of its project, then kill the process. */
export async function withServer<T>({ cli, cwd, home }: Host, check: (project: string) => Promise<T>) {
  const child = spawn(process.execPath, [cli, 'serve', '--port', '0', '--no-open'], {
    cwd, env: cleanChildEnv(home, { HSQ_DRY_RUN: '1', HSQ_REMOTE: '0' }),
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL',
  });
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  let diagnostics = '';
  child.on('error', error => { diagnostics += String(error); });
  child.stderr.on('data', chunk => { diagnostics += String(chunk); });
  const lines = createInterface({ input: child.stdout });
  try {
    for await (const line of lines) {
      const url = /cockpit → (http:\/\/\S+)/.exec(line)?.[1];
      if (url) return await check(`${url}/api/v1/p/default`);
      diagnostics += `${line}\n`;
    }
    assert.fail(`Installed cockpit did not start: ${diagnostics}`);
  } finally {
    lines.close();
    child.kill('SIGKILL');
    await closed;
  }
}

/** Read `path` under a project's API URL as JSON, after a check of the HTTP status. */
export async function get(project: string, path: string, status = 200) {
  const response = await fetch(`${project}/${path}`, { signal: AbortSignal.timeout(10_000) });
  const body = await response.text();
  assert.equal(response.status, status, `${path}: ${body}`);
  return status === 200 ? JSON.parse(body) as unknown : undefined;
}
