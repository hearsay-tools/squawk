import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { admission } from './maintenance/admission.mjs';
import { baseline, currentStep, reconcile } from './maintenance/baseline.mjs';
import { declared, evidence } from './maintenance/cases.mjs';
import { coverage, requiredCases } from './maintenance/coverage.mjs';
import { routes } from './maintenance/routes.mjs';
import { sources } from './maintenance/source.mjs';

function proofs(read) {
  const required = requiredCases(read('.ai/specs/2027-01-01-cockpit-maintenance.md'));
  const missing = coverage(required, declared, evidence, read);
  const native = missing.filter(key => key.startsWith('native:')).length;
  return { summary: `${required.size} cases; missing ${missing.length - native} tests and ${native} native records`, missing };
}

export function check(argv, root = fileURLToPath(new URL('../', import.meta.url))) {
  const scope = argv[1];
  const read = path => readFileSync(join(root, path), 'utf8');
  const checks = { routes, admission, coverage: () => proofs(read) };
  if (argv.length !== 2 || argv[0] !== '--scope' || !Object.hasOwn(checks, scope)) {
    throw new Error('usage: node scripts/check-maintenance.mjs --scope routes|admission|coverage');
  }
  const ledger = JSON.parse(read('scripts/maintenance-gaps.json'));
  const { summary, missing } = checks[scope](sources(root));
  const report = reconcile(scope, currentStep, missing, baseline, ledger);
  return `${scope} at ${currentStep} (source only): ${summary}; ${report}`;
}

if (import.meta.main) {
  try {
    console.log(check(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message.slice(0, 4096));
    process.exitCode = 1;
  }
}
