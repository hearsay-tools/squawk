import * as fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { processStartToken, recordedProcessLive, type RecordedProcess } from './core/process-stat.ts';

/** What a claim says about its owner, so a waiter that times out can name who holds the lock. */
export type MutationLabel = { operation: string; owner?: string };
/** The claim a timed-out waiter names: the one whose turn it is. */
export type MutationHolder = { pid: number; operation?: string; owner?: string };

/**
 * A claim held for a process group (ADR 0076): live while any member of group `pid` lives. Keepers
 * before ADR 0076 wrote this shape for themselves; a caller writes it when it leaves a timed-out
 * command's surviving children behind.
 */
type GroupClaim = { pid: number; ticket: number; gitRunning: boolean; operation?: string; owner?: string };
/**
 * A claim held by its caller (ADR 0076): live while process `caller` lives (the same process when
 * `start` matches), or while a member of `group`, the running Git command's process group, lives.
 * It has no `pid`, so a version that knows only group claims refuses it instead of reclaiming it.
 */
type CallerClaim = { caller: number; start?: string; ticket: number; gitRunning: boolean; group?: number; operation?: string; owner?: string };
type Claim = GroupClaim | CallerClaim;

/** How a reader tests processes: `probe` is `kill(pid, 0)` (`-pgid` for a group); `processLive` says
 * whether one recorded process incarnation still runs. */
export type ClaimHost = {
  platform: NodeJS.Platform;
  probe: (pid: number) => void;
  processLive: (process: RecordedProcess) => boolean;
};

export const processHost: ClaimHost = { platform: process.platform, probe: pid => { process.kill(pid, 0); }, processLive: recordedProcessLive };

/** Whether `kill(pid, 0)` leaves the process (or `-pgid`, the group) possibly alive: only ESRCH proves it gone. */
export function mayExist(probe: (pid: number) => void, pid: number): boolean {
  try { probe(pid); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

const safeId = (value: unknown, min: number) => Number.isSafeInteger(value) && (value as number) >= min;

async function readClaimFile(path: string): Promise<Claim | undefined> {
  let value: Record<string, unknown>;
  try { value = JSON.parse(await fs.readFile(path, 'utf8')) as Record<string, unknown>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  const valid = safeId(value.ticket, 0) && ('caller' in value
    ? safeId(value.caller, 1) && (value.group === undefined || safeId(value.group, 1))
    : safeId(value.pid, 1));
  if (!valid) throw new Error('invalid worktree mutation claim');
  return value as Claim;
}

/** The files a claim's Git commands write beside it: `.json` claim, `.in`, `.out` and `.err`. */
export function claimFiles(path: string) {
  const stem = path.slice(0, -'.json'.length);
  return { in: `${stem}.in`, out: `${stem}.out`, err: `${stem}.err` };
}

/** Remove a claim no process can still act for, and the files its Git commands wrote. Each
 * claimant owns a unique filename, so this cannot remove a new owner's claim (the ABA race of one shared lockfile). */
async function discardClaim(path: string): Promise<undefined> {
  const files = claimFiles(path);
  await Promise.all([path, `${path}.tmp`, files.in, files.out, files.err].map(file => fs.unlink(file).catch(() => undefined)));
  return undefined;
}

/** A group claim: on POSIX only ESRCH from the group probe proves every member gone. */
async function readGroupClaim(path: string, value: GroupClaim, host: ClaimHost): Promise<Claim | undefined> {
  // POSIX group lifetime survives the death of its leader: Git and its children inherit the
  // group. Do not replace this kernel probe with a PID/ps snapshot (forks can race it).
  if (host.platform !== 'win32') return mayExist(host.probe, -value.pid) ? value : discardClaim(path);
  if (mayExist(host.probe, value.pid)) return value;
  // Re-read AFTER death is established. The first idle snapshot may predate a last command's
  // busy publication and spawn. The unique filename cannot now be updated by its dead owner.
  const final = await readClaimFile(path);
  if (!final) return;
  if ('pid' in final && final.pid === value.pid && final.gitRunning === false) return discardClaim(path);
  throw new Error('cannot prove a dead worktree keeper has no surviving Git children on Windows');
}

/** A live PID with another start is a new process that reused it, such as a restarted container's PID 1. */
const callerAlive = (claim: CallerClaim, host: ClaimHost) => host.processLive({ pid: claim.caller, ...(claim.start === undefined ? {} : { startToken: claim.start }) });

export async function readMutationClaim(path: string, host: ClaimHost): Promise<Claim | undefined> {
  const value = await readClaimFile(path);
  if (!value) return;
  if (!('caller' in value)) return readGroupClaim(path, value, host);
  if (callerAlive(value, host)) return value;
  // Re-read AFTER the caller's death is established: a dead caller can no longer change its claim,
  // and the first snapshot may predate the group it recorded for a Git command, or its rewrite
  // into a group claim for a timed-out command's children.
  const final = await readClaimFile(path);
  if (!final) return;
  if (!('caller' in final)) return readGroupClaim(path, final, host);
  if (host.platform === 'win32') {
    if (final.gitRunning) throw new Error('cannot prove a dead worktree mutation caller has no surviving Git children on Windows');
    return discardClaim(path);
  }
  // A caller opens a command's gate only after recording its group: with none recorded, no Git
  // it started can be running.
  return final.group !== undefined && mayExist(host.probe, -final.group) ? final : discardClaim(path);
}

/**
 * Lamport bakery: choose a ticket above every visible ticket.
 * Atomic rename keeps readers from observing partial JSON.
 */
async function selectTicket(
  directory: string, name: string, read: (entry: string) => Promise<Claim | undefined>,
): Promise<number> {
  let ticket = 1;
  for (const entry of await fs.readdir(directory)) {
    if (!entry.endsWith('.json') || entry === name) continue;
    const claim = await read(entry);
    if (claim) ticket = Math.max(ticket, claim.ticket + 1);
  }
  return ticket;
}

/** A peer holds the turn while it is still choosing or holds a smaller (ticket, name) pair. */
function hasPriority(claim: Claim, ticket: number, entry: string, name: string): boolean {
  return claim.ticket === 0 || claim.ticket < ticket || (claim.ticket === ticket && entry < name);
}

/** The blocker whose turn it is: the smallest (ticket, name) pair; a peer still choosing (ticket 0) only when no other blocks. */
function turnHolder(blockers: [{ claim: Claim; entry: string }, ...Array<{ claim: Claim; entry: string }>]): MutationHolder {
  const order = (value: { claim: Claim }) => value.claim.ticket === 0 ? Number.MAX_SAFE_INTEGER : value.claim.ticket;
  const first = blockers.reduce((best, next) => order(next) - order(best) < 0 || (order(next) === order(best) && next.entry < best.entry) ? next : best);
  const { operation, owner } = first.claim;
  const pid = 'caller' in first.claim ? first.claim.caller : first.claim.pid;
  return { pid, ...(typeof operation === 'string' ? { operation } : {}), ...(typeof owner === 'string' ? { owner } : {}) };
}

/** How the queue tells time: tests pass a clock that moves only when it sleeps. */
export type ClaimClock = { now: () => number; sleep: (ms: number) => Promise<void> };
const realClock: ClaimClock = { now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) };

/** Wait for choosing peers and smaller (ticket, name) pairs, or give up naming the claim whose turn it is. */
async function waitForTurn(
  directory: string, name: string, ticket: number,
  options: { read: (entry: string) => Promise<Claim | undefined>; deadline: number; clock: ClaimClock },
): Promise<{ turn: 'ready' } | { turn: 'timeout'; holder: MutationHolder }> {
  for (;;) {
    const late = options.clock.now() >= options.deadline;
    const blockers: Array<{ claim: Claim; entry: string }> = [];
    for (const entry of await fs.readdir(directory)) {
      if (!entry.endsWith('.json') || entry === name) continue;
      const claim = await options.read(entry);
      if (claim && hasPriority(claim, ticket, entry, name)) blockers.push({ claim, entry });
      // Before the deadline one blocker is enough; past it, read them all to name the right one.
      if (blockers.length && !late) break;
    }
    const [head, ...rest] = blockers;
    if (!head) return { turn: 'ready' };
    if (late) return { turn: 'timeout', holder: turnHolder([head, ...rest]) };
    await options.clock.sleep(25);
  }
}

/** The claims queued ahead of a ticket: those that can block it, a peer still choosing included.
 * A peer that published a higher ticket before this count is behind it and does not count. */
async function claimsAhead(directory: string, name: string, ticket: number, read: (entry: string) => Promise<Claim | undefined>): Promise<number> {
  let ahead = 0;
  for (const entry of await fs.readdir(directory)) {
    if (!entry.endsWith('.json') || entry === name) continue;
    const claim = await read(entry);
    if (claim && hasPriority(claim, ticket, entry, name)) ahead += 1;
  }
  return ahead;
}

/** The longest any wait may last, its queue share included. */
export const MAX_QUEUED_WAIT_MS = 600_000;

/** The wait budget for a claim with `ahead` claims queued before it: the base, plus `perClaimMs` for each, at most 10 min. */
export function queuedWaitBudget(waitMs: number, perClaimMs: number, ahead: number): number {
  return Math.max(waitMs, Math.min(MAX_QUEUED_WAIT_MS, waitMs + perClaimMs * ahead));
}

/** A label as a claim stores it: a non-empty `operation` and an optional `owner`, each at most 80 characters. */
function claimLabel(label: MutationLabel | undefined): MutationLabel | undefined {
  if (!label) return undefined;
  if (typeof label.operation !== 'string' || !label.operation || (label.owner !== undefined && typeof label.owner !== 'string')) throw new Error('invalid worktree mutation label');
  return { operation: label.operation.slice(0, 80), ...(label.owner ? { owner: label.owner.slice(0, 80) } : {}) };
}

/** What a held claim says about the command it runs now: `group` is that command's process group. */
export type ClaimState = { gitRunning: boolean; group?: number };

/** A claim this process holds: its turn has come. */
export interface HeldClaim {
  path: string;
  /** Publish the running command's state; the caller opens a command's gate only after this resolves. */
  write(state: ClaimState): Promise<void>;
  /** Leave the claim to `group`: it stays until every member of that group is gone. */
  leaveToGroup(group: number): Promise<void>;
  /** Withdraw the claim and the files its commands wrote. */
  release(): Promise<void>;
}

/** This process's own start, read once; `null` until then. */
let ownStart: string | undefined | null = null;

/**
 * Queue for the worktree mutation lock whose claims live in `directory`, and wait for this claim's
 * turn. `waitMs` and `perClaimMs` are already checked; a timeout withdraws the claim.
 */
export async function acquireMutationClaim(
  directory: string,
  options: { waitMs: number; perClaimMs: number; label?: MutationLabel; host?: ClaimHost; clock?: ClaimClock },
): Promise<{ claim: HeldClaim } | { holder: MutationHolder }> {
  const host = options.host ?? processHost;
  const clock = options.clock ?? realClock;
  const label = claimLabel(options.label);
  if (ownStart === null) ownStart = processStartToken(process.pid);
  const start = ownStart;
  const name = `${process.pid}-${randomUUID()}.json`;
  const path = join(directory, name);
  const temporary = `${path}.tmp`;
  let ticket = 0;
  const writeClaim = async (claim: Claim) => {
    await fs.writeFile(temporary, JSON.stringify(claim), { mode: 0o600 });
    await fs.rename(temporary, path);
  };
  const write = (state: ClaimState) => writeClaim({ caller: process.pid, ...(start ? { start } : {}), ticket, ...state, ...label });
  const release = async () => { await discardClaim(path); };
  const read = (entry: string) => readMutationClaim(join(directory, entry), host);

  await fs.mkdir(directory, { recursive: true });
  try {
    // Lamport bakery: publish "choosing" atomically, then choose a ticket above every visible ticket.
    await write({ gitRunning: false });
    ticket = await selectTicket(directory, name, read);
    await write({ gitRunning: false });
    const budget = queuedWaitBudget(options.waitMs, options.perClaimMs, await claimsAhead(directory, name, ticket, read));
    const turn = await waitForTurn(directory, name, ticket, { read, deadline: clock.now() + budget, clock });
    if (turn.turn === 'timeout') {
      // Withdraw ONLY this queued claim; no mutation was admitted.
      await release();
      return { holder: turn.holder };
    }
  } catch (error) {
    await release();
    throw error;
  }
  return {
    claim: {
      path,
      write,
      leaveToGroup: group => writeClaim({ pid: group, ticket, gitRunning: true, ...label }),
      release,
    },
  };
}
