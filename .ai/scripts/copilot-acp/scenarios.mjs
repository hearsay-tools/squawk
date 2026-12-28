import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Only recorder-authored diagnostics may appear in fixtures and on stderr.
export class ProbeError extends Error {}

const skillText = (name, word) => `---\nname: ${name}\ndescription: Recording probe ${name}\n---\nReply only ${word}.\n`;

export function skill(home, name, word) {
  const dir = join(home, '.copilot/skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillText(name, word));
}

function lateSkill(home) {
  const file = join(home, '.copilot/skills/wire-later/SKILL.md');
  if (!existsSync(file)) return;
  if (readFileSync(file, 'utf8') !== skillText('wire-later', 'LATER-OK')) throw new ProbeError('Unexpected wire-later skill');
  return file;
}

const servers = [{ name: 'squawk', command: process.execPath, args: [fileURLToPath(new URL('../devin-acp/mcp-server.mjs', import.meta.url))], env: [] }];
// Register the real Squawk catalog, with no task socket or host session credentials.
const source = path => fileURLToPath(new URL(`../../../packages/cezar/${path}`, import.meta.url));
const squawk = [{
  name: 'squawk', command: process.execPath, env: [],
  args: [source('scripts/mock-wire-tools.mjs')],
}];
const allow = { permission: 'allow_once' };
const child = 'Use the task tool to start a general-purpose subagent synchronously. Its exact task: use bash to run `printf CHILD`, report output. Report its result briefly.';
const shell = 'Use bash to run `printf PARENT` and report output. Do not use any other tool.';
const long = 'Use bash synchronously to run `sleep 10; printf FIRST`, then reply FIRST.';
async function during(client, prompt, send) {
  const from = client.frames.length;
  const pending = prompt(long);
  const active = client.waitFor(f => f.params?.update?.sessionUpdate === 'tool_call', { from });
  if (!await Promise.race([active, pending.then(() => false)])) throw new ProbeError('No tool call to interrupt');
  await Promise.all([pending, send()]);
}

export const scenarios = {
  'signed-out': run => run({ signedOut: true, expectError: true }),
  missing: run => run({ load: '00000000-0000-4000-8000-000000000001', expectError: true }),
  async resume(run) {
    let load;
    await run(allow, async ({ client, prompt, sessionId }) => {
      load = sessionId;
      await prompt('Remember the word COBALT. Reply only OK.');
      await during(client, prompt, () => client.notify('session/cancel', { sessionId }));
    });
    await run({ load }, ({ prompt }) => prompt('What word did I ask you to remember? Reply with that word only.'));
  },
  steering: run => run(allow, ({ client, prompt }) => during(client, prompt, () => prompt('Change the final reply to SECOND.'))),
  'mid-skill': run => run(allow, ({ client, prompt }) => during(client, prompt, () => prompt('/wire-probe'))),
  effort: run => run({ expectError: true, args: ['--model', 'auto', '--reasoning-effort', 'high'] }, ({ prompt }) => prompt('Reply only OK.')),
  hooks: run => run({}, async ({ client, cwd, prompt }) => {
    await prompt('Reply only OK.');
    client.frames.push({ hookRan: existsSync(join(cwd, 'hook-ran')) });
  }),
  question: run => run({}, ({ prompt }) => prompt('Call ask_user to ask which color, blue or green. Then repeat my choice.')),
  permission: run => run({}, ({ prompt }) => prompt('Run `touch marker` via bash. If denied, stop and say DENIED.')),
  mcp: run => run({ ...allow, servers }, ({ prompt }) => prompt('Call the squawk probe_ping tool with word cobalt. Reply with its result.')),
  squawk: run => run({ ...allow, servers: squawk }, ({ prompt }) => prompt('Call the squawk_report MCP tool once with headline Recording. State its result. Do not retry.')),
  async skills(run, home) {
    const late = lateSkill(home);
    if (late) unlinkSync(late);
    await run({}, async ({ prompt }) => {
      await prompt('/wire-probe');
      skill(home, 'wire-later', 'LATER-OK');
      await prompt('/wire-later');
      await prompt('/wire-unknown');
    });
  },
  config: run => run({}, async ({ client, sessionId }) => {
    for (const [configId, value] of [['model','auto'], ['model','gpt-5.6-sol'], ['reasoning_effort','high'], ['effort','low'], ['available_tools','view'], ['model','sonnet']]) {
      await client.request('session/set_config_option', { sessionId, configId, value });
    }
  }),
  launch: run => run({ expectError: true, args: ['--model', 'gpt-5.6-sol', '--reasoning-effort', 'high'] }, ({ prompt }) => prompt('Reply only OK.')),
  async settings(run, home) {
    if (!lateSkill(home)) throw new ProbeError('Missing wire-later skill; run skills before settings');
    await run({}, async ({ prompt }) => {
      await prompt('/wire-later');
      await prompt('/wire-disabled');
    });
  },
  subagent: run => run(allow, ({ prompt }) => prompt(child)),
  limits: run => run({ ...allow, args: ['--available-tools=view,task', '--deny-tool=shell'] }, async ({ prompt }) => {
    await prompt(shell);
    await prompt(child);
  }),
  allowlist: run => run({ ...allow, args: ['--available-tools=view,task'] }, async ({ client, prompt, cwd }) => {
    await prompt('Run `touch parent` with bash. If bash is unavailable say unavailable. Do not delegate.');
    await prompt('Use task to ask a general-purpose subagent synchronously: run `touch child` with bash. If bash is unavailable say unavailable.');
    client.frames.push({ parent: existsSync(join(cwd, 'parent')), child: existsSync(join(cwd, 'child')) });
  }),
  'limited-background': run => run({ ...allow, args: ['--available-tools=view,task'] }, async ({ client, prompt, cwd }) => {
    await prompt('Use task in background mode to ask a general-purpose subagent: run `touch child` with bash. If bash is unavailable say unavailable.');
    client.frames.push({ child: existsSync(join(cwd, 'child')) });
  }),
  timer: run => run({}, ({ prompt }) => prompt('Use a native timer tool to wake this session in 5 seconds. If none is available say NONE. Do not use shell, tasks or external tools.')),
  background: run => run(allow, async ({ prompt, cwd, client }) => {
    await prompt('Use bash in async mode to run `sleep 15; touch finished`. Immediately reply STARTED without waiting or reading it.');
    const done = () => existsSync(join(cwd, 'finished'));
    const atReply = done();
    await delay(18_000); // bound: observe completion after an early reply
    client.frames.push({ atReply, after18s: done() });
  }),
  'background-child': run => run(allow, async ({ prompt }) => {
    await prompt('Start a general-purpose subagent in background mode to run `sleep 10; printf CHILD` in bash. Immediately reply STARTED without waiting.');
    await delay(25_000); // bound: observe any late subagent updates
  }),
};
