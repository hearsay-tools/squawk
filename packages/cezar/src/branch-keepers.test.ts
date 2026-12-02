// hearsay-tools/squawk#4659: the content proof reads a bounded set of candidate refs and Git calls.
import { describe, expect, it } from 'vitest';
import { branchKeepers, CONTENT_CALLS, CONTENT_CANDIDATES, contentCandidates, contentWitness, type RefGit } from './branch-keepers.ts';

const ok = (stdout = '') => ({ ok: true, stdout });
const fail = { ok: false, stdout: '' };
const line = (ref: string, sha: string, symref = '') => `${ref}\0${sha}\0${symref}`;

describe('contentCandidates', () => {
  it('tries the remote default branch and its local branch first, never the branch itself or an alias, and at most the bound', async () => {
    const holding = Array.from({ length: 12 }, (_, n) => line(`refs/heads/b${n}`, `${n}`.padStart(40, '0')));
    const run: RefGit = async (args) => {
      if (args.includes('--format=%(symref)')) return ok('refs/remotes/origin/main\n');
      if (args.includes('refs/remotes/origin/main')) return ok([line('refs/remotes/origin/main', 'a'.repeat(40)), line('refs/heads/main', 'b'.repeat(40))].join('\n'));
      return ok([line('refs/heads/cez/w', 'c'.repeat(40)), line('refs/remotes/origin/HEAD', 'a'.repeat(40), 'refs/remotes/origin/main'), ...holding].join('\n'));
    };
    const candidates = await contentCandidates(run, 'f'.repeat(40), 'refs/heads/cez/w');
    expect(candidates).toHaveLength(CONTENT_CANDIDATES);
    expect(candidates.slice(0, 3).map(c => c.ref)).toEqual(['refs/remotes/origin/main', 'refs/heads/main', 'refs/heads/b0']);
    expect(candidates.map(c => c.ref)).not.toContain('refs/heads/cez/w');
    expect(candidates.map(c => c.ref)).not.toContain('refs/remotes/origin/HEAD');
  });
});

describe('contentWitness', () => {
  it('proves nothing on a conflict or an older Git, and stops after the call budget', async () => {
    let merges = 0;
    const run: RefGit = async (args) => {
      if (args[0] === 'merge-tree') { merges += 1; return fail; }
      return ok('tree\n');
    };
    const prove = contentWitness(run, 'base', Array.from({ length: CONTENT_CANDIDATES }, (_, n) => ({ ref: `refs/heads/b${n}`, sha: `s${n}` })));
    for (let n = 0; n < 10; n += 1) expect(await prove(`entry${n}`)).toBeNull();
    expect(merges).toBe(CONTENT_CALLS);
  });

  it('keeps an entry when merging its changes leaves the candidate tree unchanged', async () => {
    const run: RefGit = async (args) => args[0] === 'merge-tree' ? ok('T1\n') : ok(args.at(-1) === 's1^{tree}' ? 'T1\n' : 'T0\n');
    const prove = contentWitness(run, 'base', [{ ref: 'refs/heads/a', sha: 's0' }, { ref: 'refs/heads/b', sha: 's1' }]);
    expect(await prove('entry')).toEqual({ ref: 'refs/heads/b', sha: 's1' });
  });
});

describe('branchKeepers', () => {
  it('reports every unkept entry when asked for all, and stops at the first otherwise', async () => {
    const run: RefGit = async () => ok('');
    const options = { branchRef: 'refs/heads/w', tip: 't', tipKept: false };
    expect(await branchKeepers(run, ['t', 'r1', 'r2'], options)).toEqual({ witnesses: [], kept: [], unkept: ['t'] });
    expect(await branchKeepers(run, ['t', 'r1', 'r2'], { ...options, all: true })).toEqual({ witnesses: [], kept: [], unkept: ['t', 'r1', 'r2'] });
  });

  it('refuses one ref seen at two tips', async () => {
    let n = 0;
    const run: RefGit = async (args) => args[0] === 'for-each-ref' ? ok(line('refs/heads/k', `${++n}`)) : fail;
    expect((await branchKeepers(run, ['t', 'r'], { branchRef: 'refs/heads/w', tip: 't', tipKept: false })).unkept).toEqual(['r']);
  });
});
