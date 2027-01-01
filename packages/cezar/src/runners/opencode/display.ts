import type { RunnerDisplay } from '@hearsay-tools/squawk/plugin';

/** How the cockpit and server messages name the OpenCode runner (its `display` part). */
export const OPENCODE_DISPLAY = {
  displayName: 'OpenCode',
  modelListName: 'OpenCode',
  modelIdScope: 'provider-spanning',
  pickerLabel: 'opencode',
  pickerDescription: 'OpenCode (serve)',
  icon: 'bot',
  // Monochrome mark from https://opencode.ai/favicon.svg
  logo: {
    viewBox: [96, 96, 320, 320],
    path: 'M384 416H128V96H384V416ZM320 160H192V352H320V160Z',
  },
  installHint: 'https://opencode.ai',
  loginCommand: 'opencode auth login',
} as const satisfies RunnerDisplay;
