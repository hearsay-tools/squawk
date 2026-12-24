import type { SquawkToolHandlers } from '../../ci-wait/controller.ts';
import type { AgentToolSession } from '@hearsay-tools/squawk/plugin';
import type { AutomationToolService } from './tool-adapter.ts';
import { AUTOMATION_TOOL_SERVICE_KEY } from './tool-env.ts';
import { scheduleRefusal } from './tool-errors.ts';

type SessionHost = Pick<AgentToolSession, 'awaitToolService'> & { readonly run?: Pick<AgentToolSession['run'], 'read'> };

const STARTS_WORK = new Set(['create', 'update', 'enable']);

/** A definition holds no execution policy, so its tasks would run outside the caller's (ADR 0090). */
function policyRefusal(host: SessionHost, action: string) {
  if (!host.run?.read()?.executionPolicy || !STARTS_WORK.has(action)) return undefined;
  return scheduleRefusal('conflict', 'This task runs under an execution policy, so it cannot create, change or enable an automation or a schedule: their tasks would run without the policy. Ask the user to do it.');
}

export function automationSessionHandlers(host: SessionHost): Pick<SquawkToolHandlers, 'automation' | 'scheduleTask' | 'scheduledTasks'> {
  return {
    automation: async (request, signal) => {
      const refusal = policyRefusal(host, request.action);
      if (refusal) return refusal;
      const tools = await host.awaitToolService<AutomationToolService>(AUTOMATION_TOOL_SERVICE_KEY, signal);
      return tools?.automation ? tools.automation(request, signal) : scheduleRefusal('unavailable');
    },
    // A schedule belongs to the project, not to this run: any session there may manage one.
    scheduleTask: async (request, signal) => {
      const refusal = policyRefusal(host, 'create');
      if (refusal) return refusal;
      const tools = await host.awaitToolService<AutomationToolService>(AUTOMATION_TOOL_SERVICE_KEY, signal);
      return tools ? tools.scheduleTask(request) : scheduleRefusal('unavailable');
    },
    scheduledTasks: async (request, signal) => {
      const refusal = policyRefusal(host, request.action);
      if (refusal) return refusal;
      const tools = await host.awaitToolService<AutomationToolService>(AUTOMATION_TOOL_SERVICE_KEY, signal);
      return tools ? tools.scheduledTasks(request) : scheduleRefusal('unavailable');
    },
  };
}
