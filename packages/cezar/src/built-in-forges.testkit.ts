import { forgesSealed } from './core/forge-registry.ts';
import { registerBuiltInForges, sealBuiltInForges } from './built-in-forges.ts';

// Registers the shipped forges (GitHub) and seals the forge registry, as boot.ts does. Import it
// before `core-registries.testkit.ts` in a test that needs a `github.com` project to have a forge.
if (!forgesSealed()) {
  registerBuiltInForges();
  sealBuiltInForges();
}
