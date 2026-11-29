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
});
