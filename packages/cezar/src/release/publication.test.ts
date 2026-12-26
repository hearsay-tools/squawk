import { existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withPublicationPackage } from './publication.ts';
import type { ManifestLike } from './manifests.ts';

function withCliFixture(check: (dir: string, manifest: ManifestLike) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'publication-cli-'));
  try {
    const bytes = readFileSync(join(import.meta.dirname, '../../package.json'), 'utf8');
    const source = JSON.parse(bytes) as ManifestLike;
    writeFileSync(join(dir, 'package.json'), bytes);
    for (const file of ['src/index.ts', 'test/index.test.ts', 'LICENSE', 'dist/hsq.js', 'web/dist/index.html', 'dist/src/data', 'scripts/test/data']) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), file);
    }
    check(dir, { ...source, name: '@hearsay-tools/squawk', gitHead: 'abc123' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('publication staging', () => {
  it('omits only top-level source and test trees for the real CLI manifest', () => {
    withCliFixture((dir, manifest) => {
      const stage = withPublicationPackage(dir, manifest, cwd => {
        expect(cwd).not.toBe(dir);
        expect(existsSync(join(cwd, 'src'))).toBe(false);
        expect(existsSync(join(cwd, 'test'))).toBe(false);
        for (const file of ['LICENSE', 'dist/hsq.js', 'web/dist/index.html', 'dist/src/data', 'scripts/test/data']) {
          expect(readFileSync(join(cwd, file), 'utf8')).toBe(file);
        }
        expect(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).gitHead).toBe(manifest.gitHead);
        writeFileSync(join(cwd, 'dist/hsq.js'), 'edited');
        return cwd;
      });
      expect(existsSync(stage)).toBe(false);
      expect(readFileSync(join(dir, 'dist/hsq.js'), 'utf8')).toBe('dist/hsq.js');
      expect(existsSync(join(dir, 'src/index.ts'))).toBe(true);
    });
  });

  it.each([
    ['a glob', { files: ['dist', 'web/dist', 'scripts', '**/*'] }],
    ['an absent files list', { files: undefined }],
    ['a pack hook', { scripts: { prepack: 'node src/build.js' } }],
    ['a publish hook', { scripts: { prepublishOnly: 'node test/check.js' } }],
    ['a legacy binary', { bin: { hsq: 'src/hsq.js' } }],
    ['a main entry', { main: './src/index.js' }],
    ['a browser entry', { browser: './test/browser.js' }],
    ['a source export', { exports: { '.': { default: './src/index.js' } } }],
  ] as const)('keeps the full copy for %s', (_reason, overrides) => {
    withCliFixture((dir, manifest) => {
      withPublicationPackage(dir, { ...manifest, ...overrides }, cwd => {
        expect(readFileSync(join(cwd, 'src/index.ts'), 'utf8')).toBe('src/index.ts');
        expect(readFileSync(join(cwd, 'test/index.test.ts'), 'utf8')).toBe('test/index.test.ts');
      });
    });
  });

  it.each([false, true])('leaves source bytes intact after a failing pack/publish (renamed %s)', renamed => {
    const dir = mkdtempSync(join(tmpdir(), 'publication-test-'));
    const bytes = '{"name":"@wjarka/cezarion", "version":"1.2.3"}\n';
    writeFileSync(join(dir, 'package.json'), bytes);
    writeFileSync(join(dir, 'entry.js'), 'implementation');
    mkdirSync(join(dir, 'node_modules'));
    writeFileSync(join(dir, 'node_modules', 'skip'), 'dependency');
    let staged = '';
    try {
      const manifest = { name: renamed ? '@hearsay-tools/squawk' : '@wjarka/cezarion', version: '1.2.3' };
      expect(() => withPublicationPackage(dir, manifest, cwd => {
        staged = cwd;
        expect(readFileSync(join(cwd, 'entry.js'), 'utf8')).toBe('implementation');
        if (renamed) {
          expect(cwd).not.toBe(dir);
          expect(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))).toMatchObject(manifest);
          expect(existsSync(join(cwd, 'node_modules'))).toBe(false);
        } else {
          expect(cwd).toBe(dir);
          expect(readFileSync(join(cwd, 'package.json'), 'utf8')).toBe(bytes);
        }
        throw new Error('npm failure');
      })).toThrow('npm failure');
      expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(bytes);
      expect(existsSync(staged)).toBe(!renamed);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('retains the source gitHead outside Git so a stable release retry can verify its source', () => {
    const dir = mkdtempSync(join(tmpdir(), 'publication-git-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
      git('init');
      git('-c', 'user.name=Release test', '-c', 'user.email=release@example.test', 'commit', '--allow-empty', '-m', 'source');
      const bytes = '{"name":"@wjarka/cezarion","version":"1.2.3"}\n';
      writeFileSync(join(dir, 'package.json'), bytes);
      const source = git('rev-parse', 'HEAD');
      const manifest = { name: '@hearsay-tools/squawk', version: '1.2.3' };
      withPublicationPackage(dir, manifest, cwd => {
        expect(JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).gitHead).toBe(source);
        expect(existsSync(join(cwd, '.git'))).toBe(false);
      });
      expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(bytes);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
