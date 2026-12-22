import type { CockpitTaskBadgeDefinition, CockpitTaskRowLabelDefinition } from '@hearsay-tools/squawk/plugin';
import { destination, notifies, singleLine, summaryOf } from './new-task-option.ts';
import { destinations } from './routes.ts';

export const notifyingBadge: CockpitTaskBadgeDefinition = {
  id: 'notifying-status', order: 10,
  async describe(project, run) {
    if (!notifies(run)) return null;
    const targets = await destinations(project);
    const names = summaryOf(targets.map(target => target.name));
    const title = singleLine(targets.map(target => `${target.name}: ${destination(target.url)}`).join('; '), 320);
    return { icon: 'send', tone: 'success', label: singleLine(`Notifying ${names}`, 120), ...(title ? { title } : {}) };
  },
};

export const notifyMark: CockpitTaskRowLabelDefinition = {
  id: 'notify', order: 20,
  prepare: () => run => notifies(run) ? {
    text: 'Notifying the task webhook', icon: 'send', sidebarMark: true, sidebarOnly: true,
  } : null,
};
