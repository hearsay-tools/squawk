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
  it('proves nothing when every candidate differs at a changed path, and stops after the call budget', async () => {
    let diffs = 0;
    const run: RefGit = async () => { diffs += 1; return ok('f.txt\0'); };
    const prove = contentWitness(run, 'base', Array.from({ length: CONTENT_CANDIDATES }, (_, n) => ({ ref: `refs/heads/b${n}`, sha: `s${n}` })));
    for (let n = 0; n < 10; n += 1) expect(await prove(`entry${n}`)).toBeNull();
    expect(diffs).toBe(CONTENT_CALLS);
  });

  it('keeps an entry when a candidate differs from it only at paths the entry did not change', async () => {
    const run: RefGit = async (args) => {
      const [from] = args.slice(-2);
      return ok(from === 'base' ? 'f.txt\0' : from === 's0' ? 'f.txt\0g.txt\0' : 'g.txt\0');
    };
    const prove = contentWitness(run, 'base', [{ ref: 'refs/heads/a', sha: 's0' }, { ref: 'refs/heads/b', sha: 's1' }]);
    expect(await prove('entry')).toEqual({ ref: 'refs/heads/b', sha: 's1' });
  });

  it('proves nothing when Git cannot list the changed paths', async () => {
    const prove = contentWitness(async () => fail, 'base', [{ ref: 'refs/heads/a', sha: 's0' }]);
    expect(await prove('entry')).toBeNull();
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
    const run: RefGit = async (args) => args.includes('for-each-ref') ? ok(line('refs/heads/k', `${++n}`)) : fail;
    expect((await branchKeepers(run, ['t', 'r'], { branchRef: 'refs/heads/w', tip: 't', tipKept: false })).unkept).toEqual(['r']);
  });
});

describe('stored objects', () => {
  it('runs every proof command with --no-replace-objects, once', async () => {
    const seen: string[][] = [];
    const run: RefGit = async (args) => { seen.push(args); return ok(''); };
    await branchKeepers(run, ['t'], { branchRef: 'refs/heads/w', tip: 't', tipKept: false });
    await contentCandidates(run, 'b', 'refs/heads/w');
    await contentWitness(run, 'b', [{ ref: 'refs/heads/a', sha: 's' }])('e');
    expect(seen.length).toBeGreaterThan(3);
    for (const args of seen) expect(args.filter(arg => arg === '--no-replace-objects')).toEqual(['--no-replace-objects']);
    for (const args of seen) expect(args[0]).toBe('--no-replace-objects');
  });
});
