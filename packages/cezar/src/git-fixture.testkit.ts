import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll } from 'vitest';

export interface GitTemplateOptions {
  /** Initial tracked files committed onto `main` (omit for an empty initial commit). */
  files?: Readonly<Record<string, string>>;
  /** Initial commit message (defaults to `'base'`). */
  message?: string;
  /** Write `user.name` and `user.email` into the template's local `.git/config`. */
  localIdentity?: boolean;
}

interface CachedTemplate {
  root: string;
  sha: string;
}

const templates = new Map<string, CachedTemplate>();

function templateKey(options: GitTemplateOptions): string {
  const files = options.files ? Object.entries(options.files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) : [];
  return JSON.stringify({ files, message: options.message ?? 'base', localIdentity: options.localIdentity === true });
}

function createTemplate(options: GitTemplateOptions): CachedTemplate {
  const root = mkdtempSync(join(tmpdir(), 'cez-git-template-'));
  try {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'gc.auto', '0');
    git('config', 'maintenance.auto', 'false');
    if (options.localIdentity) {
      git('config', 'user.name', 'test');
      git('config', 'user.email', 'test@local');
    }
    const entries = Object.entries(options.files ?? {});
    for (const [relativePath, content] of entries) {
      const target = join(root, relativePath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    const message = options.message ?? 'base';
    if (entries.length > 0) {
      git('add', '-A');
      git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-q', '-m', message);
    } else {
      git('-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', message);
    }
    const sha = git('rev-parse', 'HEAD').trim();
    return { root, sha };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Copy a per-worker cached scratch Git repository into `destination` and return its `HEAD` SHA.
 * Each unique `(files, message, localIdentity)` template runs `git init` and commit once per
 * worker; every later case copies mutable Git files directly (`cpSync`, never hardlinked).
 */
export function copyGitTemplate(destination: string, options: GitTemplateOptions = {}): string {
  const key = templateKey(options);
  let entry = templates.get(key);
  if (!entry) {
    entry = createTemplate(options);
    templates.set(key, entry);
  }
  cpSync(entry.root, destination, { recursive: true });
  return entry.sha;
}

afterAll(() => {
  for (const { root } of templates.values()) rmSync(root, { recursive: true, force: true });
  templates.clear();
});
