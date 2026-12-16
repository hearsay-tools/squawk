import { readFileSync, writeFileSync } from 'node:fs';

// Publish only the checked public surface. Use the same shipped declaration files as the
// plugin contract, not the web toolchain, workspace aliases or a second set of domain types.
const source = new URL('../../web/src/plugin-kit/public.d.ts', import.meta.url);
const declarations = readFileSync(source, 'utf8').replace(/'@hearsay-tools\/squawk\/plugin\/contract\/([\w-]+)'/g, "'./contract/$1.js'");
if (/@\/|@open-mercato\//.test(declarations)) throw new Error('Private cockpit type import');
writeFileSync(new URL('../dist/cockpit-kit.d.ts', import.meta.url), declarations);
