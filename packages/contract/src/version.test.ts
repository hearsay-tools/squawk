import { expect, it } from 'vitest';
import { compareUpdateVersions, isNewerVersion } from './version.ts';

it('orders whole SemVer identifiers without rounding or comparing build metadata', () => {
  const versions = ['0.1.0-1', '0.1.0-alpha', '0.1.0-alpha.1', '0.1.0-dev.9', '0.1.0-dev.10',
    '0.1.0-dev.10.2', '0.1.0-nightly.20270101.123', '0.1.0-nightly.20270101.123.2',
    '0.1.0-nightly.20270101.123.10', '0.1.0', '0.1.1-9007199254740992', '0.1.1-9007199254740993',
    '9007199254740992.1.0', '9007199254740993.1.0'];
  for (const [i, version] of versions.entries()) {
    expect(compareUpdateVersions(version + '+x.01', version + '+z')).toBe(0);
    if (i === 0) continue;
    expect(isNewerVersion(version, versions[i - 1]!)).toBe(true);
    expect(compareUpdateVersions(versions[i - 1]!, version)).toBe(-1);
  }
});

it.each(['', '01.2.3', '1.2.3-', '1.2', '1.2.3.4', 'v1.2.3', '1.2.3+foo..bar', '1.2.3-00', '1.2.3\n', '1.2.3-ß'])('rejects invalid %j on either side', invalid => {
  expect(compareUpdateVersions(invalid, '0.0.0')).toBeNull();
  expect(isNewerVersion('9.9.9', invalid)).toBe(false);
});
