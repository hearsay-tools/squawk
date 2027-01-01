import type { RunnerDisplay } from '@hearsay-tools/squawk/plugin';

/** How the cockpit and server messages name the Pi runner (its `display` part). */
export const PI_DISPLAY = {
  displayName: 'Pi',
  modelListName: 'Pi',
  modelIdScope: 'provider-spanning',
  pickerLabel: 'pi',
  pickerDescription: 'pi CLI (provider/model)',
  icon: 'bot',
  // Monochrome mark from https://pi.dev/favicon.svg
  logo: {
    viewBox: [-32, -32, 624, 624],
    path: 'M420 280H280V140H0V0H420V280Z M560 560H420V280H560V560Z M140 560H0V140H140V280H280V420H140V560Z',
  },
  installHint: 'https://github.com/badlogic/pi-mono',
  loginCommand: 'pi /login',
  accountFolderExample: '~/.pi-second/agent',
} as const satisfies RunnerDisplay;
