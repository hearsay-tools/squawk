import { runGit } from './git-command.ts';

/**
 * Return the committer date of `ref` in strict ISO 8601 format (`%cI`) as the installed `git`
 * emits it. Git 2.43 prints `+00:00` for UTC while newer Git (2.56+ in CI) prints `Z`, so tests
 * asserting on git's strict ISO 8601 output read the expected string from git instead of
 * hardcoding a version-specific UTC suffix (hearsay-tools/squawk#5714).
 */
export async function gitCommitterDateIsoStrict(cwd: string, ref = 'HEAD'): Promise<string> {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || /\s/.test(trimmed)) {
    throw new Error(`gitCommitterDateIsoStrict: invalid git ref "${ref}"`);
  }
  const commitish = trimmed.endsWith('^{commit}') ? trimmed : `${trimmed}^{commit}`;
  const { stdout } = await runGit(['show', '-s', '--format=%cI', commitish], { cwd });
  const date = stdout.trim();
  if (!date) throw new Error(`gitCommitterDateIsoStrict: empty committer date for "${ref}"`);
  return date;
}
