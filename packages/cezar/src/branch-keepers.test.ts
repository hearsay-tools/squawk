// hearsay-tools/squawk#4659: the content proof reads a bounded set of candidate refs and Git calls.
import { describe, expect, it } from 'vitest';
import { branchKeepers, reflogWitnesses, CONTENT_CALLS, CONTENT_CANDIDATES, CONTENT_HISTORY, CONTENT_HISTORY_PATHS, contentCandidates, contentWitness, supersedingWitness, type RefGit, type WalkHistory } from './branch-keepers.ts';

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

  it('keeps an entry by a commit in the candidate history when its tip changed the path again, reading at most the bound', async () => {
    const seen: string[][] = [];
    const run: RefGit = async (args) => {
      seen.push(args);
      if (args.includes('rev-list')) return ok('s0\nlater\nsquash\n');
      const [from] = args.slice(-2);
      return ok(from === 'base' ? 'f.txt\0' : from === 'squash' ? 'g.txt\0' : 'f.txt\0');
    };
    const prove = contentWitness(run, 'base', [{ ref: 'refs/heads/a', sha: 's0' }]);
    expect(await prove('entry')).toEqual({ ref: 'refs/heads/a', sha: 's0' });
    const history = seen.find(args => args.includes('rev-list'))!;
    expect(history).toEqual(['--no-replace-objects', '--literal-pathspecs', 'rev-list', `--max-count=${CONTENT_HISTORY}`, 's0', '^base', '--', 'f.txt']);
    // The tip is compared once, not again from the history list.
    expect(seen.filter(args => args.at(-2) === 's0')).toHaveLength(1);
  });

  it('compares only candidate tips for an entry that changed more paths than the history bound', async () => {
    const paths = Array.from({ length: CONTENT_HISTORY_PATHS + 1 }, (_, n) => `f${n}`).join('\0');
    const seen: string[][] = [];
    const run: RefGit = async (args) => { seen.push(args); return ok(paths); };
    expect(await contentWitness(run, 'base', [{ ref: 'refs/heads/a', sha: 's0' }])('entry')).toBeNull();
    expect(seen.some(args => args.includes('rev-list'))).toBe(false);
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

describe('supersedingWitness', () => {
  const paths: Record<string, string> = { old: 'f.txt\0', dropped: 'f.txt\0g.txt\0', tip: 'f.txt\0h.txt\0', child: 'f.txt\0', parent: 'f.txt\0', reverted: 'g.txt\0' };
  const run: RefGit = async (args) => args.includes('merge-base') ? (['parent', 'reverted'].includes(args.at(-2)!) && args.at(-1) === 'child' ? ok() : fail) : ok(paths[args.at(-1)!] ?? '');
  const kept = new Map([['tip', { ref: 'refs/heads/main', sha: 'm' }], ['child', { ref: 'refs/heads/main', sha: 'm' }]]);
  const steps = new Map([
    ['old', { next: 'tip', rewrite: true }], ['dropped', { next: 'tip', rewrite: true }],
    ['parent', { next: 'child', rewrite: false }], ['reverted', { next: 'child', rewrite: false }], ['abandoned', { next: 'base', rewrite: false }], ['sibling', { next: 'tip', rewrite: false }],
  ]);
  const prove = (sha: string, keptNow = kept) => supersedingWitness(run, 'base', steps)(sha, keptNow);

  it('keeps an entry an amend or a rebase replaced by a kept entry that changed every path it changed', async () => {
    expect(await prove('old')).toEqual({ ref: 'refs/heads/main', sha: 'm' });
  });

  it('keeps an entry the branch left for a kept descendant', async () => {
    expect(await prove('parent')).toEqual({ ref: 'refs/heads/main', sha: 'm' });
  });

  it('proves nothing for a move that dropped a path, a move to a non-descendant, an unkept successor or no move', async () => {
    expect(await prove('dropped')).toBeNull();
    expect(await prove('reverted')).toBeNull();
    expect(await prove('sibling')).toBeNull();
    expect(await prove('abandoned')).toBeNull();
    expect(await prove('old', new Map())).toBeNull();
    expect(await prove('unknown')).toBeNull();
  });

  it('keeps an older entry through branchKeepers when entries come newest first', async () => {
    const git: RefGit = async (args) => args.includes('for-each-ref') ? ok(args.includes('tip') ? line('refs/heads/main', 'm') : '') : args.includes('merge-base') ? fail : run(args);
    const proof = await branchKeepers(git, ['tip', 'old', 'dropped'], { branchRef: 'refs/heads/w', tip: 'tip', tipKept: false, all: true, superseded: supersedingWitness(git, 'base', steps) });
    expect(proof).toEqual({ witnesses: [{ ref: 'refs/heads/main', sha: 'm' }], kept: ['tip', 'old'], unkept: ['dropped'] });
  });
});

describe('stored objects', () => {
  it('runs every proof command with --no-replace-objects, once', async () => {
    const seen: string[][] = [];
    const run: RefGit = async (args) => { seen.push(args); return ok(''); };
    await branchKeepers(run, ['t'], { branchRef: 'refs/heads/w', tip: 't', tipKept: false });
    await contentCandidates(run, 'b', 'refs/heads/w');
    await contentWitness(run, 'b', [{ ref: 'refs/heads/a', sha: 's' }])('e');
    await supersedingWitness(run, 'b', new Map([['e', { next: 't', rewrite: true }]]))('e', new Map([['t', { ref: 'refs/heads/a', sha: 's' }]]));
    expect(seen.length).toBeGreaterThan(3);
    for (const args of seen) expect(args.filter(arg => arg === '--no-replace-objects')).toEqual(['--no-replace-objects']);
    for (const args of seen) expect(args[0]).toBe('--no-replace-objects');
  });
});

describe('exact reflog witnesses', () => {
  const branchRef = 'refs/heads/work';
  const ref = 'refs/remotes/origin/main';
  const refs = [line(branchRef, 'tip'), line(ref, 'main'), line('refs/remotes/origin/HEAD', 'lost', ref)];
  const query = { branchRef, tip: 'tip', entries: ['ancestor', 'side', 'base'] };
  const history = 'tip ancestor\nmain side\nancestor base\nside base\nbase\nlost\n';

  const stream = (run: RefGit): WalkHistory => async (args, visit) => {
    const result = await run(args);
    for (const line of result.stdout.split('\n')) visit(line);
    return result.ok;
  };

  it('walks a long history once even when another branch lost an entry', async () => {
    let walks = 0;
    const walk: WalkHistory = async (args, visit) => {
      walks++;
      expect(args).not.toContainEqual(expect.stringMatching(/^--skip/));
      visit('tip c0');
      for (let i = 0; i < 140_000; i++) visit(`c${i} c${i + 1}`);
      visit('c140000');
      visit('main');
      return true;
    };
    const proofs = await reflogWitnesses(async () => ok(refs.join('\n')), walk, [
      { ...query, entries: ['c140000'] }, { branchRef: ref, tip: 'main', entries: ['lost'] },
    ]);
    expect(proofs).toEqual(new Map([[branchRef, []]]));
    expect(walks).toBe(1);
  });

  it('shares two git calls across many logs, omits tip ancestors and refuses alias-only entries', async () => {
    const calls: string[][] = [];
    const logs = Array.from({ length: 120 }, (_, i) => ({ ...query, branchRef: `refs/heads/work-${i}` }));
    const run: RefGit = async args => {
      calls.push(args);
      return args.includes('rev-list') ? ok(history) : ok([...refs, ...logs.map(q => line(q.branchRef, q.tip))].join('\n'));
    };
    const proofs = await reflogWitnesses(run, stream(run), [...logs, { ...query, entries: ['side', 'lost'] }]);
    expect(proofs.size).toBe(120);
    expect(proofs.has(branchRef)).toBe(false);
    for (const witnesses of proofs.values()) expect(witnesses).toEqual([{ ref, sha: 'main' }]);
    expect(calls.map(args => args.slice(0, 2))).toEqual([['--no-replace-objects', 'for-each-ref'], ['--no-replace-objects', 'rev-list']]);
  });

  it('rejects conflicting witness tips, a moved branch and a failed walk with partial output', async () => {
    const conflict: RefGit = async args => ok(args.includes('rev-list') ? history : [...refs, line(ref, 'other')].join('\n'));
    expect(await reflogWitnesses(conflict, stream(conflict), [query])).toEqual(new Map());
    const moved: RefGit = async args => ok(args.includes('rev-list') ? history : refs.join('\n'));
    expect(await reflogWitnesses(moved, stream(moved), [{ ...query, tip: 'other' }])).toEqual(new Map());
    const partial: RefGit = async args => args.includes('rev-list') ? { ok: false, stdout: history } : ok(refs.join('\n'));
    expect(await reflogWitnesses(partial, stream(partial), [query])).toEqual(new Map());
  });
});
