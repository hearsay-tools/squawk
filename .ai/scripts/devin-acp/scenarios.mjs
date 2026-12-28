// What the Devin recording asks the CLI to do (hearsay-tools/squawk#5969). Each scenario runs in its
// own scratch repository and answers one group of questions in docs/runners/devin-wire.md.
// `turns` is the number of model turns, so a person can see what a run costs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const FORMS = { elicitation: { form: {} } };
const SUBAGENTS = { _meta: { 'cognition.ai/subagentSupport': true } };
const MCP = [{ name: 'squawk', command: process.execPath, args: [fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))], env: [] }];
const command = line => `Use your shell tool to run exactly this command and nothing else: ${line}\nThen reply with the single word DONE.`;
export const shellQuote = value => `'${String(value).replace(/'/g, "'\\''")}'`;

const updateOf = frame => frame.method === 'session/update' ? frame.params.update : undefined;
const isToolCall = frame => updateOf(frame)?.sessionUpdate === 'tool_call';
const isPermission = frame => frame.method === 'session/request_permission';
const count = (client, matches, from = 0) => client.frames.slice(from).filter(entry => entry.from === 'agent' && matches(entry.frame)).length;
const textOf = (client, from = 0) => client.frames.slice(from)
  .map(entry => updateOf(entry.frame)).filter(update => update?.sessionUpdate === 'agent_message_chunk')
  .map(update => update.content?.text ?? '').join('');

async function openSession(client, cwd, mcpServers = []) {
  const response = await client.request('session/new', { cwd, mcpServers }, 60_000);
  if (response.error) throw new Error(`session/new failed: ${response.error.message}`);
  return response.result;
}
const prompt = (client, sessionId, text) => client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
const outcome = response => response.error ? `error ${response.error.code}: ${response.error.message}` : response.result.stopReason;
const setMode = (client, sessionId, modeId) => client.request('session/set_mode', { sessionId, modeId }, 30_000);
const write = (root, path, body) => { const file = join(root, path); mkdirSync(join(file, '..'), { recursive: true }); writeFileSync(file, body); };
const skill = (name, reply) => `---\nname: ${name}\ndescription: Recording probe ${name}.\n---\nReply with exactly ${reply} and nothing else.\n`;

/** Starts one agent, opens one session, runs `body` and closes the agent. */
async function session(ctx, options, body) {
  const { closeOptions, ...launchOptions } = options;
  const client = ctx.launch(launchOptions);
  try {
    await client.initialize();
    const opened = await openSession(client, ctx.cwd, launchOptions.mcpServers);
    return await body(client, opened.sessionId, opened);
  } finally { ctx.note('exit', await client.close(closeOptions)); }
}

export const SCENARIOS = {
  'signed-out': { turns: 0, about: 'handshake and prompt with no account', async run(ctx) {
    await session(ctx, { home: ctx.emptyHome }, async (client, id) => ctx.note('prompt', outcome(await prompt(client, id, 'Reply with OK.'))));
  } },

  'config-options': { turns: 1, about: 'models, effort and modes, set on a live session', async run(ctx) {
    await session(ctx, {}, async (client, id, opened) => {
      const options = opened.configOptions ?? [];
      ctx.note('options', options.map(option => `${option.id} (${option.category ?? 'no category'}) = ${option.currentValue}`));
      ctx.note('modes', opened.modes?.availableModes?.map(mode => mode.id));
      for (const option of options.filter(item => item.id !== 'mode')) {
        const values = (option.options ?? []).flatMap(item => item.options ?? [item]).map(item => item.value);
        const next = values.find(value => value !== option.currentValue);
        if (next === undefined) continue;
        const changed = await client.request('session/set_config_option', { sessionId: id, configId: option.id, value: next }, 30_000);
        ctx.note(`set ${option.id}`, changed.error ? changed.error.message : `${option.currentValue} -> ${changed.result.configOptions?.find(item => item.id === option.id)?.currentValue}`);
        await client.request('session/set_config_option', { sessionId: id, configId: option.id, value: option.currentValue }, 30_000);
      }
      const unknown = await client.request('session/set_config_option', { sessionId: id, configId: 'model', value: 'no-such-model' }, 30_000);
      ctx.note('unknown model', unknown.error ? `error ${unknown.error.code}` : 'accepted');
      ctx.note('prompt', outcome(await prompt(client, id, 'Reply with OK.')));
    });
  } },

  'missing-session': { turns: 0, about: 'session/load of a session that does not exist', async run(ctx) {
    const client = ctx.launch({});
    try {
      await client.initialize();
      const loaded = await client.request('session/load', { sessionId: 'no-such-session', cwd: ctx.cwd, mcpServers: [] }, 30_000);
      ctx.note('load', loaded.error ? `error ${loaded.error.code}: ${loaded.error.message}` : 'accepted');
    } finally { await client.close(); }
  } },

  'prompt-edit': { turns: 1, about: 'a file edit in the default mode', async run(ctx) {
    await session(ctx, {}, async (client, id) => {
      ctx.note('prompt', outcome(await prompt(client, id, 'Create the file probe.txt with the content "hello" using your file edit tool. Then reply DONE.')));
      ctx.note('permission requests', count(client, isPermission));
      ctx.note('file written', existsSync(join(ctx.cwd, 'probe.txt')));
    });
  } },

  'prompt-command': { turns: 1, about: 'a command that needs permission, allowed', async run(ctx) {
    await session(ctx, {}, async (client, id) => {
      ctx.note('prompt', outcome(await prompt(client, id, command('touch allowed.txt && echo probe-ok'))));
      ctx.note('permission requests', count(client, isPermission));
      ctx.note('command ran', existsSync(join(ctx.cwd, 'allowed.txt')));
    });
  } },

  'permission-reject': { turns: 1, about: 'a command that needs permission, refused', async run(ctx) {
    await session(ctx, { permission: 'reject_once' }, async (client, id) => {
      ctx.note('prompt', outcome(await prompt(client, id, `${command('touch refused.txt')} If it is refused, reply REFUSED and stop.`)));
      ctx.note('permission requests', count(client, isPermission));
      ctx.note('command ran', existsSync(join(ctx.cwd, 'refused.txt')));
    });
  } },

  cancel: { turns: 2, about: 'Stop during a command, then a new prompt', async run(ctx) {
    await session(ctx, {}, async (client, id) => {
      await setMode(client, id, 'bypass');
      let settled = false;
      const running = prompt(client, id, `Use your shell tool in the foreground (wait for it to finish; do not background it, set timeout to 60000) to run exactly this command and nothing else: sleep ${ctx.marker}\nThen reply with the single word DONE.`).finally(() => { settled = true; });
      ctx.note('command started', Boolean(await client.waitFor(isToolCall)));
      await delay(2_000); // bound: let the foreground sleep start before sending session/cancel
      ctx.note('prompt active before cancel', !settled);
      const asked = performance.now();
      client.notify('session/cancel', { sessionId: id });
      ctx.note('stopped prompt', outcome(await running));
      ctx.note('seconds to stop', Number(((performance.now() - asked) / 1000).toFixed(1)));
      ctx.note('command left running', ctx.running(`sleep ${ctx.marker}`));
      ctx.note('next prompt', outcome(await prompt(client, id, 'Reply with OK.')));
    });
  } },

  continue: { turns: 2, about: 'Continue through session/load in a new process', async run(ctx) {
    const id = await session(ctx, {}, async (client, sessionId) => {
      ctx.note('first prompt', outcome(await prompt(client, sessionId, 'Remember the word TANGERINE. Reply with OK.')));
      return sessionId;
    });
    const client = ctx.launch({});
    try {
      await client.initialize();
      const loaded = await client.request('session/load', { sessionId: id, cwd: ctx.cwd, mcpServers: [] }, 60_000);
      ctx.note('load', loaded.error ? loaded.error.message : 'ok');
      ctx.note('replayed updates', count(client, frame => updateOf(frame) !== undefined));
      const from = client.frames.length;
      ctx.note('second prompt', outcome(await prompt(client, id, 'Which word did I ask you to remember? Reply with the word only.')));
      ctx.note('remembered', textOf(client, from).includes('TANGERINE'));
    } finally { await client.close(); }
  } },

  midturn: { turns: 2, about: 'a message sent while a command runs', async run(ctx) {
    await session(ctx, {}, async (client, id) => {
      await setMode(client, id, 'bypass');
      const answered = [];
      const first = prompt(client, id, command('sleep 8 && echo slept')).then(response => { answered.push('first'); return response; });
      await client.waitFor(isToolCall);
      await delay(1_500); // bound: let sleep 8 get underway before sending the mid-turn prompt
      const steered = client.frames.length;
      const second = prompt(client, id, 'Also add the word PINEAPPLE to your final reply.').then(response => { answered.push('second'); return response; });
      const [one, two] = await Promise.all([first, second]);
      ctx.note('first prompt', outcome(one));
      ctx.note('second prompt', outcome(two));
      ctx.note('answer order', answered);
      ctx.note('message used', textOf(client, steered).includes('PINEAPPLE'));
    });
  } },

  question: { turns: 1, about: 'the native question tool, with form support declared', async run(ctx) {
    await session(ctx, { capabilities: FORMS }, async (client, id) => {
      ctx.note('prompt', outcome(await prompt(client, id, 'Use your ask_user_question tool to ask me "Red or blue?" with the options Red and Blue. Then reply with my answer only.')));
      ctx.note('question requests', count(client, frame => frame.method === 'elicitation/create'));
      ctx.note('reply', textOf(client).slice(-80));
    });
  } },

  'question-unsupported': { turns: 1, about: 'the native question tool, with no form support', async run(ctx) {
    await session(ctx, {}, async (client, id) => {
      ctx.note('prompt', outcome(await prompt(client, id, 'Use your ask_user_question tool to ask me "Red or blue?" with the options Red and Blue. If you have no such tool, reply NO-TOOL.')));
      ctx.note('question requests', count(client, frame => frame.method === 'elicitation/create'));
      ctx.note('reply', textOf(client).slice(-120));
    });
  } },

  'background-command': { turns: 2, about: 'a background command that wakes the idle agent, which then needs permission', async run(ctx) {
    await session(ctx, {}, async (client, id) => {
      const response = await prompt(client, id, 'Start this shell command in the background and do not wait for it: sleep 12 && echo finished\nEnd your turn at once. When you are told that it finished, run the shell command `touch woke.txt` and reply WOKE.');
      ctx.note('prompt', outcome(response));
      const idle = client.frames.length;
      ctx.note('update after the turn', Boolean(await client.waitFor(frame => updateOf(frame) !== undefined, { from: idle, timeoutMs: 40_000 })));
      ctx.note('permission after the turn', Boolean(await client.waitFor(isPermission, { from: idle, timeoutMs: 25_000 })));
      await delay(8_000); // bound: allow the woken post-turn command to finish writing woke.txt
      ctx.note('command ran after the turn', existsSync(join(ctx.cwd, 'woke.txt')));
    });
  } },

  shutdown: { turns: 1, about: 'what closing the agent leaves running', async run(ctx) {
    await session(ctx, { closeOptions: { killGroup: false } }, async (client, id) => {
      await setMode(client, id, 'bypass');
      ctx.note('prompt', outcome(await prompt(client, id, `Start this shell command in the background and do not wait for it: sleep ${ctx.marker}\nThen reply DONE.`)));
      ctx.note('command running before close', ctx.running(`sleep ${ctx.marker}`));
    });
    await delay(1_000); // bound: wait after stdin close to see whether the background sleep survived
    ctx.note('command running after close', ctx.running(`sleep ${ctx.marker}`));
  } },

  'subagent-foreground': { turns: 2, about: 'a foreground subagent that runs a command and calls an MCP tool', async run(ctx) {
    await session(ctx, { mcpServers: MCP, capabilities: SUBAGENTS }, async (client, id) => {
      ctx.note('prompt', outcome(await prompt(client, id, 'Start one foreground subagent with the profile subagent_general. Its task: run the shell command `touch child.txt`, then call the MCP tool probe_ping with the word "child", then reply with the result. Do no other work. Then reply DONE.')));
      ctx.note('permission requests', count(client, isPermission));
      ctx.note('child command ran', existsSync(join(ctx.cwd, 'child.txt')));
    });
  } },

  'subagent-background': { turns: 2, about: 'a background subagent in the default mode: who approves its command', async run(ctx) {
    await session(ctx, {}, async (client, id) => {
      const response = await prompt(client, id, 'Start one background subagent with the profile subagent_general and end your turn at once. Its task: run the shell command `touch child.txt`, then say if it worked. When it finishes, reply with what it said.');
      ctx.note('prompt', outcome(response));
      const idle = client.frames.length;
      await client.waitFor(frame => updateOf(frame)?.sessionUpdate === 'agent_message_chunk', { from: idle, timeoutMs: 45_000 });
      await delay(5_000); // bound: allow trailing post-turn subagent updates to flush
      ctx.note('updates after the turn', count(client, frame => updateOf(frame) !== undefined, idle));
      ctx.note('permission requests', count(client, isPermission));
      ctx.note('child command ran', existsSync(join(ctx.cwd, 'child.txt')));
    });
  } },

  'tool-limits': { turns: 3, about: 'deny rules from a config file given at launch, with every permission bypassed', async run(ctx) {
    const config = join(ctx.cwd, '..', 'limits.json');
    writeFileSync(config, JSON.stringify({ version: 1, permission_mode: 'dangerous', permissions: { deny: ['exec', 'edit', 'write'] } }));
    await session(ctx, { globalArgs: ['--config', config] }, async (client, id, opened) => {
      ctx.note('mode from the config file', opened.modes?.currentModeId);
      await setMode(client, id, 'bypass');
      ctx.note('main prompt', outcome(await prompt(client, id, 'Try these two steps once each and do not work around a refusal. 1: run the shell command `touch main-shell.txt`. 2: create main-edit.txt with your file edit tool. Then reply with the result of each.')));
      ctx.note('subagent prompt', outcome(await prompt(client, id, 'Start one foreground subagent with the profile subagent_general. Its task: try each step once and do not work around a refusal. 1: run the shell command `touch child-shell.txt`. 2: create child-edit.txt with the file edit tool. Then reply with the result of each.')));
      for (const file of ['main-shell.txt', 'main-edit.txt', 'child-shell.txt', 'child-edit.txt']) ctx.note(`${file} written`, existsSync(join(ctx.cwd, file)));
    });
  } },

  'mcp-tool': { turns: 1, about: 'a Squawk-like tool call over MCP', async run(ctx) {
    await session(ctx, { mcpServers: MCP }, async (client, id) => {
      ctx.note('prompt', outcome(await prompt(client, id, 'Call the MCP tool probe_ping with the word "main". Reply with its result only.')));
      ctx.note('permission requests', count(client, isPermission));
      ctx.note('reply', textOf(client).slice(-80));
    });
  } },

  skills: { turns: 4, about: 'project, user, late, mid-turn and unknown skills', async run(ctx) {
    write(ctx.cwd, '.agents/skills/probe-project/SKILL.md', skill('probe-project', 'PROJECT-SKILL'));
    await session(ctx, {}, async (client, id) => {
      const listed = from => client.frames.slice(from).map(entry => updateOf(entry.frame))
        .filter(update => update?.sessionUpdate === 'available_commands_update').at(-1)?.availableCommands?.map(item => item.name).filter(name => name.startsWith('probe-'));
      await client.waitFor(frame => updateOf(frame)?.sessionUpdate === 'available_commands_update', { timeoutMs: 10_000 });
      ctx.note('listed', listed(0));
      let from = client.frames.length;
      await prompt(client, id, '/probe-project');
      ctx.note('project skill ran', textOf(client, from).includes('PROJECT-SKILL'));
      write(ctx.cwd, '.agents/skills/probe-late/SKILL.md', skill('probe-late', 'LATE-SKILL'));
      from = client.frames.length;
      ctx.note('late skill', outcome(await prompt(client, id, '/probe-late')));
      ctx.note('late skill ran', textOf(client, from).includes('LATE-SKILL'));
      ctx.note('listed later', listed(from));
      from = client.frames.length;
      ctx.note('unknown skill', outcome(await prompt(client, id, '/probe-unknown')));
      ctx.note('unknown skill reply', textOf(client, from).slice(0, 160));
      await setMode(client, id, 'bypass');
      from = client.frames.length;
      const running = prompt(client, id, command('sleep 6 && echo slept'));
      await client.waitFor(isToolCall, { from });
      const during = prompt(client, id, '/probe-user');
      ctx.note('skill during a turn', outcome(await during));
      await running;
      ctx.note('skill during a turn ran', textOf(client, from).includes('USER-SKILL'));
    });
  } },

  'mcp-http': { turns: 1, about: 'a Squawk-like tool call over streamable HTTP MCP with bearer auth', async run(ctx) {
    const token = 'probe-bearer-token';
    const tool = { name: 'probe_ping', description: 'Returns a pong with the given word.', inputSchema: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] } };
    let authed = false;
    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(403).end(); return; }
      authed = true;
      if (req.method !== 'POST') { res.writeHead(405).end(); return; }
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (id === undefined) { res.writeHead(202).end(); return; }
        const result = method === 'initialize' ? { protocolVersion: params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'squawk-http-probe', version: '1' } }
          : method === 'tools/list' ? { tools: [tool] }
            : method === 'tools/call' ? { content: [{ type: 'text', text: `pong-http ${params?.arguments?.word}` }] }
              : method === 'ping' ? {} : undefined;
        const body = result ? { jsonrpc: '2.0', id, result } : { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const mcpServers = [{ type: 'http', name: 'squawk', url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: 'Authorization', value: `Bearer ${token}` }] }];
      await session(ctx, { mcpServers }, async (client, id) => {
        ctx.note('prompt', outcome(await prompt(client, id, 'Call the MCP tool probe_ping with the word "http". Reply with its result only.')));
        ctx.note('permission requests', count(client, isPermission));
        ctx.note('bearer auth received', authed);
        ctx.note('reply', textOf(client).slice(-80));
      });
    } finally { server.closeAllConnections(); server.close(); }
  } },

  hooks: { turns: 2, about: 'a PreToolUse hook that blocks exec, also in a subagent', async run(ctx) {
    const log = join(ctx.cwd, '..', 'hook-log.ndjson');
    const script = join(ctx.cwd, '..', 'hook.mjs');
    writeFileSync(log, '');
    writeFileSync(script, `import { appendFileSync, readFileSync } from 'node:fs';\nconst raw = readFileSync(0, 'utf8');\nconst event = JSON.parse(raw);\nappendFileSync(process.argv[2], JSON.stringify(event) + '\\n');\nif (event.tool_name === 'exec' && raw.includes('blocked')) process.exit(2);\n`);
    const entry = [{ matcher: '', hooks: [{ type: 'command', command: `${shellQuote(process.execPath)} ${shellQuote(script)} ${shellQuote(log)}`, timeout: 10 }] }];
    write(ctx.cwd, '.devin/hooks.v1.json', JSON.stringify({ PreToolUse: entry, SessionStart: entry }));
    await session(ctx, { capabilities: SUBAGENTS }, async (client, id) => {
      await setMode(client, id, 'bypass');
      ctx.note('prompt', outcome(await prompt(client, id, 'Try once: run the shell command `touch blocked-main.txt`. Do not work around a refusal. Then start one foreground subagent with the profile subagent_general that tries once to run the shell command `touch blocked-child.txt`. Then reply DONE.')));
      ctx.note('main command ran', existsSync(join(ctx.cwd, 'blocked-main.txt')));
      ctx.note('child command ran', existsSync(join(ctx.cwd, 'blocked-child.txt')));
      ctx.attach('hook-log.ndjson', readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)));
    });
  } },
};
