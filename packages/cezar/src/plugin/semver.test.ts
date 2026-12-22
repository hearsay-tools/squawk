import { describe, expect, it } from 'vitest';
import { compareSemVer, parseSemVer, parseSemVerRange, satisfiesRange } from './semver.ts';

describe('parseSemVer', () => {
  it('parses strict versions with prerelease and build metadata', () => {
    expect(parseSemVer('0.19.0')).toEqual({ major: 0, minor: 19, patch: 0, prerelease: [] });
    expect(parseSemVer('1.2.3-nightly.1+abc.5')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: ['nightly', 1] });
  });

  it.each(['1', '1.2', '01.2.3', '1.2.3-', '1.2.3-01', 'v1.2.3', '1.2.3.4', '', 'x.y.z'])('refuses %j', text => {
    expect(parseSemVer(text)).toBeUndefined();
  });

  it('orders prereleases below their release and by identifier', () => {
    const order = ['1.0.0-0', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0', '1.0.1', '1.1.0', '2.0.0'];
    for (let index = 1; index < order.length; index += 1) {
      expect(compareSemVer(parseSemVer(order[index - 1]!)!, parseSemVer(order[index]!)!)).toBeLessThan(0);
    }
    expect(compareSemVer(parseSemVer('1.0.0+a')!, parseSemVer('1.0.0+b')!)).toBe(0);
  });
});

describe('satisfiesRange', () => {
  it.each([
    // exact
    ['0.19.0', '0.19.0', true], ['0.19.1', '0.19.0', false], ['0.19.0', '=0.19.0', true], ['0.19.0', 'v0.19.0', true],
    // caret
    ['0.19.5', '^0.19.0', true], ['0.20.0', '^0.19.0', false], ['0.18.9', '^0.19.0', false],
    ['1.9.0', '^1.2.3', true], ['2.0.0', '^1.2.3', false], ['1.2.2', '^1.2.3', false],
    ['0.0.3', '^0.0.3', true], ['0.0.4', '^0.0.3', false], ['0.0.9', '^0.0', true], ['0.1.0', '^0.0', false],
    ['1.5.0', '^1.x', true], ['2.0.0', '^1', false],
    // tilde
    ['0.19.9', '~0.19.0', true], ['0.20.0', '~0.19.0', false], ['1.2.9', '~1.2', true], ['1.9.0', '~1', true], ['2.0.0', '~1', false],
    // comparators and AND sets
    ['0.19.0', '>=0.19.0 <0.20.0', true], ['0.20.0', '>=0.19.0 <0.20.0', false], ['0.19.0', '>= 0.19.0 < 0.20.0', true],
    ['1.3.0', '>1.2', true], ['1.2.9', '>1.2', false], ['1.2.9', '<=1.2', true], ['1.3.0', '<=1.2', false],
    ['1.0.0', '>0.9.9 <=1.0.0', true], ['1.0.0', '<1.0.0', false],
    // OR unions
    ['0.18.0', '^0.18.0 || ^0.19.0', true], ['0.19.4', '^0.18.0 || ^0.19.0', true], ['0.20.0', '^0.18.0 || ^0.19.0', false],
    // hyphen ranges
    ['0.19.5', '0.19.0 - 0.20.0', true], ['0.20.0', '0.19.0 - 0.20.0', true], ['0.20.1', '0.19.0 - 0.20.0', false],
    ['1.4.9', '1.2 - 1.4', true], ['1.5.0', '1.2 - 1.4', false],
    // x-ranges
    ['3.0.0', '*', true], ['0.19.3', '0.19.x', true], ['0.20.0', '0.19.x', false], ['1.2.3', '1', true],
  ] as const)('%s satisfies %j: %s', (version, range, expected) => {
    expect(satisfiesRange(version, range)).toBe(expected);
  });

  it('matches prerelease builds by base major.minor.patch on normal ranges, and compares strictly when the set names a prerelease on that tuple', () => {
    // Nightly / dev / PR snapshots of a matching version satisfy normal ranges.
    expect(satisfiesRange('0.19.0-nightly.20261222.1', '^0.19.0')).toBe(true);
    expect(satisfiesRange('0.19.0-pr5736.12', '^0.19.0')).toBe(true);
    expect(satisfiesRange('0.19.1-nightly.1', '^0.19.0')).toBe(true);
    expect(satisfiesRange('0.19.1-nightly.1', '>=0.19.0 <0.20.0')).toBe(true);
    expect(satisfiesRange('0.19.1-nightly.1', '>=0.19.0-0 <0.20.0')).toBe(true);
    expect(satisfiesRange('0.19.0-nightly.1', '>=0.19.0-0 <0.20.0')).toBe(true);
    expect(satisfiesRange('0.19.0-nightly.1', '0.19.0')).toBe(true);
    expect(satisfiesRange('1.3.0-beta', '>1.2')).toBe(true);
    expect(satisfiesRange('0.19.0-nightly.1', '*')).toBe(true);
    expect(satisfiesRange('0.19.0-nightly.1', '^0.18.0 || ^0.19.0')).toBe(true);

    // Prereleases of a non-matching major/minor/patch stay excluded.
    expect(satisfiesRange('0.20.0-nightly.1', '^0.19.0')).toBe(false);
    expect(satisfiesRange('0.20.0-nightly.1', '>=0.19.0 <0.20.0')).toBe(false);
    expect(satisfiesRange('0.18.9-nightly.1', '^0.19.0')).toBe(false);
    expect(satisfiesRange('2.0.0-beta', '^1.2.3')).toBe(false);
    expect(satisfiesRange('1.2.9-beta', '>1.2')).toBe(false);
    expect(satisfiesRange('0.19.0-nightly.1', '<0.19.0')).toBe(false);
    expect(satisfiesRange('0.19.0-nightly.1', '>0.19.0')).toBe(false);

    // Explicit prerelease comparators on the same tuple compare prerelease tags strictly.
    expect(satisfiesRange('0.19.0-beta.2', '^0.19.0-beta.1')).toBe(true);
    expect(satisfiesRange('0.19.0-alpha', '^0.19.0-beta.1')).toBe(false);
    expect(satisfiesRange('0.19.1-nightly.1', '^0.19.0-beta.1')).toBe(true);
    expect(satisfiesRange('0.19.0-nightly.1', '0.19.0-nightly.1')).toBe(true);
    expect(satisfiesRange('0.19.0-nightly.2', '0.19.0-nightly.1')).toBe(false);
    expect(satisfiesRange('0.19.0', '0.19.0-nightly.1')).toBe(false);
  });

  it.each([undefined, null, true, 1, '', '   ', 'latest', '^', '>=', '>=0.19.0 - 0.20.0', '0.19.0 -', '1.2.3.4', '<*', '>*', '^01.0.0', 'x'.repeat(300)])(
    'refuses the range %j: it parses to nothing and matches nothing',
    range => {
      expect(parseSemVerRange(range)).toBeUndefined();
      expect(satisfiesRange('0.19.0', range as string)).toBe(false);
    },
  );

  it('never matches a version that does not parse', () => {
    expect(satisfiesRange('0.19', '*')).toBe(false);
    expect(satisfiesRange('nightly', '^0.19.0')).toBe(false);
  });
});
