import { AsyncLocalStorage } from 'node:async_hooks';

// A store and a launcher can also serve manual calls. Scope the check to the timer's
// own async chain, including queued provider requests and waits for the log lease.
const background = new AsyncLocalStorage<() => boolean>();

export class BackgroundWorkEnded extends Error {}

export function assertBackgroundCurrent(): void {
  const current = background.getStore();
  if (current && !current()) throw new BackgroundWorkEnded();
}

export function inBackground<T>(current: () => boolean, work: () => T): T {
  const parent = background.getStore();
  return background.run(parent ? () => parent() && current() : current, work);
}

/** A launched task and its children are not part of the timer fire. */
export function outsideBackground<T>(work: () => T): T {
  return background.exit(work);
}
