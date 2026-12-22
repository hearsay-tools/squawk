import type { CockpitNewTaskOptionDefinition } from '@hearsay-tools/squawk/plugin';
import { destinations, NO_WEBHOOK_ERROR } from './routes.ts';

export function destination(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.host + parsed.pathname.replace(/\/$/, '');
  } catch { return ''; }
}

export function singleLine(text: string, limit: number) {
  return [...text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')].slice(0, limit).join('').trim();
}

export function summaryOf(names: string[]) {
  return names.length <= 2 ? names.join(' and ')
    : `${names[0]}, ${names[1]} and ${names.length === 3 ? names[2] : `${names.length - 2} more`}`;
}

/** The task option that turns deliveries on for a task. A saved task keeps it in `pluginOptions`. */
export const WEBHOOKS_OPTION = 'webhooks';

export function notifies(run: { readonly pluginOptions?: Readonly<Record<string, boolean>> | undefined }): boolean {
  return run.pluginOptions?.[WEBHOOKS_OPTION] === true;
}

export const notifyOption: CockpitNewTaskOptionDefinition = {
  id: WEBHOOKS_OPTION, group: 'run', order: 10,
  async describe(project) {
    const targets = await destinations(project);
    if (!targets.length) return null;
    const summary = summaryOf(targets.map(target => target.name));
    const details = `${summary} (${targets.map(target => destination(target.url)).join(', ')})`;
    return {
      kind: 'toggle', defaultValue: false, label: 'Notify webhook', hint: 'Send status changes',
      slot: 'notify-webhook-toggle', hintSlot: 'notify-webhook-subtitle',
      title: singleLine(`Turn on to send this task's status changes to ${details}`, 320),
      titleOn: singleLine(`Status changes go to ${details}`, 320),
    };
  },
  async validate(project, value) {
    if (value && !(await destinations(project)).length) return { error: NO_WEBHOOK_ERROR };
    return undefined;
  },
};
