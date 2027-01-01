import { spawnSync } from 'node:child_process';
import type { Home } from '../home/home.ts';

/** A synchronous process barrier. The caller cannot finish its crossing until the child
 * has actually attempted exclusion; no timing assumption about the launch or the probe. */
export function proveCrossing(home: Home, kind: 'task' | 'package' = 'task'): void {
  const source = `import { Home } from '${new URL('../home/home.ts', import.meta.url).href}';
    import { closeMaintenance, reopenMaintenance } from '${new URL('./maintenance-admission.ts', import.meta.url).href}';
    const home = Home.sandbox(process.argv[1]);
    try {
      const attempt = closeMaintenance(home, 4101, 'probe');
      reopenMaintenance(home, attempt);
      throw new Error('maintenance unexpectedly admitted');
    } catch (error) {
      if (error.message !== 'Maintenance blocked: ${kind} activity') throw error;
    }`;
  if (!home.rootOverride) throw new Error('Expected sandbox home');
  const probe = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', source, home.rootOverride], { timeout: 10000, encoding: 'utf8' });
  if (probe.status !== 0) throw new Error(probe.stderr, { cause: probe.error });
}
