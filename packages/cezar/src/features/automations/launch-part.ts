import type { LaunchPartDefinition } from '@hearsay-tools/squawk/plugin';
import { automationsEnabled } from './enabled.ts';
import { automationCliCommand as automationCliName, automationsPrompt } from './prompts.ts';

/** Automations on AND a cockpit attached: the automations part of every session's system prompt. */
export const automationsLaunchPart: LaunchPartDefinition = {
  id: 'automations',
  order: 10,
  contribute: ({ cockpit }) => (cockpit && automationsEnabled() ? { prompt: automationsPrompt(automationCliName()) } : undefined),
};
