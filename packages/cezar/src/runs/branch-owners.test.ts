import { describe, expect, it, vi } from 'vitest';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { BranchOwnerRow } from './run-database.ts';
import { listBranchOwners } from './branch-owners.ts';
import type { RunRecord } from './store.ts';

/** hearsay-tools/squawk#911: a worker's branch is released only once its whole family has ended. */
describe('branch owners of an ended worker family', () => {
  const worker = (id: string, live: boolean): BranchOwnerRow => ({
    id, createdAt: '2026-11-01T00:00:00.000Z', status: live ? RUN_STATUS.running : RUN_STATUS.done, archived: true, live,
    branch: `cez/${id}`, baseBranch: null,
    summary: JSON.stringify({ id, title: id, status: live ? RUN_STATUS.running : RUN_STATUS.done, createdAt: '2026-11-01T00:00:00.000Z', archived: true,
      delegation: { role: 'worker', parentRunId: 'root' } }),
  });
  const root: RunRecord = makeRunRecord({ id: 'root', status: RUN_STATUS.done, archived: true });
  const ended = (rows: BranchOwnerRow[]) =>
    listBranchOwners(rows, [], (id) => (id === 'root' ? root : undefined)).find((owner) => owner.id === 'settled')?.endedWorker;

  it('marks a settled worker of an archived settled root', () => {
    expect(ended([worker('settled', false)])).toBe(true);
  });

  it('keeps the mark off while a sibling row another process keeps live exists', () => {
    expect(ended([worker('settled', false), worker('sibling', true)])).toBeUndefined();
  });

  it.each([
    ['done', true, false, true], ['failed', true, false, true], ['cancelled', true, false, true],
    ['done', false, false, undefined], ['review', true, false, undefined], ['done', true, true, undefined],
  ] as const)('uses the parent row: %s archived=%s live=%s', (status, archived, live, expected) => {
    const parent = { ...worker('root', live), status, archived,
      summary: JSON.stringify({ ...root, status, archived, delegation: { role: 'root' } }) };
    const get = vi.fn(() => undefined);
    expect(listBranchOwners([worker('settled', false), parent], [], get)[0]?.endedWorker).toBe(expected);
    expect(get).not.toHaveBeenCalled();
  });

  it('uses a held parent even without a branch and honours a live sibling', () => {
    const get = vi.fn(() => undefined);
    const rows = [worker('settled', false)];
    expect(listBranchOwners(rows, [root], get)[0]?.endedWorker).toBe(true);
    expect(listBranchOwners([...rows, worker('other', true)], [root], get)[0]?.endedWorker).toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it.each([undefined, '{', JSON.stringify({ ...root, id: 'other' }),
    JSON.stringify({ ...root, delegation: { role: 'invalid' } }), JSON.stringify({ ...root, delegation: { role: 'worker' } }),
  ])('decodes an absent or untrusted parent once: %s', summary => {
    const get = vi.fn(() => root);
    const rows = [worker('settled', false), worker('another', false)];
    if (summary) rows.push({ ...worker('root', false), summary });
    expect(listBranchOwners(rows, [], get)[0]?.endedWorker).toBe(true);
    expect(get).toHaveBeenCalledExactlyOnceWith('root');
  });
});
