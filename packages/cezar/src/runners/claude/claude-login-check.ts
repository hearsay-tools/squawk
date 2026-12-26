import { randomUUID } from 'node:crypto';
import { agentsLoginRefusal } from '@hearsay-tools/squawk/plugin/runtime';
import { z, type AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { SHELL_PREFIX } from './claude-login-shell.ts';

type AgentsLogin = NonNullable<AgentRunSpec['agentsLogin']>;
type Env = Readonly<Record<string, string | undefined>>;

const READ_TIMEOUT_MS = 15_000;
const SCOPES: Readonly<Record<string, string>> = { userSettings: 'user', projectSettings: 'project', localSettings: 'local', policySettings: 'managed' };
/** `sources` goes from the lowest to the highest. `flagSettings` is what Squawk sends. */
const settingsSchema = z.object({ sources: z.array(z.object({
  source: z.string(),
  settings: z.object({ env: z.record(z.string(), z.unknown()).nullish() }),
})) });
const answerSchema = z.object({ response: z.object({ request_id: z.string(), subtype: z.string(), response: z.unknown().optional(), error: z.unknown().optional() }) });

/** The proxy of the session under this name or the same name in the other case. Empty: the session has none at all. */
function proxyOf(session: Env, name: string): string | undefined {
  const other = name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase();
  return session[name] ?? session[other] ?? (session.ALL_PROXY || session.all_proxy ? undefined : '');
}

/**
 * Throws a refusal when a setting of Claude Code makes the login impossible, or changes the route to
 * GitHub that Squawk checked. `answer`: the response to `get_settings`. `session`: the variables of
 * Claude Code. An error names settings, never values.
 */
export function checkClaudeSettings(answer: unknown, login: AgentsLogin, session: Env): void {
  const refuse = (reason: string): never => { throw agentsLoginRefusal(login.login, reason); };
  const parsed = settingsSchema.safeParse(answer);
  const own = parsed.data?.sources.findIndex(({ source }) => source === 'flagSettings') ?? -1;
  if (!parsed.success || own < 0) return refuse('this Claude Code did not return its settings as expected, so Squawk cannot check them. Update Claude Code');

  const settings = new Map<string, { value: string; scope: string }>();
  for (const [index, { source, settings: { env } }] of parsed.data.sources.entries()) {
    if (index === own) continue;
    const scope = SCOPES[source] ?? source;
    for (const [name, value] of Object.entries(env ?? {})) {
      if (name === SHELL_PREFIX && index > own) refuse(`the ${scope} Claude Code setting env.${SHELL_PREFIX} replaces the program that gives each command the login. Ask your administrator to remove it`);
      settings.set(name, { value: String(value), scope });
    }
  }
  const prefix = settings.get(SHELL_PREFIX);
  if (prefix?.value) refuse(`the Claude Code setting env.${SHELL_PREFIX} in the ${prefix.scope} settings starts each command, and Squawk needs it for the login. Remove it there`);
  if (session[SHELL_PREFIX]) refuse(`the variable ${SHELL_PREFIX} in the environment of the session starts each command, and Squawk needs it for the login. Remove it there`);

  // With this variable from the login itself, no proxy serves GitHub.
  const direct = login.variables.includes('NO_PROXY');
  for (const [name, { value, scope }] of settings) {
    const reroutes = /^GIT_CONFIG/i.test(name) ? value !== session[name] : !direct && /^(HTTPS|ALL)_PROXY$/i.test(name) && value !== proxyOf(session, name);
    if (reroutes) {
      refuse(`the Claude Code setting env.${name} in the ${scope} settings changes how git and gh reach GitHub, and Squawk did not check it. Remove it there, or set it in the environment of Squawk`);
    }
  }
}

interface Host {
  write(frame: Record<string, unknown>): void;
  refused(error: Error): void;
}

/**
 * Asks Claude Code for its settings before the first message, and holds each message until the answer
 * passes. Claude Code answers after its SessionStart hooks, so their time does not count as silence.
 */
export class ClaudeLoginCheck {
  private readonly id = randomUUID();
  private readonly hooks = new Set<unknown>();
  private held: (() => void)[] | undefined = [];
  private timer: NodeJS.Timeout | undefined;
  private readonly login: AgentsLogin;
  private readonly session: Env;
  private readonly host: Host;

  constructor(login: AgentsLogin, session: Env, host: Host) {
    this.login = login;
    this.session = session;
    this.host = host;
    host.write({ type: 'control_request', request_id: this.id, request: { subtype: 'get_settings' } });
    this.arm();
  }

  /** Runs `write` now, or after the check. */
  send(write: () => void): void {
    if (this.held) this.held.push(write);
    else write();
  }

  /** Takes the answer, also a late one, because it holds the user's settings; false for every other frame. */
  handle(frame: { type?: string; subtype?: string; hook_id?: unknown }): boolean {
    if (frame.type === 'system' && (frame.subtype === 'hook_started' || frame.subtype === 'hook_response')) {
      if (frame.subtype === 'hook_started') this.hooks.add(frame.hook_id);
      else this.hooks.delete(frame.hook_id);
      this.arm();
      return false;
    }
    const answer = frame.type === 'control_response' ? answerSchema.safeParse(frame).data?.response : undefined;
    if (answer?.request_id !== this.id) return false;
    if (this.held) this.settle(answer);
    return true;
  }

  /** The session ends: nothing that waits is sent. */
  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.held = undefined;
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.held || this.hooks.size > 0) return;
    this.timer = setTimeout(() => this.refuse(`It gave no answer in ${READ_TIMEOUT_MS / 1000} seconds. Start the task again`), READ_TIMEOUT_MS);
    this.timer.unref?.();
  }

  private settle({ subtype, response, error }: { subtype: string; response?: unknown; error?: unknown }): void {
    if (subtype !== 'success') {
      // The error of Claude Code can quote the settings, so it stays out of the text.
      const unknown = /unsupported control request/i.test(String(error));
      this.refuse(unknown ? 'This Claude Code cannot return them: update Claude Code' : 'Run claude in the project and correct the error in its settings');
      return;
    }
    try { checkClaudeSettings(response, this.login, this.session); } catch (refusal) {
      this.close();
      this.host.refused(refusal as Error);
      return;
    }
    const waiting = this.held ?? [];
    this.close();
    for (const write of waiting) write();
  }

  private refuse(reason: string): void {
    this.close();
    this.host.refused(agentsLoginRefusal(this.login.login, `Claude Code did not return its settings, so Squawk cannot check them. ${reason}`));
  }
}
