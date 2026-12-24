/** Compiles only when each of these stable entries declares exactly the names that ADR 0087, ADR 0088 and ADR 0091 list. */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const serverKit: Exact<keyof typeof import('@hearsay-tools/squawk/plugin/test'), 'createPluginTestHost' | 'startPluginTestCockpit'> = true;
export const browserKit: Exact<
  keyof typeof import('@hearsay-tools/squawk/cockpit-kit/test'),
  'renderWithCockpitKit' | 'seedCockpitTestState' | 'SettingsDraftScope' | 'cssRules' | 'hasUnsentInput' | 'trackTyping'
> = true;
export const cliKit: Exact<
  keyof typeof import('@hearsay-tools/squawk/plugin/cli'),
  'EXIT' | 'TaskCliError' | 'hasTaskSessionCredential' | 'invalidResponse' | 'refuse' | 'request' | 'resolveCockpit'
  | 'resolveSessionCockpit' | 'resolveTaskId' | 'workerParent'
> = true;
