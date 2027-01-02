import { basename } from 'node:path';

// Private fixtures use the same installation for every CLI and server, including
// both ends of a tunnel. Shared, host-plugin and variable-installation fixtures
// stay on the full build until they can make the same guarantee.
const groups = [
  [[], `agent-browser-tabs assistant-line-breaks assistant-reply-copy automations-absent
    chat-code-fence commit-list composer composer-defaults diff-scroll empty-states
    fixture-home-isolation good-css markdown-preview mobile-task-controls new-task-hierarchy
    new-task-picker-layout phone-composer phone-sheet-swipe plan-mode
    queued-stack removed-project-root repo-git-diff reports-webhooks-absent screenshot-element
    search-focus settings-monitoring skill-search-ranking station-bar task-thread-transcript worktree-setup`],
  [['reports'], 'reports html-report-cards html-report-reader artifact-project-links files-publication-link'],
  [['automations'], 'automations-disabled'],
  [['automations', 'github'], 'automations-github'],
  [['automations', 'workers', 'conversations', 'github'], 'completion-controls'],
  [['preview'], 'live-preview preview-agent-cdp preview-density preview-graphics preview-leak-detection'],
  // Global task lists query remote hosts even when the fixture has only local tasks.
  [['automations', 'hosts'], 'task-status-groups'],
  [['hosts'], 'phone-task-list-swipe multi-host-run-on multi-host-search-signals remote-settings-admin hangar'],
  [['activity', 'hosts'], 'multi-host-all-tasks'],
  [['hosts', 'preview'], 'multi-host-cockpit'],
  [['github'], 'new-task-panel'],
  [['hosts', 'github'], 'github-local-store'],
  [['activity', 'workers', 'conversations', 'github'], 'supervised-task-activity'],
  [['workers', 'conversations'], 'peer-conversation worker-conversation'],
  [['activity', 'workers', 'conversations', 'github', 'hosts'], 'activity'],
  [['workers', 'activity', 'hosts'], 'worker-relationships'],
  [['activity'], 'agents-dock progressive-history server-connection session-footer sidebar-limits task-thread-layout'],
  [['pull-requests'], 'review-gate stored-diff'],
  [['pull-requests', 'activity'], 'task-github-items sidebar-reference-status'],
  [['pull-requests', 'hosts'], 'task-pr-collection'],
  [['pull-requests', 'activity', 'hosts'], 'standing-pr-watch'],
  [['pull-requests', 'preview'], 'task-changes task-files task-tab-row-fold'],
  [['pull-requests', 'automations'], 'github-sidebar'],
  [['pull-requests', 'automations', 'hosts'], 'task-views-layout'],
  [['pull-requests', 'reports'], 'new-task'],
  [['reports'], 'phone-shell-gestures'],
  [['github', 'preview'], 'git-sidebar'],
  [['activity', 'workers'], 'pending-question'],
  [['activity', 'preview'], 'task-thread-session'],
  [null, `activity-preview-absent agents-settings-mobile automations cockpit-items command-palette
    completion-strip component-places create-project desktop-shell embedded-cockpit-places github-core
    github-layout github-paging github-pr-review github-states home-recovery index-workload
    ios-sweep issue-linked-tasks mobile-projects mobile-tab-bar multi-question-cards needs-you-page
    no-boot-project page-headings page-shell phone-ask-card plugin-changes plugin-marketplace plugin-screens project-order
    project-rail project-sidebar question-tab quick-list remote-host-gateway-documents
    remote-plugin-screens repo-git reports-host-plugin reports-workload run-header-ci-wait
    selection-states settings-agent-config settings-agent-defaults settings-appearance
    settings-resources settings-session-context settings-sidebar settings-skills
    settings-task-archiving sidebar-project-header smoke supervisor-cards tab-coordination
    task-actions task-header-phone task-list-virtualization task-list-workload task-side-pane
    thread-scroll tools-menu touch-targets update-guidance visible-transitions workers-conversations-absent
    workflows`],
];

// Browser scenarios exercising PR waits/cards need a registered forge. Keep
// optional interactions (such as GitHub polls in Automations) explicit above.
const dependencies = { 'pull-requests': ['github'] };
export const declarations = Object.create(null);
for (const [plugins, names] of groups) {
  for (const name of names.split(/\s+/)) {
    const spec = `${name}.e2e.ts`;
    if (spec in declarations) throw new Error(`Duplicate browser declaration: ${spec}`);
    declarations[spec] = plugins;
  }
}

export function resolvePlugins(file) {
  const plugins = typeof file === 'string' && declarations[basename(file)];
  if (!plugins) return null;
  const result = new Set(plugins);
  for (const id of result) for (const dep of dependencies[id] ?? []) result.add(dep);
  return [...result].sort();
}

export function selection(files) {
  const sets = files.map(resolvePlugins);
  if (!sets.length || sets.includes(null)) return 'default';
  return [...new Set(sets.flat())].sort().join(',') || 'core';
}

export function verifyPlugins(expected, { loaded, failed }, runners) {
  const actual = loaded.map(plugin => plugin.name).sort();
  const wanted = [...runners, ...expected].sort();
  if (failed.length || loaded.some(plugin => plugin.source !== 'bundled') || JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new Error(`Wrong browser installation: expected bundled [${wanted}], loaded [${actual}], failed ${failed.length}`);
  }
}

export const installation = plugins => plugins === null ? 'default' : plugins.join(',') || 'core';

if (import.meta.main) console.log(selection(process.argv.slice(2)));
