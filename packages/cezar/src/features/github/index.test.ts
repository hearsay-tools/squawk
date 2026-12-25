import './built-in-forges.testkit.ts';
import { describe, expect, it } from 'vitest';
import { openRemoteForge } from '../../server/project-forge.ts';

/** A project's forge: its remote, matched through the forge registry with the GitHub forge. */
describe('the GitHub forge through the registry', () => {
  it.each([
    ['https://github.com/acme/demo.git', 'github'],
    ['git@github.com:acme/demo.git', 'github'],
    ['git@gitlab.com:acme/demo.git', null],
    ['https://git.example.com/acme/demo.git', null],
    ['/srv/git/demo.git', null],
    [undefined, null],
  ])('gives %s the forge %s', (remote, expected) => {
    expect(openRemoteForge('/repo', remote, () => undefined)?.forge.id ?? null).toBe(expected);
  });
});

describe('GitHub client webUrl', () => {
  const client = openRemoteForge('/repo', 'git@github.com:acme/demo.git', () => undefined)!.client;

  it.each([
    ['repo', 'x', 'https://github.com/acme/demo'],
    ['issue', 142, 'https://github.com/acme/demo/issues/142'],
    ['pr', 128, 'https://github.com/acme/demo/pull/128'],
    ['branch', 'feat/cockpit ui', 'https://github.com/acme/demo/tree/feat/cockpit%20ui'],
    ['commit', 'abc1234', 'https://github.com/acme/demo/commit/abc1234'],
  ] as const)('%s → %s', (kind, ref, expected) => {
    expect(client.webUrl(kind, ref)).toBe(expected);
  });
});
