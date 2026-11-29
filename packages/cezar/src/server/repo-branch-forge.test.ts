import { describe, expect, it } from 'vitest';
import { projectBranchForge } from './repo-branch-forge.ts';

describe('projectBranchForge', () => {
  // A host plugin's client may be a class that keeps its state on `this`.
  class ThisClient {
    readonly states = { 7: 'merged' as const };
    readonly prs = [{ number: 7, url: 'https://git.example.com/o/r/pulls/7', headRefName: 'cez/a', baseRefName: 'main', headRefOid: 'a'.repeat(40), mergeCommitOid: null, state: 'merged' as const }];
    async refStatus() { return { available: true as const, prs: this.states, issues: {}, recheckAfterMs: null }; }
    async branchPullRequests() { return { available: true, prs: this.prs, incomplete: new Set<string>() }; }
  }

  it('calls refStatus and branchPullRequests on the client', async () => {
    const client = new ThisClient();
    const forge = projectBranchForge(async () => ({ forge: {} as never, remote: { host: 'git.example.com', owner: 'o', repo: 'r' }, client: client as never }));

    expect(await forge.prStates('/repo', [7])).toEqual({ available: true, states: { 7: 'merged' } });
    expect(await forge.prsForHeads('/repo', ['cez/a'])).toEqual({ available: true, prs: client.prs, incomplete: new Set() });
  });

  it('reads open PRs and CI status from the client, and degrades to nothing (hearsay-tools/squawk#4378)', async () => {
    const open = { available: true, prs: [{ number: 8, url: 'https://git.example.com/o/r/pulls/8', headRefName: 'feature/a', baseRefName: 'main', headRefOid: 'b'.repeat(40), mergeCommitOid: null, state: 'open' as const }] };
    const client = {
      openPullRequests: async () => open,
      checks: async () => ({ available: true as const, checks: { 8: 'pending' as const, 9: null } }),
    };
    const forge = projectBranchForge(async () => ({ forge: {} as never, remote: { host: 'git.example.com', owner: 'o', repo: 'r' }, client: client as never }));
    expect(await forge.openPrs?.('/repo')).toEqual(open);
    expect(await forge.prChecks?.('/repo', [8, 9])).toEqual({ 8: 'pending' });

    const broken = projectBranchForge(async () => ({ forge: {} as never, remote: { host: 'git.example.com', owner: 'o', repo: 'r' }, client: {
      openPullRequests: async () => { throw new Error('offline'); },
      checks: async () => ({ available: false as const, reason: 'offline' }),
    } as never }));
    expect(await broken.openPrs?.('/repo')).toEqual({ available: false, prs: [] });
    expect(await broken.prChecks?.('/repo', [8])).toEqual({});

    const none = projectBranchForge(async () => null);
    expect(await none.openPrs?.('/repo')).toEqual({ available: false, prs: [] });
    expect(await none.prChecks?.('/repo', [8])).toEqual({});
  });
});
