import type { RunnerDisplay } from '@hearsay-tools/squawk/plugin';

/** How the cockpit and server messages name the OMP runner (its `display` part). */
export const OMP_DISPLAY = {
  displayName: 'OMP',
  modelListName: 'OMP',
  modelIdScope: 'provider-spanning',
  pickerLabel: 'OMP',
  pickerDescription: 'Oh My Pi CLI (provider/model)',
  icon: 'bot',
  // Monochrome mark from https://omp.sh/favicon.svg
  logo: {
    viewBox: [8, 10, 49, 49],
    path: 'M10 14h45v9h-9v33h-9V23h-9v22h-9V23h-9z',
  },
  installHint: 'https://omp.sh',
  loginCommand: 'omp login',
} as const satisfies RunnerDisplay;
