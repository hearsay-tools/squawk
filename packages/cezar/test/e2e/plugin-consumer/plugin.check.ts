import assert from 'node:assert/strict';
import test from 'node:test';
import { createPluginTestHost } from '@hearsay-tools/squawk/plugin/test';
import kitPlugin from './kit.ts';
import plugin from './plugin.ts';

const entry = (name: string) => import.meta.resolve(`@hearsay-tools/squawk/${name}`);

test('the server kit, the plugin api and the feature kit load from one folder of the installed package', async () => {
  assert.deepEqual(['plugin', 'plugin/feature'].map(entry), ['./index.js', './feature.js'].map(file => new URL(file, entry('plugin/test')).href));
  assert.deepEqual(Object.keys(await import('@hearsay-tools/squawk/plugin/test')), ['createPluginTestHost', 'startPluginTestCockpit']);
});

test('the server kit serves the route a plugin registers', async () => {
  const host = await createPluginTestHost(plugin);
  try {
    const project = await host.createProject();
    const run = await host.seedRun({ title: 'Release' });
    const text = await host.publishArtifact(run.id, { name: 'notes.txt', content: 'New features' });
    await host.publishArtifact(run.id, { name: 'release.html', content: '<title>Release</title>' });
    const response = await host.request(`/api/v1/p/${project.id}/text-files`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ id: text.id, name: 'notes.txt' }]);
  } finally {
    await host.close();
  }
});

test('the server kit seeds a task and its project', async () => {
  const host = await createPluginTestHost(plugin);
  try {
    await host.createProject();
    const run = await host.seedRun({ options: { 'text-option': true } });
    assert.deepEqual(host.taskOptions(run.id), { 'text-option': true });

    const question = host.askQuestion(run.id, { questions: [{ header: 'Scope', question: 'Which file?' }], context: 'Two files fit.' });
    question.answer('The first');
    assert.deepEqual(host.runEvents(run.id).map(event => event.type), ['ask.requested', 'card.created', 'card.submitted', 'user-message', 'human-input-delivered']);

    host.appendRunEvent(run.id, { type: 'text-files.saved', name: 'notes.txt' });
    const note = (await host.publicTranscript(run.id)).at(-1);
    assert.deepEqual([note?.type, note?.text], ['cockpit.note', 'Saved notes.txt']);

    await host.setProjectKeys({ textFiles: { folder: 'notes' } });
    assert.deepEqual((await host.projectKeys()).textFiles, { folder: 'notes' });
  } finally {
    await host.close();
  }
});

test('setTaskOption changes a staged option in the server kit', async () => {
  const host = await createPluginTestHost(kitPlugin);
  try {
    const project = await host.createProject();
    const run = await host.seedRun();
    const response = await host.request(`/api/v1/p/${project.id}/kit/${run.id}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: true }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(host.taskOptions(run.id), { 'kit-hooks': true });
  } finally {
    await host.close();
  }
});

test('a command of the command kit reads a task of the server kit, and refuses a worker', async () => {
  const host = await createPluginTestHost(kitPlugin);
  try {
    await host.createProject();
    const task = await host.seedRun();
    const worker = await host.seedRun({ workerOf: task.id });
    const shown = await host.runCommand(['kit', 'on', task.id]);
    assert.deepEqual([shown.exitCode, shown.stderr], [0, '']);
    assert.equal((JSON.parse(shown.stdout) as { on: boolean }).on, true);
    const refused = await host.runCommand(['kit', 'on', worker.id]);
    assert.notEqual(refused.exitCode, 0);
    assert.deepEqual(JSON.parse(refused.stdout), { code: 'worker', error: `use the task ${task.id}` });
    assert.deepEqual(host.taskOptions(worker.id), {});
  } finally {
    await host.close();
  }
});

test('the server kit evaluates what the plugin adds to a task', async () => {
  const host = await createPluginTestHost(plugin);
  try {
    const project = await host.createProject();
    const run = await host.seedRun({ options: { 'text-option': true } });
    assert.deepEqual(await host.taskBadges(run.id), [{ id: 'text-badge', order: 1, icon: 'file-text', label: 'Text' }]);
    assert.deepEqual(host.taskRowLabels(run.id), [{ id: 'text-label', icon: 'file-text', text: 'queued' }]);
    assert.deepEqual((await host.taskActions(run.id)).map(item => item.id), ['text-act']);
    assert.equal(await host.runTaskAction(run.id, { providerId: 'text-actions', actionId: 'act' }), 'ok');
    assert.deepEqual((await host.newTaskOptions()).map(item => item.id), ['text-option']);
    assert.equal(await host.checkNewTaskOptions({ 'text-option': false }), 'text only');
    assert.equal(await host.launchPrompt(run.id), `Text files of ${project.id}`);
  } finally {
    await host.close();
  }
});

test('the server kit runs a command that reaches the host over HTTP', async () => {
  const host = await createPluginTestHost(plugin);
  try {
    await host.createProject();
    assert.deepEqual(await host.runCommand(['text-files']), { exitCode: 1, stdout: '\n', stderr: 'no text files\n' });
    const run = await host.seedRun();
    await host.publishArtifact(run.id, { name: 'notes.txt', content: 'New features' });
    assert.deepEqual(await host.runCommand(['text-files'], { runId: run.id }), { exitCode: 0, stdout: 'notes.txt\n', stderr: '' });
  } finally {
    await host.close();
  }
});
