import { registerRunSlots, type RemovalTarget } from './removal-slots.ts';

/**
 * One removal release whose body a test sets (`runs/removal-slots.ts`, `releases`). Import this
 * module before any module that seals the removal slots (`built-in-run-slots.testkit.ts`), so the
 * probe is registered while registration is still open.
 */
let body: (target: RemovalTarget) => Promise<void | (() => void)> = async () => undefined;

registerRunSlots({ releases: [{ name: 'test-probe', beforeRemove: target => body(target) }] });

/** Run `release` for every removal release from now on, until the returned reset runs. */
export function onRemovalRelease(release: (target: RemovalTarget) => Promise<void | (() => void)>): () => void {
  body = release;
  return () => { body = async () => undefined; };
}
