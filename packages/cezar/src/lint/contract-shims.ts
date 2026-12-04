import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { contractModules } from './contract-root-import.ts';
import { repoRoot } from './source-rule.ts';

/**
 * Every runtime module in `packages/contract/src/` must have a matching one-line re-export shim in
 * `packages/api-client/src/contract/<name>.ts` (without a trailing semicolon) so browser imports
 * never touch the contract root (`AGENTS.md`). Enforcing this in `npm run lint` catches missing or
 * misformatted shims immediately instead of waiting for `contract-import-boundaries.test.ts`.
 */
export const expectedShimContent = (name: string): string =>
  `export * from '@open-mercato/cezar-contract/${name}'\n`;

export function checkContractShims(modules: readonly string[], shims: Readonly<Record<string, string>>): string[] {
  const problems: string[] = [];
  const expectedSet = new Set(modules);
  for (const name of modules) {
    const expected = expectedShimContent(name);
    const actual = shims[name];
    const path = `packages/api-client/src/contract/${name}.ts`;
    if (actual === undefined) {
      problems.push(`${path}:1 contract-shims: missing api-client shim for packages/contract/src/${name}.ts; create it containing exactly: ${expected.trim()} (no semicolon) (AGENTS.md)`);
    } else if (actual !== expected) {
      problems.push(`${path}:1 contract-shims: shim must contain exactly: ${expected.trim()} (no semicolon, trailing newline) (AGENTS.md)`);
    }
  }
  for (const name of Object.keys(shims).sort()) {
    if (!expectedSet.has(name)) {
      problems.push(`packages/api-client/src/contract/${name}.ts:1 contract-shims: orphan shim has no matching packages/contract/src/${name}.ts; delete it (AGENTS.md)`);
    }
  }
  return problems.sort();
}

export function contractShimProblems(root = repoRoot): string[] {
  const shimDir = join(root, 'packages/api-client/src/contract');
  const shims: Record<string, string> = {};
  if (existsSync(shimDir)) {
    for (const file of readdirSync(shimDir)) {
      if (file.endsWith('.ts')) shims[file.slice(0, -'.ts'.length)] = readFileSync(join(shimDir, file), 'utf8');
    }
  }
  return checkContractShims(contractModules(), shims);
}
