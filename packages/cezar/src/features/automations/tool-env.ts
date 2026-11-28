import { automationsEnabled } from './enabled.ts';

/** Key under which the automations feature binds its tool service on each project's `RunManager`. */
export const AUTOMATION_TOOL_SERVICE_KEY = 'automations';

export function automationsToolEnabled(env: NodeJS.ProcessEnv = process.env): boolean { return automationsEnabled(env); }
