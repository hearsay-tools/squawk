import { forgesSealed, registerForge, sealForges } from './core/forge-registry.ts';
import { githubForge } from './features/github/index.ts';

// Registers the shipped forges (the bundled GitHub feature) and seals the forge registry, as boot.ts
// does. Import it before `core-registries.testkit.ts` in a test that needs a `github.com` project to
// have a forge.
if (!forgesSealed()) {
  registerForge(githubForge);
  sealForges();
}
