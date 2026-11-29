import { forgesSealed, registerForge, sealForges } from '../../core/forge-registry.ts';
import { githubForge } from './index.ts';

// Registers the shipped GitHub forge and seals the forge registry, as boot.ts does. Import it
// before `core-registries.testkit.ts` or `built-in-wait-kinds.testkit.ts` in a test that needs a
// `github.com` project or PR wait to use the GitHub forge.
if (!forgesSealed()) {
  registerForge(githubForge);
  sealForges();
}
