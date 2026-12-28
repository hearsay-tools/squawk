// Removes account data and host paths from recorded ACP frames (hearsay-tools/squawk#5969).
// It works without reading the credentials file: known values are replaced, account keys are
// blanked, and any other long opaque string becomes a stable placeholder.

const ACCOUNT_KEY = /^(?:e-?mail|user_?(?:id|name)?|org(?:anization)?_?(?:id|name|slug)?|team_?(?:id|name)?|account_?(?:id|name)?|customer_?id|installation_?id|(?:access_?|refresh_?|session_?|auth_?)?token|api_?key|secret|credentials?|authorization|requesterEmail|hostname)$/i;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
const SAFE_EMAIL = /@(?:example\.(?:invalid|com|org)|users\.noreply\.github\.com)$/;
const ACCOUNT_ID = /\b(?:devin-team\$)?(?:org|user|account|acct|team|ent|enterprise|cus)[-_](?=[A-Za-z0-9-]*\d)[A-Za-z0-9-]{8,}/g;
const KEY_PREFIX = /\b(?:sk|cog|apk|ghp|gho|ghs|devin-session-token)[-_$][\w.$-]{12,}/g;
const OPAQUE = /[A-Za-z0-9_+=-]{40,}(?:\.[A-Za-z0-9_+=-]{10,})*/g;
// Extension notifications may carry account status, so only these strings survive in them.
const EXTENSION_KEYS = new Set(['sessionId', 'agentId', 'parentAgentId', 'toolCallId', 'sessionUpdate', 'status', 'kind', 'type', 'cause']);
export const REDACTED = '<redacted>';

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `paths` maps a real directory to its replacement. `values` are account values to hide.
 * `text` scrubs one string and `frame` one JSON-RPC frame. `leaks` names what a finished text still holds.
 */
export function createScrubber({ paths, values = [] }) {
  const ordered = Object.entries(paths).filter(([from, to]) => from.length > 1 && from !== to).sort((a, b) => b[0].length - a[0].length);
  const hidden = [...new Set(values.filter(value => value.length >= 3))].sort((a, b) => b.length - a.length);
  const opaque = new Map();
  const placeholder = match => {
    const token = /\d/.test(match) && /[a-z]/.test(match) && /[A-Z]/.test(match);
    if (!token && !/^[0-9a-f]+$/.test(match)) return match; // a model id or a slug
    if (!opaque.has(match)) opaque.set(match, `<opaque-${opaque.size + 1}>`);
    return opaque.get(match);
  };

  const truncated = [...ordered]
    .reverse()
    .filter(([from]) => from.length >= 12)
    .map(([from, to]) => ({ from, to, min: Math.min(12, from.length) }));

  const text = input => {
    let out = input;
    for (const [from, to] of ordered) out = out.replaceAll(from, to);
    for (const { from, to, min } of truncated) {
      out = out.replace(/\/[^\s"'`…]+(?:…|\.\.\.)/g, match => {
        const ellipsis = match.endsWith('…') ? '…' : '...';
        const stem = match.slice(0, -ellipsis.length);
        return stem.length >= min && from.startsWith(stem) ? `${to}/${ellipsis}` : match;
      });
    }
    for (const value of hidden) out = out.replace(new RegExp(`(?<![A-Za-z0-9])${escape(value)}(?![A-Za-z0-9])`, 'gi'), REDACTED);
    return out
      .replace(EMAIL, match => SAFE_EMAIL.test(match) ? match : 'user@example.invalid')
      .replace(KEY_PREFIX, REDACTED)
      .replace(ACCOUNT_ID, REDACTED)
      .replace(OPAQUE, placeholder);
  };

  const walk = (value, key, strict) => {
    if (typeof value === 'string') return ACCOUNT_KEY.test(key) || (strict && !EXTENSION_KEYS.has(key)) ? REDACTED : text(value);
    if (Array.isArray(value)) return value.map(item => walk(item, key, strict));
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [text(name), walk(item, name, strict)]));
  };

  const frame = input => {
    const strict = typeof input.method === 'string' && input.method.startsWith('_');
    const { jsonrpc, method, ...rest } = input;
    return { ...(jsonrpc && { jsonrpc }), ...(method && { method }), ...walk(rest, '', strict) };
  };

  const chunkOf = row => {
    const update = row?.frame?.method === 'session/update' ? row.frame.params?.update : undefined;
    if ((update?.sessionUpdate === 'agent_message_chunk' || update?.sessionUpdate === 'agent_thought_chunk') && typeof update.content?.text === 'string') return update;
    return undefined;
  };

  const rows = inputRows => {
    const out = inputRows.map(row => row?.frame ? { ...row, frame: frame(row.frame) } : frame(row));
    for (let i = 0; i < out.length; ) {
      const first = chunkOf(out[i]);
      if (!first) { i++; continue; }
      const kind = first.sessionUpdate;
      let j = i + 1;
      while (j < out.length && chunkOf(out[j])?.sessionUpdate === kind) j++;
      if (j - i > 1) {
        const joined = out.slice(i, j).map(row => chunkOf(row).content.text).join('');
        const cleaned = text(joined);
        if (cleaned !== joined) {
          chunkOf(out[i]).content.text = cleaned;
          for (let k = i + 1; k < j; k++) chunkOf(out[k]).content.text = '';
        }
      }
      i = j;
    }
    return out;
  };

  const leaks = output => [...new Set([
    ...ordered.filter(([from]) => output.includes(from)).map(() => 'a host path'),
    ...hidden.filter(value => new RegExp(`(?<![A-Za-z0-9])${escape(value)}(?![A-Za-z0-9])`, 'i').test(output)).map(() => 'an account value'),
    ...(output.match(EMAIL) ?? []).filter(match => !SAFE_EMAIL.test(match)).map(() => 'an email address'),
    ...(output.match(KEY_PREFIX) ?? []).map(() => 'an API key'),
    ...(output.match(ACCOUNT_ID) ?? []).map(() => 'an account id'),
  ])];

  return { text, frame, rows, leaks };
}

const streamMetaKey = meta => {
  if (!meta || typeof meta !== 'object') return '';
  const { ['cognition.ai/timestamp']: _, ...rest } = meta;
  return JSON.stringify(rest);
};

const streamChunkKey = row => {
  if (!row || row.from !== 'agent') return null;
  const frame = row.frame;
  if (!frame || frame.method !== 'session/update') return null;
  const params = frame.params || {};
  const update = params.update;
  if (!update || (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_thought_chunk')) return null;
  const content = update.content;
  if (!content || content.type !== 'text' || typeof content.text !== 'string') return null;
  return JSON.stringify([params.sessionId, update.sessionUpdate, streamMetaKey(params._meta), streamMetaKey(update._meta)]);
};

/** Merges adjacent agent text chunks that share session, update kind, and non-timestamp metadata. */
export function compactStreamChunks(inputRows) {
  const out = [];
  let prevKey = null;
  for (const row of inputRows) {
    const key = streamChunkKey(row);
    if (key && key === prevKey) {
      out.at(-1).frame.params.update.content.text += row.frame.params.update.content.text;
    } else {
      out.push(structuredClone(row));
      prevKey = key;
    }
  }
  return out;
}

/** The account values that `devin auth status` prints. The caller hides them and never prints them. */
export function accountValues(statusText) {
  return [...new Set(statusText.split('\n')
    .map(line => /^\s*(?<label>[^:]{2,40}):\s*(?<value>.+?)\s*$/.exec(line)?.groups)
    .filter(row => row && /user|name|mail|org|team|account|\bid\b/i.test(row.label) && !/path|file|membership|status|tier|plan|setting/i.test(row.label))
    .flatMap(({ label, value }) => [
      value,
      ...value.split(/\s+[(<]|[)>]/),
      ...(/\bname\b/i.test(label) ? value.split(/\s+/) : []),
    ])
    .map(value => value.trim())
    .filter(value => value.length >= 3))];
}
