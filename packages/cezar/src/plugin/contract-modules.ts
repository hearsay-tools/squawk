/** Public modules must export only values present in the inlined bundle. The build checks
 *  every name, including those used only by plugins outside this package. No source scan at boot. */
export const PLUGIN_CONTRACT = '@hearsay-tools/squawk/plugin/contract';
export const PURE_CONTRACT_MODULES: readonly string[] = ['attention-constants', 'project-limits', 'automation-constants', 'automation-schedule-math', 'reports-constants', 'zoned-time'];
const modules = [
  ...PURE_CONTRACT_MODULES,
  'active-provider', 'activity', 'agent-config', 'agent-input', 'agent-profiles', 'agent-tools', 'artifacts',
  'ask', 'attachments', 'attention', 'automation-requests', 'automation-schedule',
  'automation-storage', 'automation-tool', 'automations', 'card-attachments', 'cards', 'ci-wait', 'cockpit-items', 'config-requests',
  'control-locations', 'conversations', 'create-run-input', 'defined', 'delegation', 'discovery', 'effort',
  'events', 'github', 'github-requests', 'github-task-title', 'health', 'home-recovery', 'hosts', 'image-path', 'live',
  'live-coordination', 'live-limits', 'model-choices', 'own-lookup', 'pending-ask', 'permissions', 'preview',
  'project-signal', 'projects', 'provider-requests', 'pull-request-urls', 'query-requests',
  'queued-messages', 'reference-status', 'repo', 'repo-info', 'repo-requests', 'report-title', 'reports',
  'review-threads', 'run-git', 'run-labels', 'run-limits', 'run-predicates', 'run-requests', 'run-search', 'run-status', 'runner',
  'runner-install', 'runner-skills', 'runners', 'runs', 'scheduled-tasks', 'session-context', 'skills', 'spawn-grant',
  'task-options', 'task-report', 'task-result', 'task-wait', 'task-workspace', 'tool-display', 'ui-state-requests',
  'usage-limit-hold', 'version', 'wait-limits', 'wait-tools', 'waiting-on', 'waits', 'worker-outcome',
  'workflow-file', 'workflow-requests', 'workflows', 'workspace', 'workspace-events',
];

/** Exact matches only: never normalize or decode an untrusted subpath into an allowed one. */
export const CONTRACT_ENTRIES: ReadonlyMap<string, string> = new Map([
  [PLUGIN_CONTRACT, 'index'],
  ...modules.map(name => [`${PLUGIN_CONTRACT}/${name}`, name] as const),
]);
