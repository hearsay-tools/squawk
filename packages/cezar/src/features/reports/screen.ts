/**
 * Spike prototype A (hearsay-tools/squawk#5381): Reports screen described purely as data.
 * Zero React, zero browser JS, zero CSS shipped by the plugin.
 */
import type { CockpitScreenDefinition } from '@hearsay-tools/squawk/plugin';

export const reportsCockpitScreen: CockpitScreenDefinition = {
  id: 'reports',
  route: '/reports',
  kind: 'list-detail',
  header: {
    title: 'Reports',
    subtitle: 'Published HTML snapshots from tasks in this project.',
  },
  data: {
    listPath: '/reports',
    itemsField: 'reports',
    cursorField: 'nextCursor',
    cursorParam: 'before',
    search: {
      param: 'q',
      placeholder: 'Search reports or source tasks…',
      ariaLabel: 'Search reports',
      maxLength: 1000,
    },
    live: {
      topicPrefix: 'reports:project:',
      statePath: '/reports/state',
      pollIntervalMs: 5_000,
    },
  },
  row: {
    idField: 'id',
    keyTemplate: '{{runId}}\0{{groupKey}}',
    titleField: 'title',
    fallbackTitleField: 'name',
    secondaryTextField: 'taskTitle',
    secondaryLinkTemplate: '/tasks/{{runId}}',
    timestampField: 'createdAt',
    timestampPrefix: 'Published ',
    badge: {
      countField: 'versionCount',
      min: 2,
      suffix: 'versions',
    },
    icon: 'file-text',
  },
  detail: {
    kind: 'html-document',
    contentPathTemplate: '/runs/{{runId}}/artifacts/{{id}}',
    downloadPathTemplate: '/runs/{{runId}}/artifacts/{{id}}?download=1',
    openFullLabel: 'Open reader',
    taskLinkTemplate: '/tasks/{{runId}}/report/{{id}}',
  },
  empty: {
    title: 'No published reports yet',
    description: 'Publish an HTML snapshot with hsq artifact publish to list it here.',
    searchTitle: 'No matching reports',
    searchDescription: 'Try a different keyword or clear the search filter.',
    actionLabel: 'Start a task',
    actionTo: '/new',
  },
};
