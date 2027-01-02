import { randomUUID } from 'node:crypto';
import type { UpdateChannel, UpdateGuidance, UpdateGuidanceRequest } from '@open-mercato/cezar-contract/update-guidance';
import { compareUpdateVersions, parseUpdateVersion } from '@open-mercato/cezar-contract/version';
import { npxCommand } from '../home/identity.ts';
import { installedChannel, resolveUpdate, type UpdateBuild } from '../update-check.ts';
import type { Installation, UpdateLaunch } from './launch.ts';

type Target = { machine: string; version: string; listener: string };
export type UpdateSource = {
  dev: boolean;
  target: () => Target;
  launch: UpdateLaunch;
  log: (notice: string) => void;
};
type Dependencies = UpdateSource & {
  access: () => string | null;
  resolve?: typeof resolveUpdate;
  clock?: () => number;
};
type Result = { state: 'held' | 'lower'; message: string } | { state: 'ready'; message: string; command: string };
type Choice = { channel: UpdateChannel; explicit: boolean };
type Review = Choice & { build: UpdateBuild; result: Result };
type Flow = {
  expires: number; access: string; target: Target; installation: Installation | null;
  reviewed?: Review;
};
const label = { stable: 'Stable', nightly: 'Nightly', dev: 'Dev' };
const lifetime = 300_000;

function describe(target: Target) {
  const { machine, version, listener } = target;
  const host = /^[\w.-]{1,255}$/.test(machine) ? machine : 'unknown machine';
  const current = version.length <= 256 && parseUpdateVersion(version) ? version : 'unknown';
  const dev = installedChannel(current) === 'dev' ? ' (Dev)' : '';
  return `This server: ${host} (${listener}). Running ${current}${dev}.`;
}

/** One formatter for the startup notice, explicit terminal reviews and Ground. */
function format(target: Target, launch: UpdateLaunch, installation: Installation | null, choice: Choice, version: string, confirmed: boolean): Result {
  const prefix = `${describe(target)} ${label[choice.channel]}: ${version}.`;
  const held = (why: string): Result => ({ state: 'held', message: `${prefix} ${why}` });
  const running = installedChannel(target.version);
  if (!running || !installation || !launch.terminal || !/^[\w.-]{1,255}$/.test(target.machine)) return held(launch.reason);
  if (installation.pin) return held(`This launch is pinned to ${installation.pin}. Keep the pin.`);
  const order = compareUpdateVersions(version, target.version);
  if (order === null || order === 0) return held('No version change applies.');
  if (order < 0 && (!choice.explicit || choice.channel === running)) return held('This build is older. Keep the running build.');
  if (order < 0 && !confirmed) return { state: 'lower', message: `${prefix} This is a downgrade. Confirm before showing the command.` };
  const warning = order < 0 ? ' You confirmed a downgrade.' : '';
  return { state: 'ready', message: `${prefix}${warning} Run manually in ${installation.cwd} with the same shell environment.`,
    command: npxCommand(version) + installation.options };
}

function notice(result: Result) {
  return result.state === 'ready' ? `${result.message}\n${result.command}` : result.message;
}

export async function announceStable(source: UpdateSource, latest: string) {
  const target = source.target();
  const installation = await source.launch.inspect(target.version);
  source.log(notice(format(target, source.launch, installation, { channel: 'stable', explicit: false }, latest, false)));
}

function selection(action: Exclude<UpdateGuidanceRequest, { action: 'inspect' }>, previous?: Review): Choice | null {
  if (action.action === 'review') return { channel: action.channel ?? 'stable', explicit: action.channel !== undefined };
  if (action.action === 'confirm' && previous?.result.state === 'lower') return previous;
  if (action.action === 'copy' && previous?.result.state === 'ready') return previous;
  return null;
}

function sameRelease(build: UpdateBuild, previous?: Review) {
  const prior = previous?.build;
  return prior && prior.version === build.version && prior.commit === build.commit && prior.integrity === build.integrity && prior.invocation === build.invocation;
}

/** Per-server, one-use continuations. Consume before the first await. Pending
 * work is bounded separately so that it cannot evict other active reviews. */
export function createUpdateReview(deps: Dependencies) {
  let pending = 0;
  const flows = new Map<string, Flow>();
  const now = deps.clock ?? (() => performance.now());
  const resolve = deps.resolve ?? resolveUpdate;
  function remember(flow: Flow) {
    const id = randomUUID();
    if (flows.size >= 128) flows.delete(flows.keys().next().value!);
    flows.set(id, flow);
    return { id, remainingMs: flow.expires - now(), dev: deps.dev };
  }
  function current(flow: Flow, signal?: AbortSignal) {
    const target = deps.target();
    return !signal?.aborted && now() < flow.expires && deps.access() === flow.access && target.version === flow.target.version
      && target.listener === flow.target.listener && target.machine === flow.target.machine;
  }
  async function inspect(signal?: AbortSignal): Promise<UpdateGuidance | null> {
    const access = deps.access();
    if (!access) return null;
    const target = { ...deps.target() };
    const expires = now() + lifetime;
    const installation = await deps.launch.inspect(target.version);
    const flow = { expires, access, target, installation };
    if (!current(flow, signal)) return null;
    return { state: 'inspected', ...remember(flow) };
  }
  async function unchanged(flow: Flow, signal?: AbortSignal) {
    const installation = await deps.launch.inspect(flow.target.version);
    return current(flow, signal) && installation?.identity === flow.installation?.identity;
  }
  async function advance(flow: Flow, request: Exclude<UpdateGuidanceRequest, { action: 'inspect' }>, signal?: AbortSignal): Promise<UpdateGuidance | null> {
    const choice = selection(request, flow.reviewed);
    if (!choice || (choice.channel === 'dev' && !deps.dev)) return null;
    if (!current(flow, signal) || !await unchanged(flow, signal)) return null;
    const build = await resolve(choice.channel);
    if (!await unchanged(flow, signal)) return null;
    if (!build) return { state: 'unavailable', message: `${describe(flow.target)} Cannot verify ${label[choice.channel]} now. Start a new review.` };
    if (request.action !== 'review' && !sameRelease(build, flow.reviewed)) return null;
    const result = format(flow.target, deps.launch, flow.installation, choice, build.version, request.action !== 'review');
    if (request.action === 'copy') {
      if (result.state !== 'ready' || flow.reviewed?.result.state !== 'ready' || result.command !== flow.reviewed.result.command) return null;
      return { state: 'copied', command: result.command };
    }
    if (choice.explicit && deps.launch.terminal && result.state !== 'lower') deps.log(notice(result));
    flow.reviewed = { ...choice, build, result };
    return { ...result, channel: choice.channel, ...remember(flow) };
  }
  return async (request: UpdateGuidanceRequest, signal?: AbortSignal): Promise<UpdateGuidance | null> => {
    for (const [id, flow] of flows) if (now() >= flow.expires) flows.delete(id);
    if (pending >= 128) return null;
    pending++;
    try {
      if (request.action === 'inspect') return await inspect(signal);
      const flow = flows.get(request.id);
      if (!flow) return null;
      flows.delete(request.id);
      return await advance(flow, request, signal);
    } catch { return null; }
    finally { pending--; }
  };
}
