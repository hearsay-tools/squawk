import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Publish only the checked public surface. Use the same shipped declaration files as the
// plugin contract, not the web toolchain, workspace aliases or a second set of domain types.
const kit = resolve(import.meta.dirname, '../../web/src/plugin-kit');
const out = resolve(process.argv[2] ?? resolve(import.meta.dirname, '../dist'));
for (const [source, target] of [['public.d.ts', 'cockpit-kit.d.ts'], ['test-public.d.ts', 'cockpit-kit-test.d.ts']]) {
  const declarations = readFileSync(resolve(kit, source), 'utf8').replace(/'@hearsay-tools\/squawk\/plugin\/contract\/([\w-]+)'/g, "'./contract/$1.js'");
  if (/@\/|@open-mercato\//.test(declarations)) throw new Error('Private cockpit type import');
  writeFileSync(resolve(out, target), declarations);
}
