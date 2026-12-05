import { bootRuntime } from '../src/boot.ts';
import { installWindowsIdentityStore } from '../src/workspaces/windows-identity-store.ts';

// Boot the runtime at module load so prepareBenchmarkRuntime stays synchronous.
await bootRuntime();

/** Boot the process services used by benchmarks that open a run store. */
export function prepareBenchmarkRuntime(): void {
  // Workspace receipts and markers use the host's identity store (ADR 0032).
  installWindowsIdentityStore();
}
