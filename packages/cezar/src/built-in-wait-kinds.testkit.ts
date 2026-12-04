import './built-in-completion-obligations.testkit.ts';
import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from './built-in-wait-kinds.ts';

registerBuiltInWaitKinds();
sealBuiltInWaitKinds();
