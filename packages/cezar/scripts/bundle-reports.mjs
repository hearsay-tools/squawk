import { cpSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildReports } from '../../../plugins/reports/build.mjs';

const packageDist = resolve(import.meta.dirname, '../dist');

/** Build the standalone Reports package and ship a copy of its output as the bundled feature. */
export async function bundleReports(dist = packageDist) {
  const bundled = join(dist, 'features/reports');
  // Another output folder builds straight there: it can run beside a build that owns the package's own dist.
  if (dist !== packageDist) return buildReports(bundled);
  await buildReports();
  rmSync(bundled, { recursive: true, force: true });
  cpSync(resolve(import.meta.dirname, '../../../plugins/reports/dist'), bundled, { recursive: true });
}
