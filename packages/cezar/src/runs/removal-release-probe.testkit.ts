import { registerRunSlots } from './removal-slots.ts';

/**
 * One removal release whose body a test sets (`runs/removal-slots.ts`, `releases`). Import this
 * module before any module that seals the removal slots (`built-in-run-slots.testkit.ts`), so the
 * probe is registered while registration is still open.
 */
let body: (runId: string) => Promise<void> = async () => undefined;

registerRunSlots({ releases: [{ name: 'test-probe', beforeRemove: runId => body(runId) }] });

/** Run `release` for every removal release from now on, until the returned reset runs. */
export function onRemovalRelease(release: (runId: string) => Promise<void>): () => void {
  body = release;
  return () => { body = async () => undefined; };
}
