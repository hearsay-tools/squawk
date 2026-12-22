/** Compiles only when each stable test entry declares exactly the names ADR 0087 lists. */
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

export const serverKit: Exact<keyof typeof import('@hearsay-tools/squawk/plugin/test'), 'createPluginTestHost'> = true;
export const browserKit: Exact<
  keyof typeof import('@hearsay-tools/squawk/cockpit-kit/test'),
  'renderWithCockpitKit' | 'seedCockpitTestState' | 'SettingsDraftScope' | 'cssRules'
> = true;
