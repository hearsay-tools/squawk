/**
 * Curated child environments: base toolchain variables, selected-backend variables and trusted
 * per-run overrides. HSQ_ENV_PASSTHROUGH and HSQ_AGENT_ENV_FULL are host-controlled escape
 * hatches.
 */

import { productEnv } from './product-env.ts';
import { registerProviderSecret, SECRET_NAME_RE } from './secret-redaction.ts';
import { runnerDefinition, resolveRunnerId } from './runner-registry.ts';
import { discoverProviderKeyNames } from './provider-key-names.ts';

/**
 * Env var names are matched case-INSENSITIVELY (#427 review). Windows spells
 * the essentials `Path`, `SystemRoot`, `ComSpec`, `windir` — an exact-case
 * `Set.has('PATH')` matched none of them, so every child env on win32 came out
 * with no PATH and the backend binary could not even be resolved. The child env
 * still carries each var under the parent's ORIGINAL spelling: Windows tooling
 * expects `Path`, and normalizing the key would break it just as badly.
 */
function upperSet(names: readonly string[]): ReadonlySet<string> {
  return new Set(names.map((n) => n.toUpperCase()));
}

/** Exact var names always forwarded — non-secret, needed by shells/tools. */
const BASE_ALLOW_NAMES: ReadonlySet<string> = upperSet([
  // Core shell / process identity
  'PATH',
  'HOME',
  'SHELL',
  'USER',
  'LOGNAME',
  'LNAME',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'HOSTNAME',
  'HOST',
  'HOSTTYPE',
  'MACHTYPE',
  'OSTYPE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TZ',
  // Locale
  'LANG',
  'LANGUAGE',
  // Terminal / display
  'TERM',
  'TERMINFO',
  'COLORTERM',
  'COLUMNS',
  'LINES',
  'CLICOLOR',
  'FORCE_COLOR',
  'NO_COLOR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  // ssh agent socket/pid — a path + pid, not a credential (git over ssh)
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  // Editors / pagers
  'EDITOR',
  'VISUAL',
  'PAGER',
  'LESS',
  'MANPATH',
  'INFOPATH',
  // Git plumbing that is not a secret
  'GIT_PAGER',
  'GIT_EDITOR',
  'GIT_TERMINAL_PROMPT',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
  // User-selected certificate authorities for TLS-intercepting proxies.
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  // Proxies (matching is case-insensitive, so `http_proxy` is covered too)
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'FTP_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  // Windows equivalents of the above. Without these `nodeSpawn('claude', …)`
  // cannot resolve or launch the binary at all on win32 — the platform is
  // supported (open-in-terminal.ts, open-in-app.ts, process-usage.ts) and
  // package.json carries no `os` restriction. `HOME` is normally unset there;
  // `USERPROFILE` is its counterpart.
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'PSMODULEPATH',
  'USERNAME',
  'USERDOMAIN',
  'COMPUTERNAME',
  'LOGONSERVER',
  'SESSIONNAME',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
]);

/** Safe prefix families — dev toolchains that agents drive (node, python,
 *  rust, go, java, …). A name here still drops if it matches a secret
 *  pattern (e.g. `NODE_AUTH_TOKEN`, `CARGO_REGISTRY_TOKEN`). */
const BASE_ALLOW_PREFIXES: readonly string[] = [
  'LC_',
  'XDG_',
  'LESS_',
  // Node / JS
  'NODE_',
  'NPM_CONFIG_',
  'NVM_',
  'PNPM_',
  'YARN_',
  'BUN_',
  'DENO_',
  'VOLTA_',
  'FNM_',
  'COREPACK_',
  // Python
  'PYENV',
  'PYTHON',
  'PIP_',
  'PIPENV_',
  'POETRY_',
  'VIRTUAL_ENV',
  'CONDA_',
  'UV_',
  // Ruby
  'RBENV',
  'RUBY',
  'GEM_',
  'BUNDLE_',
  // Rust
  'RUSTUP_',
  'CARGO_',
  'RUST_',
  // Go
  'GOPATH',
  'GOROOT',
  'GOBIN',
  'GOCACHE',
  'GOMODCACHE',
  'GOFLAGS',
  'GOPROXY',
  'GOPRIVATE',
  'GOTOOLCHAIN',
  'GOOS',
  'GOARCH',
  'GOENV',
  'GOWORK',
  'GO111MODULE',
  // JVM / Android / Kotlin
  'JAVA',
  'JDK_',
  'MAVEN_',
  'GRADLE_',
  'KOTLIN_',
  'ANDROID_',
  'SDKMAN_',
  // .NET / other
  'DOTNET_',
  'NUGET_',
  'SWIFT',
  'XCODE',
  'HOMEBREW_',
  'ASDF_',
  'MISE_',
  'COMPOSER_',
];

/** The provider credentials a backend that selects models as `provider/model` may need — it can
 *  be pointed at any of them, so none can be pruned without breaking a legitimate model id.
 *  Read by the `env` data of the OpenCode, pi and OMP definitions (`runners/<id>/env.ts`). */
export const MULTI_PROVIDER_PREFIXES: readonly string[] = [
  'OPENAI_',
  'ANTHROPIC_',
  'AZURE_OPENAI_',
  'OPENROUTER_',
  'GROQ_',
  'MISTRAL_',
  'GEMINI_',
  'GOOGLE_GENERATIVE_AI_',
  'DEEPSEEK_',
  'XAI_',
  'PERPLEXITY_',
  'TOGETHER_',
  'FIREWORKS_',
];

/** `gh` handoff (draft PRs) works in every backend — the one credential the
 *  project deliberately keeps in the environment: no secret goes into a state
 *  file, so GITHUB_TOKEN stays in env, never on disk. */
const GH_ALLOW_NAMES: ReadonlySet<string> = upperSet([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GH_HOST',
  'GH_ENTERPRISE_TOKEN',
  'GH_CONFIG_DIR',
]);

/**
 * Claude Code can be pointed at Bedrock or Vertex instead of the Anthropic API
 * by `CLAUDE_CODE_USE_BEDROCK=1` / `CLAUDE_CODE_USE_VERTEX=1`. Those toggles
 * ride in on the `CLAUDE_` prefix — but the cloud credentials they switch the
 * SDK over to did not, so hardening the env forwarded the *instruction* to use
 * Bedrock while dropping the *means*, turning a working setup into a hard auth
 * failure with no hint (#427 review). Each toggle therefore unlocks exactly the
 * credentials its own path needs, and only while it is on: with no toggle set
 * (the default, direct-API posture) `AWS_*` / `GOOGLE_*` stay dropped, which is
 * the least-privilege behavior #427 asked for in the first place.
 */
const BEDROCK_TOGGLE = 'CLAUDE_CODE_USE_BEDROCK';
const VERTEX_TOGGLE = 'CLAUDE_CODE_USE_VERTEX';
/** The whole `AWS_` family: the SDK's credential chain reads far more than the
 *  static keys (SSO/profile/container/web-identity all have their own vars). */
const BEDROCK_ALLOW_PREFIXES: readonly string[] = ['AWS_'];
const VERTEX_ALLOW_NAMES: ReadonlySet<string> = upperSet([
  'GOOGLE_APPLICATION_CREDENTIALS',
  'CLOUD_ML_REGION',
  // ANTHROPIC_VERTEX_PROJECT_ID already rides in on the `ANTHROPIC_` prefix.
]);
const VERTEX_ALLOW_PREFIXES: readonly string[] = ['GOOGLE_CLOUD_'];

export function looksSecret(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

/** Prefixes are authored uppercase; `name` must already be normalized. */
function matchesPrefix(name: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => name.startsWith(p));
}

/** Case-insensitive read of `source` — a win32 fixture may spell it `Path`. */
function readVar(source: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = source[name];
  if (direct !== undefined) return direct;
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(source)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

/** An opt-in toggle is on unless it is absent/empty/`0`/`false`. */
function isTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false';
}

const TRUSTED_ACCOUNT_ENV = Symbol('trusted-account-env');
const TRUSTED_ACCOUNT_HOMES = new WeakMap<object, { backend: string; accountHome: string }>();

/** Bind a final launch environment to the account selected by the controller. The enumerable symbol
 * survives adapter-local object spreads, while `Object.keys` and child process envs never expose it. */
export function registerTrustedAccountEnv(env: Record<string, string>, backend: string, accountHome: string | undefined): void {
  if (!accountHome) return;
  const binding = { backend: resolveRunnerId(backend), accountHome };
  TRUSTED_ACCOUNT_HOMES.set(env, binding);
  Object.defineProperty(env, TRUSTED_ACCOUNT_ENV, { value: binding, enumerable: true, configurable: true });
}

export interface BuildChildEnvOptions {
  backend: string;
  /** Per-run env (HSQ_TASK_DIR etc.) — always applied, wins over host. */
  extraEnv?: Record<string, string> | undefined;
  /** Source env; defaults to `process.env`. */
  source?: NodeJS.ProcessEnv;
}

/** Home locators belong to the cockpit, never to a child process. */
export const HOME_LOCATING_ENV: readonly string[] = ['HSQ_HOME'];

/** The `extraEnv` key that removes `name` from the child. An overlay can set a variable but not
 *  remove one, and an empty `GIT_AUTHOR_NAME` makes `git commit` fail. */
export function unsetEnvKey(name: string): string { return `-${name}`; }

function withoutUnset(env: NodeJS.ProcessEnv, extra: Record<string, string>): NodeJS.ProcessEnv {
  const removed = upperSet(Object.keys(extra).filter(key => key.startsWith('-')).flatMap(key => [key, key.slice(1)]));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !removed.has(name.toUpperCase())));
}

/** Preserve every other name, including host command credentials and escape hatches. */
export function withoutHomeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^CEZ_/i.test(name) && !HOME_LOCATING_ENV.includes(name.toUpperCase())));
}

/**
 * Build the curated child environment for a spawned backend. `extraEnv`
 * (the runner's `spec.env`) is applied last so per-run vars always win.
 */
export function buildChildEnv(opts: BuildChildEnvOptions): NodeJS.ProcessEnv {
  // A legacy id (`claude-cli`) and an unknown value resolve to the default runner, as the
  // `BACKEND_ALLOW_PREFIXES[backend] ?? BACKEND_ALLOW_PREFIXES.claude` lookup did.
  const backend = resolveRunnerId(opts.backend);
  const providerNames = selectedProviderNames(backend, opts.extraEnv ?? {});
  const env = curateEnv(opts.source ?? process.env, opts.extraEnv ?? {}, {
    backendPrefixes: runnerDefinition(backend).env.allowPrefixes,
    providerNames,
    gh: true,
    secretProduct: true,
  });
  // Register only final values, including overrides and full inheritance, never removed entries.
  if (providerNames.length) {
    for (const [name, value] of Object.entries(env)) {
      if (value && providerNameMatches(name, providerNames)) registerProviderSecret(value);
    }
  }
  return env;
}

function selectedProviderNames(backend: string, extra: Record<string, string>): readonly string[] {
  const binding = TRUSTED_ACCOUNT_HOMES.get(extra) ?? (extra as Record<PropertyKey, unknown>)[TRUSTED_ACCOUNT_ENV] as { backend: string; accountHome: string } | undefined;
  if (!binding || binding.backend !== resolveRunnerId(backend)) return [];
  return [...new Set(discoverProviderKeyNames(backend, binding.accountHome))];
}

function providerNameMatches(name: string, discovered: readonly string[]): boolean {
  return discovered.some(candidate => process.platform === 'win32'
    ? candidate.toUpperCase() === name.toUpperCase()
    : candidate === name);
}

/**
 * The curated env for a host command no backend runs: a dev server the owner approved in the
 * live preview (#781). It is `buildChildEnv` with no backend: the base allowlist, the non-secret `HSQ_*`,
 * `HSQ_ENV_PASSTHROUGH` and the `HSQ_AGENT_ENV_FULL` escape hatch, but no backend auth, no Bedrock
 * or Vertex credentials and no `gh` token. The command is model-written (`npm run dev` runs
 * whatever the agent put in package.json) and runs outside any backend sandbox.
 */
export function buildCommandEnv(opts: { extraEnv?: Record<string, string>; source?: NodeJS.ProcessEnv } = {}): NodeJS.ProcessEnv {
  return curateEnv(opts.source ?? process.env, opts.extraEnv ?? {}, { backendPrefixes: [], gh: false, secretProduct: false });
}

function curateEnv(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string>,
  grants: { backendPrefixes: readonly string[]; providerNames?: readonly string[]; gh: boolean; /** Secret-shaped `HSQ_*` names ride along too (backends); a model-written host command gets only the plain ones. */ secretProduct: boolean },
): NodeJS.ProcessEnv {

  // Names `extra` is about to define, normalized. The host copy of a var the
  // per-run env overrides must be DROPPED, not merely shadowed: env names are
  // matched case-insensitively here (and by Windows itself), so a host `Temp`
  // and a per-run `TEMP` are the same variable spelled two ways — leaving both
  // in the child env hands the backend the host value under one of them. That
  // is exactly the temp-directory bug #785 fixes, so the override has to be
  // total. `extra` is Squawk's own, never a host secret, and always wins.
  const overridden = upperSet([
    ...Object.keys(extra),
    ...HOME_LOCATING_ENV,
    // Session authority may only come from controller-generated spec.env, never
    // inherited from a parent agent — even through passthrough or full-env mode.
    'HSQ_TOOL_TOKEN',
    'HSQ_TOOL_SOCKET',
    'HSQ_TOOL_CLIENT',
    'HSQ_DELEGATION_TOKEN',
    'HSQ_DELEGATION_URL',
    // hearsay-tools/squawk#4402: operator MCP HTTP bearer token belongs only to the cockpit process.
    'HSQ_MCP_TOKEN',
    // The cockpit address (#774) names THIS run's cockpit and project. A nested headless
    // `cez run` sets none, and must not inherit its parent's: that would let it change
    // automations in a project it does not belong to.
    'HSQ_COCKPIT_URL',
    'HSQ_PROJECT_ID',
    // hearsay-tools/cezarion#784: the address of THIS session's preview browser. An inherited one
    // would point a nested agent at its parent's browser.
    'HSQ_PREVIEW_CDP_URL',
    // One task's notes folder. A launch that could not create its own must not get its parent's.
    'HSQ_TASK_DIR',
    // Only a session with an Agents login of its own has this one.
    'HSQ_AGENTS_LOGIN',
  ]);

  // Escape hatch: restore legacy full-inheritance (opt-in, off by default).
  // Parsed with the same `isTruthy` the Bedrock/Vertex toggles use (#456
  // review) — an exact `=== '1'` made `HSQ_AGENT_ENV_FULL=true` silently do
  // nothing, which is a confusing way to fail open-vs-closed.
  if (isTruthy(productEnv('AGENT_ENV_FULL', source, true))) {
    const full: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(source)) {
      if (!overridden.has(name.toUpperCase())) full[name] = value;
    }
    return withoutUnset(withoutHomeEnv({ ...full, ...extra }), extra);
  }

  const { backendPrefixes } = grants;
  const passthrough = upperSet(
    (productEnv('ENV_PASSTHROUGH', source, true) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

  // Cloud auth is unlocked only by the toggle that needs it, and only for a
  // backend that is actually given the toggle (`CLAUDE_` prefix) to read.
  const claudeCloud = backendPrefixes.includes('CLAUDE_');
  const cloudPrefixes: string[] = [];
  const cloudNames = new Set<string>();
  if (claudeCloud && isTruthy(readVar(source, BEDROCK_TOGGLE))) {
    cloudPrefixes.push(...BEDROCK_ALLOW_PREFIXES);
  }
  if (claudeCloud && isTruthy(readVar(source, VERTEX_TOGGLE))) {
    cloudPrefixes.push(...VERTEX_ALLOW_PREFIXES);
    for (const n of VERTEX_ALLOW_NAMES) cloudNames.add(n);
  }

  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (overridden.has(name.toUpperCase())) continue; // the per-run value replaces it, whatever the spelling
    if (allow(name)) out[name] = value;
  }
  // Per-run env last — it is Squawk's own, never a host secret, and must win.
  for (const [name, value] of Object.entries(extra)) {
    out[name] = value;
  }
  return withoutUnset(withoutHomeEnv(out), extra);

  /** `name` is matched normalized; the caller keeps the original spelling. */
  function allow(name: string): boolean {
    const key = name.toUpperCase();
    // Squawk's own namespace (HSQ_DRY_RUN plumbing, mock hooks, run wiring).
    // A secret-shaped one reaches a host command only through passthrough.
    if (key.startsWith('HSQ_') && (grants.secretProduct || !looksSecret(key))) return true;
    // Backend auth + gh handoff + the cloud creds an active Bedrock/Vertex
    // toggle needs: forwarded even though they are secrets — the backend cannot
    // authenticate without them. They are still redacted before anything
    // reaches the on-disk NDJSON (see secret-redaction.ts).
    if (grants.gh && GH_ALLOW_NAMES.has(key)) return true;
    if (matchesPrefix(key, backendPrefixes)) return true;
    if (grants.providerNames && providerNameMatches(name, grants.providerNames)) return true;
    if (cloudNames.has(key) || matchesPrefix(key, cloudPrefixes)) return true;
    // Explicit opt-in passthrough.
    if (passthrough.has(key)) return true;
    // Base allowlist — exact names always, prefix families only when the name
    // is not itself credential-shaped (`NODE_AUTH_TOKEN` never rides in on
    // `NODE_`, in either spelling — looksSecret sees the normalized name).
    if (BASE_ALLOW_NAMES.has(key)) return true;
    if (matchesPrefix(key, BASE_ALLOW_PREFIXES) && !looksSecret(key)) return true;
    return false;
  }
}
