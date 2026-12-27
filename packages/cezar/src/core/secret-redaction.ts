/**
 * Best-effort transcript credential redaction by known environment values and token patterns.
 * Enabled by default; HSQ_REDACT_SECRETS=0 opts out.
 */
import { productEnv } from './product-env.ts';

export const REDACTED = '[REDACTED]';

/**
 * Shared credential-name rule for environment curation and value collection for redaction.
 */
export const SECRET_NAME_RE =
  /(TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_KEY$|_KEY_|APIKEY|API_KEY|PRIVATE_KEY|ACCESS_KEY|_AUTH$|_AUTH_|SESSION|COOKIE|PASSPHRASE)/i;

/** Names matched above whose value is NOT a secret (a socket path, a pid, a
 *  desktop-session id) — collecting them would scrub ordinary paths from the
 *  transcript for no benefit. */
const SECRET_VALUE_NAME_ALLOW: ReadonlySet<string> = new Set([
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'SESSION_MANAGER',
  'SESSIONNAME',
  'XDG_SESSION_ID',
  'XDG_SESSION_TYPE',
  'XDG_SESSION_CLASS',
  'XDG_SESSION_DESKTOP',
]);

/**
 * Below this length a "secret" value is too common a word to redact safely.
 * Verified over-redaction at the old floor of 8 (#427 review): a dev box with
 * `POSTGRES_PASSWORD=postgres` turned `apt install postgresql-16` into
 * `apt install [REDACTED]ql-16` in the transcript. Real credentials (API keys,
 * PATs, AWS secrets) are 20+ chars, so 12 keeps the catch rate while putting
 * short dictionary words — the whole source of false positives — out of reach.
 * Pattern-based redaction below is unaffected: it matches token *shapes*, not
 * env values, and still catches short-but-real tokens.
 */
const MIN_SECRET_LEN = 12;

/** Squawk MCP HTTP bearer token shape (always scrubbed, even when host redaction is disabled). */
export const MCP_TOKEN_PATTERN = /hsq_mcp_[A-Za-z0-9_-]{20,}/g;

/**
 * `sk-` also ends ordinary words (`ask-`, `task-`, `disk-`), so these shapes skip a match that
 * follows a letter or digit (hearsay-tools/squawk#5426). A complete escape that ends in a letter
 * or digit (`\n`, `\u0020`, `\x3D`, `%3D`) still counts as a boundary, so a key in escaped
 * JSON or a URL is still redacted.
 */
const SK_BOUNDARY = String.raw`(?:(?<![A-Za-z0-9])|(?<=\\[bfnrtv]|\\x[0-9A-Fa-f]{2}|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2}))`;

/** Between two lines of a key: white space, or an escaped line end of JSON text. */
const KEY_LINE_END = String.raw`(?:\s|\\+[nr])`;

/** Well-known credential shapes, independent of the host env. */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub PAT / OAuth / server / user / refresh
  /ghs_[A-Za-z0-9]+_[A-Za-z0-9._~-]{20,}/g, // GitHub App installation token
  /github_pat_[A-Za-z0-9_]{20,}/g, // GitHub fine-grained PAT
  new RegExp(`${SK_BOUNDARY}sk-ant-[A-Za-z0-9-_]{20,}`, 'g'), // Anthropic
  new RegExp(`${SK_BOUNDARY}sk-[A-Za-z0-9-_]{20,}`, 'g'), // OpenAI & compatible
  /AKIA[0-9A-Z]{16}/g, // AWS access key id
  /ASIA[0-9A-Z]{16}/g, // AWS temporary access key id
  /AIza[0-9A-Za-z_-]{35}/g, // Google API key
  /ya29\.[0-9A-Za-z_-]+/g, // Google OAuth access token
  /xox[baprs]-[0-9A-Za-z-]{10,}/g, // Slack
  /glpat-[0-9A-Za-z_-]{20,}/g, // GitLab PAT
  // A PEM private key, also one that is cut. Each part of it can match in one way only, so the time stays linear.
  new RegExp(`-----BEGIN (?:[A-Z]{2,20} )?PRIVATE KEY-----(?:${KEY_LINE_END}+[A-Za-z0-9+/=]{16,})*(?:${KEY_LINE_END}+[A-Za-z0-9+/=]+)?(?:${KEY_LINE_END}*-----END [A-Z ]{0,20}PRIVATE KEY-----)?`, 'g'),
  /eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{40,}/g, // A JWT signed with RS256, as a GitHub App signs it
  MCP_TOKEN_PATTERN,
];

/** Scrub `hsq_mcp_*` bearer token shapes even when general host redaction is disabled. */
export function redactMcpTokenPattern(text: string): string {
  return text.includes('hsq_mcp_') ? text.replace(MCP_TOKEN_PATTERN, REDACTED) : text;
}

/** Matches where any TOKEN_PATTERNS entry matches. With no match, the passes change nothing. */
const ANY_TOKEN_PATTERN = new RegExp(TOKEN_PATTERNS.map((re) => `(?:${re.source})`).join('|'));

const MAX_RUNTIME_SECRETS = 128;
const runtimeSecrets = new Set<string>();
const providerRuntimeSecrets = new Set<string>();
let secretRegistryVersion = 0;

/** Register an active MCP bearer token so logs and transcripts never retain it. */
export function registerRuntimeSecret(value: string): void {
  const trimmed = value.trim();
  if (!trimmed || runtimeSecrets.has(trimmed)) return;
  if (runtimeSecrets.size >= MAX_RUNTIME_SECRETS) {
    const oldest = runtimeSecrets.values().next().value;
    if (oldest !== undefined) runtimeSecrets.delete(oldest);
  }
  runtimeSecrets.add(trimmed);
  secretRegistryVersion++;
}

/** Register a selected provider credential for transcript redaction without consuming MCP slots. */
export function registerProviderSecret(value: string): void {
  const trimmed = value.trim();
  if (trimmed.length < MIN_SECRET_LEN || providerRuntimeSecrets.has(trimmed)) return;
  if (providerRuntimeSecrets.size >= MAX_RUNTIME_SECRETS) {
    const oldest = providerRuntimeSecrets.values().next().value;
    if (oldest !== undefined) providerRuntimeSecrets.delete(oldest);
  }
  providerRuntimeSecrets.add(trimmed);
  secretRegistryVersion++;
}

/** Clear runtime-registered secrets (test helper). */
export function clearRuntimeSecrets(): void {
  runtimeSecrets.clear();
  providerRuntimeSecrets.clear();
  secretRegistryVersion++;
}

/** Changes whenever a runtime redaction value is added or evicted. */
export function secretRegistryRevision(): number { return secretRegistryVersion; }

/** Active MCP bearer tokens (env or runtime-verified), longest first. */
export function activeMcpSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>(runtimeSecrets);
  const envToken = productEnv('MCP_TOKEN', env)?.trim();
  if (envToken) values.add(envToken);
  return [...values].sort((a, b) => b.length - a.length);
}

/** Collect the concrete secret values present in `env` (deduped, longest
 *  first so a value that contains another is replaced whole). */
export function collectSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  const values = new Set<string>();
  const envMcpToken = productEnv('MCP_TOKEN', env)?.trim();
  if (envMcpToken) values.add(envMcpToken);
  for (const value of runtimeSecrets) values.add(value);
  for (const value of providerRuntimeSecrets) values.add(value);
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < MIN_SECRET_LEN) continue;
    if (SECRET_VALUE_NAME_ALLOW.has(name.toUpperCase())) continue;
    if (SECRET_NAME_RE.test(name)) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Replace every known secret value / token shape in `text` with `[REDACTED]`. */
export function redactSecrets(text: string, secretValues: readonly string[]): string {
  let out = text;
  for (const value of secretValues) {
    if (!out.includes(value)) continue;
    out = out.split(value).join(REDACTED);
  }
  if (!ANY_TOKEN_PATTERN.test(out)) return out;
  for (const re of TOKEN_PATTERNS) {
    out = out.replace(re, REDACTED);
  }
  return out;
}

/**
 * Deep-copy `value`, redacting every string leaf. Structure/keys are
 * preserved; only string values (and string keys are left untouched — keys are
 * event field names, never secrets) are scrubbed.
 */
export function redactDeep<T>(value: T, secretValues: readonly string[]): T {
  return redactDeepWith(value, (text) => redactSecrets(text, secretValues));
}

/** `redactDeep` with the string-leaf scrub given by the caller, so several scrubs share one copy. */
export function redactDeepWith<T>(value: T, redactString: (text: string) => string): T {
  if (typeof value === 'string') {
    return redactString(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactDeepWith(v, redactString)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeepWith(v, redactString);
    }
    return out as T;
  }
  return value;
}
