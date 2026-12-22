// Native delivery controls belong to the mock, not to source-rewriting test helpers.
// Only configured mocks import this module, so an unconfigured mock keeps its exact
// event-loop order. The control changes timing only: what a turn says still follows
// its input, and each mock writes its own native rejection and acknowledgement.
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

const ENV = 'HSQ_MOCK_DELIVERY_CONTROL';
const KINDS = ['reject', 'hold-ack', 'hold-steer-ack', 'hold-response'];
/** What a probe frame carries: digits, so a wire whose only passive frame is a usage report fits it. */
export const DELIVERY_PROBE = '987654321';

function validate(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('expected a control object');
  const keys = config.kind === 'reject' ? ['kind', 'match', 'persistent'] : ['kind', 'match', 'probe'];
  if (KINDS.includes(config.kind) && typeof config.match === 'string' && config.match.trim()
    && ['persistent', 'probe'].every(key => config[key] === undefined || typeof config[key] === 'boolean')
    && Object.keys(config).every(key => keys.includes(key))) return config;
  throw new Error('expected reject (optionally persistent), or hold-ack, hold-steer-ack or hold-response (optionally with a probe), with a nonempty match');
}

/** Fixture setup and handles use the same marker paths as the mock reader. The
 * fixture owns cleanup; none of this state depends on a native subprocess cwd. */
export function createDeliveryControl(root, options) {
  const path = join(resolve(root), 'native-delivery-control.json');
  writeFileSync(path, JSON.stringify(validate(options)));
  return {
    path,
    held: () => existsSync(`${path}.held`),
    release: () => writeFileSync(`${path}.released`, ''),
    lift: () => writeFileSync(`${path}.lifted`, ''),
  };
}

/** Read once at mock startup. A configured but broken fixture must never fall
 * through to an ordinary native turn. Absence is handled by each mock before
 * importing, so its ordinary scheduling stays unchanged. */
export function readDeliveryControl(supportedKinds) {
  const path = process.env.HSQ_MOCK_DELIVERY_CONTROL;
  let config;
  try {
    if (!path || !isAbsolute(path)) throw new Error('expected an absolute control path');
    config = validate(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    throw new Error(`${ENV}: ${error.message}`, { cause: error });
  }
  // The variable reaches every mock a fixture starts, so a mixed-runner fixture (a Claude
  // worker under an OMP parent) sees a kind its own wire cannot carry. Such a mock runs
  // unconfigured until an input matches; then it fails closed before it answers.
  const supported = supportedKinds.includes(config.kind);
  const matches = (kind, text) => {
    if (typeof text !== 'string' || !text.includes(config.match)) return false;
    if (!supported) {
      process.stderr.write(`${ENV}: this native mock does not support ${config.kind}\n`);
      process.exit(1);
    }
    return config.kind === kind;
  };
  const released = () => existsSync(`${path}.released`);
  let probeDue = false;
  const hold = () => { probeDue = config.probe === true; writeFileSync(`${path}.held`, ''); };
  const holdAck = (kind, text, send) => {
    if (!matches(kind, text) || released()) { send(); return; }
    hold();
    const timer = setInterval(() => { if (released()) { clearInterval(timer); send(); } }, 5);
  };
  return {
    kind: config.kind,
    rejects(text) {
      if (!matches('reject', text) || existsSync(`${path}.lifted`)) return false;
      if (config.persistent) return true;
      // More than one matching input can arrive in a fixture. Exactly one claims
      // the rejection, including when the inputs reach different subprocesses.
      try { closeSync(openSync(`${path}.rejected`, 'wx')); }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
      return true;
    },
    ack: (text, send) => holdAck('hold-ack', text, send),
    steerAck: (text, send) => holdAck('hold-steer-ack', text, send),
    holdResponse(text) {
      if (!matches('hold-response', text) || released()) return undefined;
      hold();
      return (async () => { while (!released()) await new Promise(resolve => setTimeout(resolve, 5)); })();
    },
    probe(send) {
      if (!probeDue) return;
      probeDue = false;
      // Behind every frame the current event-loop turn still writes: one a broken hold lets out.
      setImmediate(() => send(DELIVERY_PROBE));
    },
  };
}
