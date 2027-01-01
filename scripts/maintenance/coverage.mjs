import { compare, name, parseSource, resolveAlias } from './source.mjs';

// Translate the D0 case tables, not the list of gaps. A new, removed or renamed row
// needs a reviewed mapping. The matrix covers activation; the additional rows cover
// transitions and negative outcomes which cannot be expressed as a happy-path cell.
const tables = {
  'Authority and failure': {
    'Direct cockpit': 'direct-grant',
    'New remote action: main and target admin': 'both-grants',
    'Main only': 'main-only', 'Target only': 'target-only', Neither: 'neither',
    'Reconnect, changed entry, listener, grant, release or owner': 'stale-review',
    'Duplicate request ID': 'duplicate', 'Lost reply, timeout or closed tab': 'lost-reply',
    Busy: 'busy', 'Unknown work or lost proof': 'unknown',
  },
  'Lock and ownership cases': {
    'Inspect or confirm': 'inspect', 'Direct restart or service switch, including CLI': 'direct-lock',
    'Managed restart': 'managed-lock', 'Package mutation, cockpit or CLI': 'package-lock',
    Pause: 'pause', Remove: 'forget', 'Admission closed': 'queue',
  },
  'Process exits': {
    'Normal stop or Ctrl-C': 'ctrl-c', 'SIGINT before launch': 'interrupt-before',
    'SIGKILL before launch': 'kill-before', 'SIGINT after launch': 'interrupt-after',
    'SIGKILL after launch': 'kill-after', 'Service launcher dies': 'service-exit',
    'Deleted, forged, unreadable or reused stop handle': 'invalid-handle',
  },
  'Crash consistency': {
    Request: 'stage', Prepare: 'promote', 'Close admission': 'close', Stop: 'stop',
    Switch: 'switch', Trial: 'trial', Release: 'drain', 'Roll back': 'rollback',
    'Recovery interrupted again': 'interrupted-twice',
  },
};

// Evidence table and Channels and version mismatch: obligations outside the case tables.
const exits = [
  'hosts-ui', 'launch-capabilities', 'stable-default', 'dev-missing', 'dev-invalid', 'dev-zero', 'dev-one', 'pins', 'offline',
  'admission-races', 'direct-activation', 'package-results', 'managed-activation', 'port-reuse',
  'linux-service', 'macos-service', 'windows-service', 'migration',
  'signed-channels', 'pr-snapshot', 'moved-tag', 'bad-signature', 'full-disk', 'old-node', 'plugin-incompatible',
  'previous-home', 'failed-trial', 'rollback-refused', 'recovery', 'flag-removal', 'dev-locked', 'follow-after-commit',
  'independent-opt-in', 'delegation', 'windows-ssh', 'mixed-peers', 'unowned-guidance',
];

// The Evidence rows give the axes. Reject an unmapped change to those rows
// rather than silently dropping a platform or inheriting a new allowance.
function axes(spec) {
  const evidence = spec.split('## Evidence\n')[1]?.split('## Plan')[0] ?? '';
  const platforms = evidence.match(/Native (\w+) systemd, (\w+) and (\w+) logs:/);
  const matrix = evidence.match(/OS × ([\w/]+) × ([\w/]+) where applicable\. Install, update and remove a plugin, restart, change version or verify manual guidance\./);
  const channelPolicy = spec.split('### Channels and version mismatch\n')[1]?.split('## Case tables')[0] ?? '';
  const channels = channelPolicy.match(/(\w+) is the default\. Keep explicit pins\. (\w+) requires selection\.\s+Only `HSQ_ENABLE_DEV_CHANNEL=1`[^.]+unlocks (\w+)/);
  if (!platforms || !matrix || !channels) throw new Error('unmapped maintenance evidence or channels');
  const values = rows => rows.map(value => value.toLowerCase());
  return { oses: values(platforms.slice(1)), launchers: matrix[1].split('/'), accessModes: values(matrix[2].split('/')), channels: values(channels.slice(1)) };
}

export function requiredCases(text) {
  const spec = text.replaceAll('\r\n', '\n');
  const { oses, launchers, accessModes, channels } = axes(spec);
  const required = new Set(exits);
  for (const [heading, mapping] of Object.entries(tables)) {
    const section = spec.split(`### ${heading}\n`)[1]?.split('\n### ')[0];
    const rows = section?.split('\n').filter(line => line.startsWith('|')).slice(2).map(row => row.split('|')[1].trim()) ?? [];
    const errors = compare(rows, Object.keys(mapping), 'case');
    if (errors.length) throw new Error(errors.join('\n'));
    for (const row of rows) required.add(mapping[row]);
  }
  // Terminal over SSH has no delegated launcher: manual guidance, not a remote
  // restart or update. A managed process is owned through SSH, never direct/hosted.
  for (const os of oses) {
    for (const launcher of launchers) {
      for (const access of accessModes) {
        if (launcher === 'managed' && access !== 'ssh') continue;
        const actions = ['install-plugin', 'update-plugin', 'remove-plugin'];
        if (launcher !== 'terminal' || access !== 'ssh') actions.push('restart');
        actions.push(launcher === 'terminal' ? 'guidance' : 'update');
        for (const action of actions) {
          for (const channel of channels) required.add(`${os}/${launcher}/${access}/${action}/${channel}`);
        }
      }
    }
  }
  return required;
}

function testApi(api) {
  if (!api || api.typeOnly) return false;
  if (api.from === 'node:test' && api.kind === 'ImportDefaultSpecifier') return true;
  return ['node:test', 'vitest', '@playwright/test'].includes(api.from) && ['test', 'it'].includes(api.imported);
}

function runtimeSkip(source, callee) {
  let target = resolveAlias(source, callee);
  const seen = new Set();
  while (target && !seen.has(target)) {
    seen.add(target);
    const method = target.computed ? name(resolveAlias(source, target.property)) : name(target);
    if (['skip', 'todo', 'fixme'].includes(method)) return true;
    if (!['call', 'apply'].includes(method)) return false;
    target = resolveAlias(source, target.object);
  }
  return false;
}

// Credit literal, enabled registrations only, not a string, a .skip/.todo,
// an unreachable declaration or a test hidden inside a conditional suite.
function namedTest(file, title, text) {
  if (!/\.(?:test|e2e)\.[cm]?[jt]sx?$/.test(file) || typeof title !== 'string' || !title.trim()) return false;
  const source = parseSource(file, text);
  const { calls, imports } = source;
  const matching = calls.filter(({ node, parents }) => {
    const [label, body] = node.arguments;
    const api = imports.get(node.callee.name);
    if (!testApi(api) || label?.value !== title) return false;
    if (parents.length !== 2 || parents[1].type !== 'ExpressionStatement') return false;
    return ['ArrowFunctionExpression', 'FunctionExpression'].includes(body?.type) && body.body.body?.length > 0;
  });
  if (matching.length !== 1) return false;
  const callback = matching[0].node.arguments[1];
  return !calls.some(({ node, parents }) => parents.includes(callback) && runtimeSkip(source, node.callee));
}

// A single signed record, not positive lines collected across different results.
// This validates a reference for review; it cannot verify a signature or a run.
function signedRecord(id, signer, text) {
  const lines = text.trim().split(/\r?\n/);
  return typeof signer === 'string' && signer.trim() && lines.length === 4 && lines[0] === `Case: ${id}` &&
    lines[1] === 'Result: pass' && /^Log: \S+$/.test(lines[2]) && lines[3] === `Signed-off-by: ${signer}`;
}

function proofKeys(id) {
  const native = id.includes('/') || ['linux-service', 'macos-service', 'windows-service', 'migration', 'windows-ssh'].includes(id);
  return native ? [`test:${id}`, `native:${id}`] : [`test:${id}`];
}

export function coverage(required, declared, evidence, read) {
  const errors = compare(declared, required, 'case');
  if (errors.length) throw new Error(`omitted or unexpected cases: ${errors.join('\n')}`);
  const missing = new Set([...required].flatMap(proofKeys));
  const seen = new Set();
  for (const record of evidence) {
    const { id, file, test, signedBy } = record;
    const kind = test === undefined ? 'native' : 'test';
    const key = `${kind}:${id}`;
    const fields = kind === 'test' ? 'file,id,test' : 'file,id,signedBy';
    const reference = `${file}:${test ?? signedBy}`;
    if (Object.keys(record).sort().join() !== fields || seen.has(reference)) throw new Error(`invalid evidence: ${key}`);
    seen.add(reference);
    if (!missing.delete(key) || !/^[\w.-]+(?:\/[\w.-]+)+$/.test(file) || file.includes('..')) throw new Error(`invalid evidence: ${key}`);
    const text = read(file);
    const valid = kind === 'test' ? namedTest(file, test, text) : signedRecord(id, signedBy, text);
    if (!valid) throw new Error(`invalid ${key} evidence in ${file}`);
  }
  return [...missing];
}
