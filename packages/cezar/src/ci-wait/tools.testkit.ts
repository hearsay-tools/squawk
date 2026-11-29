import '../built-in-wait-kinds.testkit.ts';
import { registerBuiltInTools, sealBuiltInTools } from '../built-in-tools.ts';

// Registers and seals the shipped core agent tools. A test that calls or lists the automations
// tools imports `features/automations/agent-tools.testkit.ts` first.
registerBuiltInTools();
sealBuiltInTools();
