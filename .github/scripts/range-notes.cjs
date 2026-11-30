// What a local gate run judged (hearsay-tools/squawk#4546). check-citations, check-clones and
// test-budget read committed Git objects only. These lines name the commit range they read,
// say when that range is empty, and list the uncommitted or untracked files they did not read.
const { execFileSync } = require('node:child_process');

const SHOWN = 5;

/** Paths with uncommitted or untracked changes. A rename or copy names its new and its source path. */
function dirtyPaths(git) {
  const fields = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']).split('\0');
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (/[RC]/.test(entry.slice(0, 2)) && fields[i + 1]) paths.push(fields[++i]); // The next field is the source path.
  }
  return paths;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * `summary` names the range and its commit count. `notes` holds the empty-range note and the
 * unchecked-files warning. `mergeBase` and `head` are full commit SHAs; `base` is the ref the
 * caller was given. `reads(path)` is true for a path the gate judges. Working-tree files are listed only
 * when the gate judged HEAD outside GitHub Actions.
 */
function rangeNotes({ cwd, gate, base, mergeBase, head, headIsWorkingTree, reads, env = process.env }) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
  const range = `${mergeBase.slice(0, 12)}..${head.slice(0, 12)}`;
  const commits = Number(git(['rev-list', '--count', head, '--not', mergeBase]).trim());
  const notes = [];
  if (commits === 0) {
    notes.push(`note: ${range} holds 0 commits, so ${gate} checked nothing. When the commits to check are already on ${base},`
      + ' pass --base <ref> with the commit before them, such as the phase start SHA.');
  }
  if (headIsWorkingTree && env.GITHUB_ACTIONS !== 'true') {
    const unchecked = dirtyPaths(git).filter(reads);
    if (unchecked.length) {
      const more = unchecked.length > SHOWN ? ` and ${unchecked.length - SHOWN} more` : '';
      notes.push(`warning: ${plural(unchecked.length, 'file')} with uncommitted or untracked changes ${unchecked.length === 1 ? 'was' : 'were'} not checked:`
        + ` ${unchecked.slice(0, SHOWN).join(', ')}${more}. ${gate} reads commits only: commit them and run it again.`);
    }
  }
  return { summary: `${gate}: checked ${range} (${plural(commits, 'commit')}).`, notes };
}

module.exports = { rangeNotes, dirtyPaths };
