import { describe, expect, it } from 'vitest';
import { heldProjectLeaseReasons, holdProjectLease } from './project-fence.ts';

describe('project lease tracker (hearsay-tools/squawk#4443)', () => {
  it('tracks overlapping leases independently per dataDir and deduplicates reasons', () => {
    const dataDir = '/tmp/squawk-lease-test/.ai/squawk';
    expect(heldProjectLeaseReasons(dataDir)).toEqual([]);

    const releaseA = holdProjectLease(`${dataDir}/automations.lock`, 'automation lease');
    const releaseB = holdProjectLease(`${dataDir}/automations.lock`, 'automation lease');
    const releaseOther = holdProjectLease('/tmp/other/.ai/squawk/other.lock', 'other project');
    try {
      expect(heldProjectLeaseReasons(dataDir)).toEqual(['automation lease']);
      releaseA();
      expect(heldProjectLeaseReasons(dataDir)).toEqual(['automation lease']);
      releaseB();
      expect(heldProjectLeaseReasons(dataDir)).toEqual([]);
    } finally {
      releaseA();
      releaseB();
      releaseOther();
    }
  });
});
