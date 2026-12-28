// A small ACP client that records every frame it sends and reads (hearsay-tools/squawk#5969).
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const REQUEST_TIMEOUT_MS = 120_000;
const EXIT_GRACE_MS = 5_000;

/** Picks one answer for each form field: the first choice, else a short text. */
export function formAnswer(schema) {
  const first = field => field.enum?.[0] ?? field.oneOf?.[0]?.const ?? field.anyOf?.[0]?.const;
  const answer = field => {
    if (field.type === 'array') return [first(field.items ?? {}) ?? 'blue'];
    if (field.type === 'boolean') return true;
    if (field.type === 'number' || field.type === 'integer') return 1;
    return first(field) ?? 'blue';
  };
  return Object.fromEntries(Object.entries(schema?.properties ?? {}).map(([name, field]) => [name, answer(field)]));
}

const permissionOption = (params, kind) => params.options.find(option => option.kind === kind) ?? params.options.find(option => option.kind.startsWith(kind.split('_')[0]));

export class WireClient {
  frames = [];
  #next = 0;
  #pending = new Map();
  #watchers = new Set();
  #started = performance.now();
  #exitCode;

  constructor({ command, args, cwd, env, permission = 'allow_once', capabilities = {} }) {
    this.permission = permission;
    this.capabilities = capabilities;
    this.child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    this.stderr = '';
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk).slice(-4000); });
    this.child.stdin.on('error', () => {});
    this.exited = new Promise(resolve => {
      this.child.on('error', error => { this.stderr += error.message; resolve(-1); });
      this.child.on('exit', resolve);
    });
    void this.exited.then(code => {
      this.#exitCode = code;
      this.#fail(new Error(`the agent exited with code ${code}`));
    });
    createInterface({ input: this.child.stdout }).on('line', line => this.#read(line));
  }

  #fail(error) {
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }

  #record(from, frame) {
    this.frames.push({ t: Number(((performance.now() - this.#started) / 1000).toFixed(3)), from, frame });
    for (const watcher of this.#watchers) watcher();
  }

  #write(frame) {
    this.#record('client', frame);
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  #read(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    this.#record('agent', frame);
    if (frame.method && frame.id !== undefined) this.#answer(frame);
    else if (frame.id !== undefined) {
      this.#pending.get(frame.id)?.resolve(frame);
      this.#pending.delete(frame.id);
    }
  }

  #answer({ id, method, params }) {
    if (method === 'session/request_permission') {
      const option = permissionOption(params, this.permission);
      return this.#write({ jsonrpc: '2.0', id, result: { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } } });
    }
    if (method === 'elicitation/create') return this.#write({ jsonrpc: '2.0', id, result: { action: 'accept', content: formAnswer(params.requestedSchema) } });
    return this.#write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }

  /** Resolves with the whole response frame, error responses included. */
  request(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    if (this.#exitCode !== undefined) return Promise.reject(new Error(`the agent exited with code ${this.#exitCode}`));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new Error(`${method} got no answer in ${timeoutMs / 1000} s`)); }, timeoutMs);
      const settle = done => value => { clearTimeout(timer); done(value); };
      this.#pending.set(id, { resolve: settle(resolve), reject: settle(reject) });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) { this.#write({ jsonrpc: '2.0', method, params }); }

  /** The first frame from index `from` on that matches, or undefined at the deadline. */
  async waitFor(matches, { from = 0, timeoutMs = 60_000 } = {}) {
    const find = () => this.frames.slice(from).find(entry => entry.from === 'agent' && matches(entry.frame));
    let watcher;
    let timer;
    const found = new Promise(resolve => {
      watcher = () => { const entry = find(); if (entry) resolve(entry); };
      timer = setTimeout(() => resolve(undefined), timeoutMs);
      this.#watchers.add(watcher);
      watcher();
    });
    try { return await Promise.race([found, this.exited.then(() => find())]); } finally { clearTimeout(timer); this.#watchers.delete(watcher); }
  }

  initialize() {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...this.capabilities },
      clientInfo: { name: 'squawk-recorder', version: '1' },
    }, 30_000);
  }

  /** Closes stdin, waits for exit, and optionally stops the process group. Returns how the agent left. */
  async close({ killGroup = true, graceMs = EXIT_GRACE_MS } = {}) {
    this.child.stdin.end();
    const code = await Promise.race([this.exited, delay(graceMs, 'timeout', { ref: false })]);
    if (killGroup) this.killGroup();
    if (code !== 'timeout') return `exit ${code}`;
    return killGroup ? 'stopped by a signal' : 'still running after stdin close';
  }

  killGroup() {
    try { process.kill(-this.child.pid, 'SIGKILL'); } catch { /* the group is gone */ }
  }
}
