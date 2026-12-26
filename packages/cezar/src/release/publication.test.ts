import { existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { withPublicationPackage } from './publication.ts';

describe('publication staging', () => {

  it('skips unshipped source and test trees for the known CLI manifest', () => {
    const dir = mkdtempSync(join(tmpdir(), 'publication-cli-'));
    try {
      const manifest = {
        name: '@hearsay-tools/squawk',
        version: '1.2.3',
        files: ['dist', 'web/dist', 'scripts', 'README.md'],
        bin: { hsq: 'dist/hsq.js' },
        exports: { '.': './dist/index.js', './package.json': './package.json' },
      };
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, name: '@wjarka/cezarion' }));
      writeFileSync(join(dir, 'LICENSE'), 'license');
      writeFileSync(join(dir, 'README.md'), 'readme');
      mkdirSync(join(dir, 'dist'), { recursive: true });
      writeFileSync(join(dir, 'dist', 'index.js'), 'built');
      mkdirSync(join(dir, 'web', 'dist'), { recursive: true });
      writeFileSync(join(dir, 'web', 'dist', 'index.html'), 'generated');
      mkdirSync(join(dir, 'scripts'), { recursive: true });
      writeFileSync(join(dir, 'scripts', 'fixture.mjs'), 'script');
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', 'index.ts'), 'source');
      mkdirSync(join(dir, 'test'), { recursive: true });
      writeFileSync(join(dir, 'test', 'index.test.ts'), 'test');
      withPublicationPackage(dir, manifest, cwd => {
        expect(existsSync(join(cwd, 'src'))).toBe(false);
        expect(existsSync(join(cwd, 'test'))).toBe(false);
        expect(readFileSync(join(cwd, 'LICENSE'), 'utf8')).toBe('license');
        expect(readFileSync(join(cwd, 'dist', 'index.js'), 'utf8')).toBe('built');
        expect(readFileSync(join(cwd, 'web', 'dist', 'index.html'), 'utf8')).toBe('generated');
        expect(readFileSync(join(cwd, 'scripts', 'fixture.mjs'), 'utf8')).toBe('script');
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.each([
    ['an unfamiliar files pattern', { files: ['dist', 'src'] }],
    ['a lifecycle script', { files: ['dist', 'web/dist', 'scripts', 'README.md'], scripts: { prepack: 'prepare' } }],
    ['an automatic entry point', { files: ['dist', 'web/dist', 'scripts', 'README.md'], main: './src/index.js' }],
  ])('falls back to the full copy for %s', (_reason, additions) => {
    const dir = mkdtempSync(join(tmpdir(), 'publication-fallback-'));
    try {
      const manifest = {
        name: '@hearsay-tools/squawk',
        version: '1.2.3',
        bin: { hsq: 'dist/hsq.js' },
        ...additions,
      };
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...manifest, name: '@wjarka/cezarion' }));
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', 'index.ts'), 'source');
      mkdirSync(join(dir, 'test'), { recursive: true });
      writeFileSync(join(dir, 'test', 'index.test.ts'), 'test');
      withPublicationPackage(dir, manifest, cwd => {
        expect(readFileSync(join(cwd, 'src', 'index.ts'), 'utf8')).toBe('source');
        expect(readFileSync(join(cwd, 'test', 'index.test.ts'), 'utf8')).toBe('test');
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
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
