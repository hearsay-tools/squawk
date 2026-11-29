// The `pr` wait kind reads each PR through the forge its URL names (hearsay-tools/squawk#4474), so
// a test with the shipped wait kinds also has the shipped forges, as boot.ts registers them.
import './built-in-forges.testkit.ts';
import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from './built-in-wait-kinds.ts';
registerBuiltInWaitKinds();
sealBuiltInWaitKinds();
