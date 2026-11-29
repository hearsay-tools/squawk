import { registerBuiltInCliCommands } from '../../built-in-cli-commands.ts';
import { registerBuiltInRunSlots } from '../../built-in-run-slots.ts';
import { registerCliCommand } from '../../core/cli-registry.ts';
import { registerLaunchPart } from '../../core/launch-registry.ts';
import { registerRunSlots } from '../../runs/removal-slots.ts';
import { jobCliCommand, jobsLaunchPart } from './index.ts';
import { jobsDeletionGate } from './removal-slot.ts';

// Registers what the bundled jobs feature adds, as its setup does: `hsq job`, the deletion gate
// and the "Long commands" launch part. The built-in commands and removal slots go first, as boot
// registers them before the bundled features. Import it before the testkits that seal those
// registries (`cli-boot.testkit.ts`, `built-in-launch-parts.testkit.ts`,
// `built-in-run-slots.testkit.ts`) in a test that needs the jobs feature.
registerBuiltInCliCommands();
registerCliCommand(jobCliCommand);
registerBuiltInRunSlots();
registerRunSlots({ gates: [jobsDeletionGate] });
registerLaunchPart(jobsLaunchPart);
