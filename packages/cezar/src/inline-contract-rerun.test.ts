import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';

function fixture(source: string) {
  const dist = mkdtempSync(join(tmpdir(), 'hsq-inline-rerun-'));
  onTestFinished(() => rmSync(dist, { recursive: true, force: true }));
  const app = join(dist, 'app.js');
  writeFileSync(app, source);
  const inline = () => execFileSync(process.execPath, [join(import.meta.dirname, '../scripts/inline-contract.mjs'), dist]);
  return { dist, app, inline };
}

it('keeps the bundle when a second pass sees only the rewritten import', () => {
  const { dist, app, inline } = fixture("import '@open-mercato/cezar-contract';");
  inline();
  const rewritten = "import './contract/index.js';";
  expect(readFileSync(app, 'utf8')).toBe(rewritten);
  const bundle = join(dist, 'contract/index.js');
  expect(existsSync(bundle)).toBe(true);

  inline();
  expect(readFileSync(app, 'utf8')).toBe(rewritten);
  expect(existsSync(bundle), 'second pass removed the bundle').toBe(true);
  expect(createRequire(app).resolve('./contract/index.js')).toBe(realpathSync(bundle));
});

it('leaves a clean dist without contract imports unbundled', () => {
  const { dist, inline } = fixture('export {};');
  inline();
  expect(existsSync(join(dist, 'contract'))).toBe(false);
});
