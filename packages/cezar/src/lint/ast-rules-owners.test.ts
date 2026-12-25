import { AST_RULES } from './plugin.ts';
import { ruleCases } from './ast-rule.testkit.ts';

// Every former YAML case, with its original source and diagnostic count (hearsay-tools/squawk#3774).

ruleCases(AST_RULES.find(rule => rule.name === "agent-session-send-outside-handoff")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "handToTransport(state, session, ids, wire => wire.sendAgentMessage(content, ids));",
    "handToTransport(state, session, [], wire => wire.sendMessage(content));",
    "manager.sendMessage(id, content);",
    "this.host.sendMessage(runId, entry.content, entry.messageId);",
    "host.sendMessage(id, content, messageId);",
    "this.sendMessage(runId, content);",
    "class Manager { #modules; send() { this.#modules.inputDelivery.sendMessage(runId, content, messageId); } }"
  ],
  "invalid": [
    "session.sendMessage(content);",
    "state.liveSession.session.sendMessage(content);",
    "session.sendAgentMessage(content, ids);",
    "state.inputState.writeInput(() => session.sendAgentMessage(content, ids));",
    "wire.sendMessage(content);",
    "this.manager.sendAgentMessage(content, ids);"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "ask-requested-read-outside-projection")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "store.appendEvent(runId, { type: 'ask.requested', requestId, questions })",
    "sink.handle({ type: 'ask.requested', requestId, questions: [] })",
    "const reducers = new Map([['ask.requested', reduceAskRequested]])",
    "const kept = ['ask.requested', 'human-input-delivered']",
    "const turn = events.find((event) => event.type === 'turn.completed')",
    "if (event.type === 'ask.requested.v2') return",
    "const note = type === 'my ask.requested'",
    "const ask = pendingAskOf(events); const questions = ask?.questions",
    "const payload = askPayloadOf(event)"
  ],
  "invalid": [
    "const ask = [...events].reverse().find((event) => event.type === 'ask.requested')",
    "const ask = events.find((event) => event.type === \"ask.requested\")",
    "const ask = events.find(e => e.type == 'ask.requested')",
    "const other = events.filter((event) => event.type !== 'ask.requested')",
    "if (event.type === 'ask.requested') { use(event.questions) }",
    "if ('ask.requested' === event.type) return event.context",
    "switch (event.type) { case 'ask.requested': return event.questions }"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "card-close-outside-exits")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "closeQuestionCard(store, engine, id, cardId, { phase: 'submitted', resolvedBy: 'operator', answer, barrier: 'outcome' })",
    "const options = { phase: 'submitted', answer, ...(queued ? { queueWake: false } : {}) }",
    "applyCardExit(store, engine, id, { cardId, exit: 'agent-clear' })",
    "const next = { ...card, phase: 'open' }",
    "const next = { ...card, [phase]: 'cleared' }",
    "const next = { ...card, phase: 'submitting', submitToken }",
    "const settled = { ...wait, phase: 'resolved', resolvedAt: now }",
    "const outcome = { cardId: card.id, resolvedBy: card.resolvedBy, resolvedAt: card.resolvedAt }",
    "if (card.phase === 'cleared') return"
  ],
  "invalid": [
    "const next = { ...card, phase: 'cleared' }",
    "const next = { ...strip(card), phase: 'dismissed' as const, updatedAt: now }",
    "const next = { ...card, 'phase': answered ? 'submitted' : 'cleared' }",
    "const next = { id, kind, phase: 'submitted', resolvedAt: now }",
    "const next = { ...card, phase: close.phase, resolvedAt: now, resolvedBy }",
    "card.phase = 'cleared'",
    "const next = { ...card, ['phase']: 'cleared' }",
    "const next = { ...card, [`phase`]: `cleared` }",
    "const next = { id, ['phase']: close.phase, ['resolvedAt']: now, ['resolvedBy']: who }",
    "card['phase'] = 'cleared'",
    "cards[0]!.phase = answered ? 'submitted' : 'cleared'",
    "Object.assign(card, { phase: 'cleared' })"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "detached-spawn-outside-helper")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "spawn('git', ['status'], { stdio: 'ignore' })",
    "spawn('git', ['status'], { detached: false })",
    "const options = { detachedAt: true }",
    "const detached = true",
    "child.detached === true"
  ],
  "invalid": [
    "spawn('xdg-open', [url], { stdio: 'ignore', detached: true })",
    "spawn('/bin/sh', ['-c', command], { cwd, env, detached: true, stdio: ['ignore', fd, fd] })",
    "const options = { 'detached': true }",
    "const options: SpawnOptions = { detached: true }"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "e2e-raw-run-seed")!, {
  "file": "packages/web/e2e/fixture.e2e.ts",
  "valid": [
    "seedRuns(root, [{ id: 'fixture', status: RUN_STATUS.done }])",
    "writeFileSync(join(root, '.ai/squawk/config.json'), JSON.stringify(config))",
    "readFileSync(join(root, '.ai/squawk/runs.json'), 'utf8')",
    "writeFileSync('notes.txt', 'runs.json')"
  ],
  "invalid": [
    "writeFileSync(join(root, '.ai/squawk/runs.json'), JSON.stringify([run]))",
    "fs.writeFileSync(join(root, '.ai', 'squawk', 'runs.json'), '[]', 'utf8')",
    "await writeFile(join(root, 'runs.json'), JSON.stringify(runs))",
    "await fs.promises.writeFile(`${root}/.ai/squawk/runs.json`, '[]')",
    "const file = join(root, '.ai/squawk/runs.json'); writeFileSync(file, '[]')",
    "const file = 'runs.json'; appendFileSync(file, '[]')",
    "const file = join(root, 'runs.json'); createWriteStream(file)"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "git-spawn-outside-helper")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "await runGit(['status'], { cwd })",
    "gitSync(['rev-parse', 'HEAD'], { cwd })",
    "spawnGit(['status'], { cwd })",
    "await git(cwd, ['status'])",
    "spawn('gh', ['repo', 'clone', url])",
    "execFile('du', ['-sk', path])",
    "spawn(cmd, args)",
    "execFile(bin, args, options)",
    "const exec = async (cmd: string, args: string[]) => run(cmd, args); exec('git', ['init'])",
    "spawnCommandRunner('git', ['init'], options)",
    "joinPath(home, 'git', 'attributes')",
    "exec('github status')",
    "execFile('gitx', [])",
    "exec('git', ['status'])"
  ],
  "invalid": [
    "execFile('git', ['status'], { cwd })",
    "execFile(\"git\", args, options, callback)",
    "execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' })",
    "spawn('git', ['status'])",
    "spawnSync(`git`, ['status'])",
    "childProcess.spawn('git', ['status'])",
    "cp.execFile('git', ['status'], callback)",
    "promisify(execFile)('git', ['status'])",
    "const exec = promisify(execFile); exec('git', ['--version'])",
    "const run = promisify(execFile); async function f() { await run('git', ['status'], { cwd }) }",
    "exec('git status')",
    "execSync(`git rev-parse HEAD`)"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "json-valid-outside-guard")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "const where = guardedJsonSql(\"json_extract(summary, '$.pinned') IS 1\", 0)",
    "const sql = `SELECT id FROM runs WHERE ${guardedJsonSql(rule, 0, ['data'])}`",
    "const where = 'archived = 0 AND live = 0'",
    "const note = 'is json_valid_ish'"
  ],
  "invalid": [
    "const where = `CASE WHEN json_valid(summary) THEN (${sql}) ELSE 1 END`",
    "const where = \"CASE WHEN json_valid(data) THEN json_extract(data, '$.x') ELSE 0 END\"",
    "const where = 'json_valid (s.summary) AND json_valid(s.data)'",
    "db.prepare(`SELECT id FROM runs WHERE json_valid(summary)`)"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "liveness-timer-outside-owner")!, {
  "file": "packages/cezar/src/workflows/run/fixture.ts",
  "valid": [
    "const timer = this.timers.arm({ kind: 'idle-close', runId, delayMs }, expire)",
    "clearTimeout(timer)",
    "cancelLivenessTimer(state.boundary.idleTimer)",
    "let watchdog: ReturnType<typeof setInterval>",
    "queueMicrotask(run)",
    "setImmediate(run)"
  ],
  "invalid": [
    "const timer = setTimeout(() => expire(), 1000)",
    "this.autosaveTimer = setInterval(save, AUTOSAVE_INTERVAL_MS)",
    "globalThis.setTimeout(run, 0)",
    "await new Promise(resolve => setTimeout(resolve, 500))",
    "await timers.setTimeout(500)"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "nudge-fact-write-outside-owner")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "type Event = { kind: 'nudge-fact'; phase: 'retire' }",
    "const refused = state.boundary.nudge?.state === 'refused'",
    "transitionTurnBoundary(state, { kind: 'turn-started', phase: 'clear-boundary', session })",
    "return { kind: 'nudge', cause: 'no-wait', autonomous: true }",
    "retireNudge(state)"
  ],
  "invalid": [
    "transitionTurnBoundary(state, { kind: 'nudge-fact', phase: 'retire', session })",
    "transitionTurnBoundary(state, { kind: 'nudge-fact', phase: 'record', session, nudge: { cause: 'autonomous', state: 'refused' } })",
    "const event = { kind: \"nudge-fact\", phase: \"retire\" }"
  ]
});

ruleCases(AST_RULES.find(rule => rule.name === "question-close-outside-settlement")!, {
  "file": "packages/cezar/src/fixture.ts",
  "valid": [
    "questionSettlement.closed(runId, askSeq, 'finish')",
    "closeQuestionCard(store, engine, id, cardId, { phase: 'submitted', resolvedBy: 'operator', answer, barrier: 'outcome' })",
    "export function closeAsk(store, retire, taskId, close) { retire(taskId); }"
  ],
  "invalid": [
    "closeAsk(store, retire, taskId, { type: 'human-ask-closed', askSeq, reason: 'finish' })",
    "this.peers.workerQuestions.closeAsk(runId, close)",
    "settleQuestionCardOnAskClose(store, engine, taskId, close, answer)",
    "settleQuestionCardOnAcceptedAnswer(store, engine, taskId, close, answer)"
  ]
});

// A computed receiver still ends in the module API's inputDelivery member.
ruleCases(AST_RULES.find(rule => rule.name === 'agent-session-send-outside-handoff')!, {
  file: 'packages/cezar/src/workflows/run/fixture.ts',
  valid: [
    'getModules().inputDelivery.sendMessage(id, text)',
    'getModules()?.inputDelivery.sendMessage(id, text)',
    'getModules().inputDelivery?.sendMessage(id, text)',
    'getModules()?.inputDelivery?.sendMessage?.(id, text)',
  ],
  invalid: [
    'getModules().inputDelivery.sendAgentMessage(text, ids)',
    'getModules().otherDelivery.sendMessage(id, text)',
    "getModules()['inputDelivery'].sendMessage(id, text)",
  ],
});
