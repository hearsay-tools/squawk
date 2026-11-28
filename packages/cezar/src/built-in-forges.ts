import { registerForge, sealForges } from './core/forge-registry.ts';
import { githubForge } from './server/forge/github-forge.ts';

/**
 * Temporary bridge (spec 2026-11-28-forge-plugin-seam, S1): registers the GitHub forge until
 * `features/github/` registers it through `SquawkPluginApi` (S5 deletes this module). Boot calls it
 * before any plugin loads, so GitHub is first in load order. A second call is a no-op.
 */
export function registerBuiltInForges(): void {
  registerForge(githubForge);
}

/** Seal after every built-in and plugin forge registered, at the boot boundary. */
export function sealBuiltInForges(): void {
  sealForges();
}
