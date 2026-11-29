import './http-routes.testkit.ts';
import { startTestCockpit, type TestCockpit } from '../../task-cli/cockpit.testkit.ts';
import { AUTOMATIONS_STORE_STATE_KEY } from './automations-routes.ts';
import { AutomationStore } from './store.ts';

/** A test cockpit whose app serves the automations routes over the returned store. */
export interface AutomationsTestCockpit extends TestCockpit {
  automationStore: AutomationStore;
}

/** {@link startTestCockpit} with the bundled automations routes and an automations store. */
export async function startAutomationsTestCockpit(): Promise<AutomationsTestCockpit> {
  let automationStore: AutomationStore | undefined;
  const harness = await startTestCockpit(undefined, {
    bootProjectState: (dataDir) => {
      automationStore = AutomationStore.open(dataDir);
      return { [AUTOMATIONS_STORE_STATE_KEY]: automationStore };
    },
  });
  return { ...harness, automationStore: automationStore! };
}
