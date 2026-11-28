import type { SquawkToolHandlers } from '../../ci-wait/controller.ts';
import type { AutomationToolService } from './tool-adapter.ts';
import { AUTOMATION_TOOL_SERVICE_KEY } from './tool-env.ts';
import { scheduleRefusal } from './tool-errors.ts';

export function automationSessionHandlers(
  host: { awaitToolService<T = unknown>(key: string, signal: AbortSignal): Promise<T | undefined> },
): Pick<SquawkToolHandlers, 'automation' | 'scheduleTask' | 'scheduledTasks'> {
  return {
    automation: async (request, signal) => {
      const tools = await host.awaitToolService<AutomationToolService>(AUTOMATION_TOOL_SERVICE_KEY, signal);
      return tools?.automation ? tools.automation(request, signal) : scheduleRefusal('unavailable');
    },
    // A schedule belongs to the project, not to this run: any session there may manage one.
    scheduleTask: async (request, signal) => {
      const tools = await host.awaitToolService<AutomationToolService>(AUTOMATION_TOOL_SERVICE_KEY, signal);
      return tools ? tools.scheduleTask(request) : scheduleRefusal('unavailable');
    },
    scheduledTasks: async (request, signal) => {
      const tools = await host.awaitToolService<AutomationToolService>(AUTOMATION_TOOL_SERVICE_KEY, signal);
      return tools ? tools.scheduledTasks(request) : scheduleRefusal('unavailable');
    },
  };
}
