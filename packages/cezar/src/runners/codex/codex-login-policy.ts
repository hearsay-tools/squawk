import { isDeepStrictEqual } from 'node:util';
import { agentsLoginRefusal } from '@hearsay-tools/squawk/plugin/runtime';
import { z, type AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { type CodexAppServerRpc, CodexRpcResponseError } from './codex-app-server-transport.ts';

/**
 * Codex decides with `shell_environment_policy` which variables a command gets, so a policy can
 * remove the Agents login, and `git` and `gh` then use the host login without a message. The thread
 * config puts the login back: Codex applies `set` after each policy except the include list.
 */
type AgentsLogin = NonNullable<AgentRunSpec['agentsLogin']>;
type Env = Readonly<Record<string, string | undefined>>;

const POLICY = 'shell_environment_policy';
const READ_TIMEOUT_MS = 15_000;
const policySchema = z.object({
  inherit: z.enum(['all', 'core', 'none']).nullish(),
  ignore_default_excludes: z.boolean().nullish(),
  set: z.record(z.string(), z.string()).nullish(),
  exclude: z.array(z.string()).nullish(),
  include_only: z.array(z.string()).nullish(),
  filters: z.record(z.string(), z.enum(['include', 'exclude'])).nullish(),
});
type Policy = z.infer<typeof policySchema>;
const answerSchema = z.object({ layers: z.array(z.object({
  name: z.object({ type: z.string(), file: z.string().optional() }),
  // Codex does not check the policy of a disabled layer, so it is parsed only when the layer counts.
  config: z.object({ [POLICY]: z.unknown().optional() }),
  disabledReason: z.string().nullish(),
})) });

interface Layer { policy: Policy; managed: boolean; file?: string | undefined }
/** The policy that the layers give together, with the layer that each part comes from. */
interface Merged {
  set: Map<string, { value: string; from: Layer }>;
  include: { field: 'include_only' | 'filters'; patterns: string[]; from: Layer | undefined };
  exclude: string[];
  inherit: 'all' | 'core' | 'none';
  ignoreDefaultExcludes: boolean;
}
/** What Squawk sends to Codex, and what a command then gets. */
export interface CodexLogin {
  config: Record<string, unknown>;
  command: Record<string, string>;
  /** The names that Codex sets for each command, also those of the user. */
  set: ReadonlySet<string>;
  /** If the policy surely removes a name that is not in `set`. Codex then also drops it from its snapshot. */
  removes: (name: string) => boolean;
}

/** Merges as Codex does: `set` and `filters` by name, `include_only` as a whole. A layer with one form
 *  of the filters drops the other form of the layers below it. */
function merge(lowToHigh: readonly Layer[]): Merged {
  const set: Merged['set'] = new Map();
  let include: Merged['include'] = { field: 'include_only', patterns: [], from: undefined };
  let filters = new Map<string, string>();
  let [exclude, inherit, ignoreDefaultExcludes]: [string[], Merged['inherit'], boolean] = [[], 'all', true];
  const filtersThat = (wanted: string): string[] => [...filters].filter(([, action]) => action === wanted).map(([pattern]) => pattern);
  for (const from of lowToHigh) {
    const { policy } = from;
    inherit = policy.inherit ?? inherit;
    ignoreDefaultExcludes = policy.ignore_default_excludes ?? ignoreDefaultExcludes;
    for (const [name, value] of Object.entries(policy.set ?? {})) set.set(name, { value, from });
    if (policy.filters) {
      for (const [pattern, action] of Object.entries(policy.filters)) filters.set(pattern.toLowerCase(), action);
      include = { field: 'filters', patterns: filtersThat('include'), from };
      exclude = filtersThat('exclude');
    } else if (policy.include_only || policy.exclude) {
      filters = new Map();
      exclude = policy.exclude ?? (include.field === 'filters' ? [] : exclude);
      if (policy.include_only) include = { field: 'include_only', patterns: policy.include_only, from };
      else if (include.field === 'filters') include = { field: 'include_only', patterns: [], from };
    }
  }
  return { set, include, exclude, inherit, ignoreDefaultExcludes };
}

/** Codex patterns have `*` and `?`, and ignore the case. */
function matches(name: string, pattern: string): boolean {
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, String.raw`\$&`).replaceAll('*', '.*').replaceAll('?', '.');
  return new RegExp(`^${source}$`, 'is').test(name);
}

const CORE = ['PATH', 'SHELL', 'TMPDIR', 'TEMP', 'TMP', 'HOME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LOGNAME', 'USER'];
const DEFAULT_EXCLUDES = ['*KEY*', '*SECRET*', '*TOKEN*'];

/** What the policy does with the variables of a command, in the order of `populate_env` in Codex 0.179.0. */
function applyPolicy({ set, include, exclude, inherit, ignoreDefaultExcludes }: Merged, session: Env): Pick<CodexLogin, 'command' | 'set' | 'removes'> {
  const inherited = { all: ['*'], core: CORE, none: [] }[inherit];
  const removed = ignoreDefaultExcludes ? exclude : [...exclude, ...DEFAULT_EXCLUDES];
  const isOneOf = (name: string, patterns: readonly string[]): boolean => patterns.some(pattern => matches(name, pattern));
  const inherits = (name: string): boolean => isOneOf(name, inherited) && !isOneOf(name, removed);
  const listed = (name: string): boolean => include.patterns.length === 0 || isOneOf(name, include.patterns);
  const env = new Map<string, string>();
  for (const [name, value] of Object.entries(session)) if (value !== undefined && inherits(name)) env.set(name, value);
  for (const [name, { value }] of set) env.set(name, value);
  return { command: Object.fromEntries([...env].filter(([name]) => listed(name))), set: new Set(set.keys()), removes: name => !inherits(name) || !listed(name) };
}

/** Every host of the session and of the user's `set`, so neither loses one. */
function noProxy(session: Env, set: Merged['set']): string | undefined {
  const own = [session.NO_PROXY, session.no_proxy].filter(Boolean);
  if (own.length === 0) return undefined;
  const hosts = [...own, set.get('NO_PROXY')?.value, set.get('no_proxy')?.value].flatMap(list => (list ?? '').split(',')).map(host => host.trim()).filter(Boolean);
  return hosts.includes('*') ? '*' : [...new Set(hosts)].join(',');
}

/** What each command must get: the login, the Git entries that its numbers count, and the hosts that no proxy may serve. */
function required(login: AgentsLogin, session: Env, set: Merged['set']): Record<string, string> {
  const wanted: Record<string, string> = {};
  for (const [name, value] of Object.entries(session)) {
    if (value !== undefined && (login.variables.includes(name) || /^GIT_CONFIG_(COUNT|(KEY|VALUE)_\d+)$/.test(name))) wanted[name] = value;
  }
  const hosts = noProxy(session, set);
  if (hosts !== undefined) Object.assign(wanted, { NO_PROXY: hosts, no_proxy: hosts });
  // `set` cannot remove a name, and `git commit` stops on an empty one.
  for (const name of set.keys()) {
    const field = /^GIT_(?:AUTHOR|COMMITTER)_(NAME|EMAIL)$/.exec(name)?.[1];
    if (field) wanted[name] = field === 'NAME' ? login.author.name : login.author.email;
  }
  return wanted;
}

function refuseUncheckedRoute(login: AgentsLogin, session: Env, set: Merged['set']): void {
  // With this variable from the login itself, no proxy serves GitHub.
  const direct = login.variables.includes('NO_PROXY');
  for (const [name, { value }] of set) {
    const reroutes = /^GIT_CONFIG/i.test(name) || (!direct && /^(HTTPS|ALL)_PROXY$/i.test(name));
    if (reroutes && value !== session[name]) {
      throw agentsLoginRefusal(login.login, `the Codex setting ${POLICY}.set.${name} changes how git and gh reach GitHub, and Squawk did not check it. Remove it there, or set it in the environment of Squawk`);
    }
  }
}

export const someNames = (names: readonly string[]): string => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

function refuseOverridden(login: AgentsLogin, wanted: Record<string, string>, { set, include }: Merged): void {
  const refuse = (setting: string, from: Layer | undefined, effect: string): never => {
    throw agentsLoginRefusal(login.login, `the managed Codex setting ${POLICY}.${setting}${from?.file ? ` in ${from.file}` : ''} ${effect}. Ask your administrator to allow this`);
  };
  for (const [name, value] of Object.entries(wanted)) {
    const actual = set.get(name);
    if (actual?.value !== value) refuse(`set.${name}`, actual?.from, `replaces the ${name} of the login`);
  }
  if (include.patterns.length === 0) return;
  const removed = Object.keys(wanted).filter(name => !include.patterns.some(pattern => matches(name, pattern)));
  if (removed.length > 0) refuse(include.field, include.from, `removes ${someNames(removed)}`);
}

/** If this start makes Codex trust a project that has no trust setting. `unknown`: Squawk leaves the permissions to Codex. */
export type CodexProjectTrust = 'given' | 'never' | 'unknown';

/** If a disabled layer applies in the thread. Only a reason that is known to be final rules it out, because Codex can change its texts. */
function applies(disabledReason: string | null | undefined, trust: CodexProjectTrust): boolean | 'unknown' {
  if (!disabledReason) return true;
  if (trust === 'never' || disabledReason.includes('is marked as untrusted')) return false;
  return trust === 'given' && disabledReason.includes('as a trusted project') ? true : 'unknown';
}

/**
 * The thread config that gives the Agents login to each command, from an answer of `config/read`.
 * `session`: the variables of the app-server. Throws a refusal when a policy makes the login
 * impossible. An error names settings, never values.
 */
export function codexLoginConfig(answer: unknown, login: AgentsLogin, session: Env, trust: CodexProjectTrust): CodexLogin {
  const parse = <Schema extends z.ZodType>(schema: Schema, value: unknown): z.infer<Schema> => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw agentsLoginRefusal(login.login, `this Codex did not return its settings as expected, so Squawk cannot check ${POLICY}. Update Codex`);
    return parsed.data;
  };
  const found = parse(answerSchema, answer).layers.reverse()
    .map(({ name, config, disabledReason }) => ({ name, policy: config[POLICY], applies: applies(disabledReason, trust) }))
    .filter(layer => layer.policy && layer.applies);
  const configOf = (layers: typeof found) => configFor(login, session, layers.map(({ name, policy }) =>
    ({ policy: parse(policySchema, policy), managed: name.type.startsWith('legacyManaged'), file: name.file })));
  const known = found.filter(layer => layer.applies === true);
  const result = configOf(known);
  if (known.length === found.length) return result;
  const other = attempt(() => configOf(found));
  if (!isDeepStrictEqual(other?.config, result.config)) {
    throw agentsLoginRefusal(login.login, `Codex has not decided if it trusts this project, and the ${POLICY} of the project can change the login. Set trust_level for this project in the Codex config.toml, then start the task again`);
  }
  return { ...result, removes: name => result.removes(name) && other!.removes(name) };
}

/** A refusal is a difference too. */
function attempt(config: () => CodexLogin): CodexLogin | undefined {
  try { return config(); } catch { return undefined; }
}

function configFor(login: AgentsLogin, session: Env, layers: readonly Layer[]): CodexLogin {
  const before = merge(layers);
  refuseUncheckedRoute(login, session, before.set);
  const wanted = required(login, session, before.set);
  const { field, patterns } = before.include;
  const names = Object.keys(wanted);
  const policy: Policy = {
    set: wanted,
    // A list removes every other name, so without one there is nothing to add to.
    ...(patterns.length === 0 ? {} : field === 'filters'
      // Codex refuses two names here that differ only in case.
      ? { filters: Object.fromEntries(names.map(name => [name.toLowerCase(), 'include' as const])) }
      : { include_only: [...patterns, ...names] }),
  };
  // Only a managed file is above the thread config.
  const after = merge([...layers.filter(layer => !layer.managed), { policy, managed: false }, ...layers.filter(layer => layer.managed)]);
  refuseOverridden(login, wanted, after);
  return {
    config: Object.fromEntries(Object.entries(policy).map(([key, value]) => [`${POLICY}.${key}`, value])),
    ...applyPolicy(after, session),
  };
}

/** Asks the app-server of the session, because managed settings can be remote. */
export async function readCodexLoginConfig(rpc: CodexAppServerRpc, cwd: string, login: AgentsLogin, session: Env, trust: CodexProjectTrust): Promise<CodexLogin> {
  const unread = `Codex did not return its settings, so Squawk cannot check ${POLICY}`;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(agentsLoginRefusal(login.login, `${unread}. It gave no answer in ${READ_TIMEOUT_MS / 1000} seconds. Start the task again`)), READ_TIMEOUT_MS);
  });
  let answer: unknown;
  try { answer = await Promise.race([rpc.request('config/read', { cwd, includeLayers: true }), late]); }
  catch (error) {
    if (!(error instanceof CodexRpcResponseError)) throw error;
    // The error of Codex can quote the settings, so it stays out of the text.
    const unknown = /unknown variant|method not found/i.test(error.message);
    throw agentsLoginRefusal(login.login, `${unread}. ${unknown ? 'This Codex cannot return them: update Codex' : 'Run codex in the project and correct the error in its settings'}`);
  } finally { clearTimeout(timer); }
  return codexLoginConfig(answer, login, session, trust);
}
