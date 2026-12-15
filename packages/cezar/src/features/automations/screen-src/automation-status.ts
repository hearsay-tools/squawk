import { ARCHIVED_STATUS, type StatusPresentation } from '@hearsay-tools/squawk/cockpit-kit';
import type { OnceStatus } from '@hearsay-tools/squawk/plugin/contract/automations';

const ONCE_STATUS_PRESENTATION: Record<OnceStatus, StatusPresentation> = {
  waiting: { category: 'execution', label: 'Scheduled', tone: 'running', shape: 'ring', pulse: false },
  paused: { category: 'execution', label: 'Paused', tone: 'neutral', shape: 'filled', pulse: false },
  failed: { category: 'execution', label: 'Failed', tone: 'danger', shape: 'filled', pulse: false },
  missed: { category: 'attention', label: 'Missed', tone: 'pending', shape: 'filled', pulse: false },
  archived: ARCHIVED_STATUS,
};

export function automationStatusPresentation(automation: {
  enabled: boolean;
  schedule?: { type?: string } | undefined;
  onceStatus?: OnceStatus | undefined;
}): StatusPresentation {
  if (automation.schedule?.type === 'once') {
    const status = automation.onceStatus ?? (automation.enabled ? 'waiting' : 'paused');
    return ONCE_STATUS_PRESENTATION[status];
  }
  return automation.enabled
    ? { category: 'execution', label: 'Enabled', tone: 'success', shape: 'filled', pulse: false }
    : { category: 'execution', label: 'Paused', tone: 'neutral', shape: 'filled', pulse: false };
}
