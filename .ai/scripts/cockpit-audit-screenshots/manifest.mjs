// Screenshot catalog and pure helpers for automated Squawk cockpit UI audits.
// Slots 01-43 preserve exact historical filenames for cross-commit comparison;
// slots 44-70 expand mobile (390x844) coverage across every cockpit page group.

export const VIEWPORTS = Object.freeze({
  desktop: Object.freeze({ label: '1440x900', width: 1440, height: 900, scale: 2 }),
  mobile: Object.freeze({ label: '390x844', width: 390, height: 844, scale: 2 }),
});

export const PROJECT_IDS = Object.freeze({
  primary: 'acme-api',
  secondary: 'acme-web',
});

export const RUN_IDS = Object.freeze({
  waiting: '11111111-1111-4111-8111-111111111111',
  review: '22222222-2222-4222-8222-222222222222',
  parent: '33333333-3333-4333-8333-333333333333',
  worker: '44444444-4444-4444-8444-444444444444',
  done: '55555555-5555-4555-8555-555555555555',
  webReview: '66666666-6666-4666-8666-666666666666',
  webWaiting: '77777777-7777-4777-8777-777777777777',
});

const P = `/p/${PROJECT_IDS.primary}`;

function shot(index, slug, route, pageGroup, theme, viewportKey, description, action) {
  const num = String(index).padStart(2, '0');
  const viewport = VIEWPORTS[viewportKey];
  return Object.freeze({
    id: `${num}-${slug}`,
    file: `screenshots/${num}-${slug}.png`,
    route,
    pageGroup,
    theme,
    viewportKey,
    viewport: viewport.label,
    description,
    ...(action ? { action } : {}),
  });
}

export const SHOTS = Object.freeze([
  // --- Desktop Dark (01-32): full cockpit surface ---
  shot(1, 'tasks-overview-dark', `${P}/finished`, 'tasks', 'dark', 'desktop', 'Project finished tasks (acme-api) in dark theme'),
  shot(2, 'global-tasks-dark', '/finished', 'tasks', 'dark', 'desktop', 'Global multi-project finished tasks list in dark theme'),
  shot(3, 'new-task-dark', `${P}/new`, 'new-task', 'dark', 'desktop', 'New task composer in dark theme'),
  shot(4, 'task-thread-waiting-dark', `${P}/tasks/${RUN_IDS.waiting}`, 'task-detail', 'dark', 'desktop', 'Waiting task thread with rich transcript and pending human question in dark theme'),
  shot(5, 'task-thread-review-dark', `${P}/tasks/${RUN_IDS.review}`, 'task-detail', 'dark', 'desktop', 'Review task thread with completed workflow steps in dark theme'),
  shot(6, 'task-changes-dark', `${P}/tasks/${RUN_IDS.review}/changes`, 'task-git', 'dark', 'desktop', 'Review task changes diff view in dark theme'),
  shot(7, 'task-files-dark', `${P}/tasks/${RUN_IDS.review}/files?path=src/auth/token-rotation.ts`, 'task-git', 'dark', 'desktop', 'Review task file browser with TypeScript source open in dark theme'),
  shot(8, 'task-commits-dark', `${P}/tasks/${RUN_IDS.review}/commits`, 'task-git', 'dark', 'desktop', 'Review task commits list in dark theme'),
  shot(9, 'activity-project-dark', `${P}/working`, 'activity', 'dark', 'desktop', 'Project live working view (acme-api) in dark theme'),
  shot(10, 'activity-global-dark', '/working', 'activity', 'dark', 'desktop', 'Global live working view across acme-api and acme-web in dark theme'),
  shot(11, 'git-main-dark', `${P}/git`, 'repo-git', 'dark', 'desktop', 'Repository Git main branch history in dark theme'),
  shot(12, 'git-branches-dark', `${P}/git/branches`, 'repo-git', 'dark', 'desktop', 'Repository Git branches list in dark theme'),
  shot(13, 'git-changes-dark', `${P}/git/changes`, 'repo-git', 'dark', 'desktop', 'Repository uncommitted working tree changes in dark theme'),
  shot(14, 'git-not-landed-dark', `${P}/git/not-landed`, 'repo-git', 'dark', 'desktop', 'Repository not-landed task branches in dark theme'),
  shot(15, 'github-dark', `${P}/github`, 'github', 'dark', 'desktop', 'GitHub issues and PRs list in dark theme'),
  shot(16, 'automations-list-dark', `${P}/automations`, 'automations', 'dark', 'desktop', 'Project automations list in dark theme'),
  shot(17, 'automations-new-dark', `${P}/automations/new`, 'automations', 'dark', 'desktop', 'New automation editor in dark theme'),
  shot(18, 'skills-dark', `${P}/skills`, 'skills', 'dark', 'desktop', 'Runner and project skills inventory in dark theme'),
  shot(19, 'workflows-dark', `${P}/workflows/feature-delivery`, 'workflows', 'dark', 'desktop', 'Workflow builder loaded with feature-delivery in dark theme'),
  shot(20, 'reports-dark', `${P}/reports`, 'reports', 'dark', 'desktop', 'Published HTML reports gallery in dark theme'),
  shot(21, 'workspace-tools-dark', '/tools', 'tools', 'dark', 'desktop', 'Workspace tools directory in dark theme'),
  shot(22, 'settings-proj-agent-defaults-dark', `${P}/settings/agent-defaults`, 'settings-project', 'dark', 'desktop', 'Project settings: agent defaults in dark theme'),
  shot(23, 'settings-proj-agent-config-dark', `${P}/settings/agent-config`, 'settings-project', 'dark', 'desktop', 'Project settings: agent config files in dark theme'),
  shot(24, 'settings-proj-worktrees-dark', `${P}/settings/worktrees`, 'settings-project', 'dark', 'desktop', 'Project settings: worktrees in dark theme'),
  shot(25, 'settings-proj-templates-dark', `${P}/settings/prompt-templates`, 'settings-project', 'dark', 'desktop', 'Project settings: prompt templates in dark theme'),
  shot(26, 'settings-global-appearance-dark', '/settings/global/appearance', 'settings-global', 'dark', 'desktop', 'Global settings: appearance in dark theme'),
  shot(27, 'settings-global-agents-dark', '/settings/global/agents', 'settings-global', 'dark', 'desktop', 'Global settings: agents and accounts in dark theme'),
  shot(28, 'settings-global-resources-dark', '/settings/global/resources', 'settings-global', 'dark', 'desktop', 'Global settings: resources in dark theme'),
  shot(29, 'settings-global-projects-dark', '/settings/global/projects', 'settings-global', 'dark', 'desktop', 'Global settings: registered projects in dark theme'),
  shot(30, 'settings-global-preferences-dark', '/settings/global/preferences', 'settings-global', 'dark', 'desktop', 'Global settings: preferences in dark theme'),
  shot(31, 'github-issue-detail-dark', `${P}/github/issues/1`, 'github', 'dark', 'desktop', 'GitHub issue 1 full detail view with comments in dark theme'),
  shot(32, 'not-found-dark', `${P}/does-not-exist`, 'error', 'dark', 'desktop', '404 Not Found route in dark theme'),

  // --- Desktop Light (33-38): theme parity check ---
  shot(33, 'tasks-overview-light', `${P}/finished`, 'tasks', 'light', 'desktop', 'Project finished tasks (acme-api) in light theme'),
  shot(34, 'new-task-light', `${P}/new`, 'new-task', 'light', 'desktop', 'New task composer in light theme'),
  shot(35, 'task-thread-waiting-light', `${P}/tasks/${RUN_IDS.waiting}`, 'task-detail', 'light', 'desktop', 'Waiting task thread with pending human question in light theme'),
  shot(36, 'task-changes-light', `${P}/tasks/${RUN_IDS.review}/changes`, 'task-git', 'light', 'desktop', 'Review task changes diff view in light theme'),
  shot(37, 'workflows-light', `${P}/workflows/feature-delivery`, 'workflows', 'light', 'desktop', 'Workflow builder loaded with feature-delivery in light theme'),
  shot(38, 'settings-global-agents-light', '/settings/global/agents', 'settings-global', 'light', 'desktop', 'Global settings: agents and accounts in light theme'),

  // --- Mobile Dark Core (39-43): preserved baseline slots ---
  shot(39, 'tasks-overview-mobile', `${P}/finished`, 'tasks', 'dark', 'mobile', 'Project finished tasks (acme-api) on mobile dark'),
  shot(40, 'new-task-mobile', `${P}/new`, 'new-task', 'dark', 'mobile', 'New task composer on mobile dark'),
  shot(41, 'task-thread-waiting-mobile', `${P}/tasks/${RUN_IDS.waiting}`, 'task-detail', 'dark', 'mobile', 'Waiting task thread with pending question on mobile dark'),
  shot(42, 'task-changes-mobile', `${P}/tasks/${RUN_IDS.review}/changes`, 'task-git', 'dark', 'mobile', 'Review task changes diff view on mobile dark'),
  shot(43, 'settings-global-appearance-mobile', '/settings/global/appearance', 'settings-global', 'dark', 'mobile', 'Global settings: appearance on mobile dark'),

  // --- Mobile Dark Expanded (44-68): every major cockpit page group ---
  shot(44, 'global-tasks-mobile', '/finished', 'tasks', 'dark', 'mobile', 'Global multi-project finished tasks list on mobile dark'),
  shot(45, 'task-thread-review-mobile', `${P}/tasks/${RUN_IDS.review}`, 'task-detail', 'dark', 'mobile', 'Review task thread with completed workflow steps on mobile dark'),
  shot(46, 'task-question-mobile', `${P}/tasks/${RUN_IDS.waiting}/question`, 'task-detail', 'dark', 'mobile', 'Task Question tab with pending human ask on mobile dark'),
  shot(47, 'task-activity-mobile', `${P}/tasks/${RUN_IDS.parent}/overview`, 'task-detail', 'dark', 'mobile', 'Task Overview tab showing parent and worker activity on mobile dark'),
  shot(48, 'task-files-mobile', `${P}/tasks/${RUN_IDS.review}/files?path=src/auth/token-rotation.ts`, 'task-git', 'dark', 'mobile', 'Review task file browser on mobile dark'),
  shot(49, 'task-commits-mobile', `${P}/tasks/${RUN_IDS.review}/commits`, 'task-git', 'dark', 'mobile', 'Review task commits list on mobile dark'),
  shot(50, 'activity-project-mobile', `${P}/working`, 'activity', 'dark', 'mobile', 'Project live working view on mobile dark'),
  shot(51, 'activity-global-mobile', '/working', 'activity', 'dark', 'mobile', 'Global live working view across projects on mobile dark'),
  shot(52, 'git-main-mobile', `${P}/git`, 'repo-git', 'dark', 'mobile', 'Repository Git main branch history on mobile dark'),
  shot(53, 'git-branches-mobile', `${P}/git/branches`, 'repo-git', 'dark', 'mobile', 'Repository Git branches list on mobile dark'),
  shot(54, 'git-changes-mobile', `${P}/git/changes`, 'repo-git', 'dark', 'mobile', 'Repository uncommitted working tree changes on mobile dark'),
  shot(55, 'git-not-landed-mobile', `${P}/git/not-landed`, 'repo-git', 'dark', 'mobile', 'Repository not-landed task branches on mobile dark'),
  shot(56, 'github-mobile', `${P}/github`, 'github', 'dark', 'mobile', 'GitHub issues and PRs list on mobile dark'),
  shot(57, 'github-issue-detail-mobile', `${P}/github/issues/1`, 'github', 'dark', 'mobile', 'GitHub issue 1 full detail view with comments on mobile dark'),
  shot(58, 'automations-list-mobile', `${P}/automations`, 'automations', 'dark', 'mobile', 'Project automations list on mobile dark'),
  shot(59, 'automations-new-mobile', `${P}/automations/new`, 'automations', 'dark', 'mobile', 'New automation editor on mobile dark'),
  shot(60, 'skills-mobile', `${P}/skills`, 'skills', 'dark', 'mobile', 'Runner and project skills inventory on mobile dark'),
  shot(61, 'workflows-mobile', `${P}/workflows/feature-delivery`, 'workflows', 'dark', 'mobile', 'Workflow builder loaded with feature-delivery on mobile dark'),
  shot(62, 'reports-mobile', `${P}/reports`, 'reports', 'dark', 'mobile', 'Published HTML reports gallery on mobile dark'),
  shot(63, 'workspace-tools-mobile', '/tools', 'tools', 'dark', 'mobile', 'Workspace tools directory on mobile dark'),
  shot(64, 'settings-proj-agent-defaults-mobile', `${P}/settings/agent-defaults`, 'settings-project', 'dark', 'mobile', 'Project settings: agent defaults on mobile dark'),
  shot(65, 'settings-proj-agent-config-mobile', `${P}/settings/agent-config`, 'settings-project', 'dark', 'mobile', 'Project settings: agent config files on mobile dark'),
  shot(66, 'settings-global-agents-mobile', '/settings/global/agents', 'settings-global', 'dark', 'mobile', 'Global settings: agents and accounts on mobile dark'),
  shot(67, 'settings-global-projects-mobile', '/settings/global/projects', 'settings-global', 'dark', 'mobile', 'Global settings: registered projects on mobile dark'),
  shot(68, 'not-found-mobile', `${P}/does-not-exist`, 'error', 'dark', 'mobile', '404 Not Found route on mobile dark'),

  // --- Mobile Light Parity (69-70) ---
  shot(69, 'tasks-overview-mobile-light', `${P}/`, 'tasks', 'light', 'mobile', 'Project tasks overview (acme-api) on mobile light'),
  shot(70, 'task-thread-waiting-mobile-light', `${P}/tasks/${RUN_IDS.waiting}`, 'task-detail', 'light', 'mobile', 'Waiting task thread with pending question on mobile light'),

  // --- Inter-Task Messages in Transcript (71-73) ---
  shot(71, 'task-thread-messages-dark', `${P}/tasks/${RUN_IDS.parent}`, 'task-detail', 'dark', 'desktop', 'Parent task thread with outbound/inbound worker and peer conversation cards in dark theme'),
  shot(72, 'task-thread-messages-light', `${P}/tasks/${RUN_IDS.parent}`, 'task-detail', 'light', 'desktop', 'Parent task thread with outbound/inbound worker and peer conversation cards in light theme'),
  shot(73, 'task-thread-messages-mobile', `${P}/tasks/${RUN_IDS.parent}`, 'task-detail', 'dark', 'mobile', 'Parent task thread with outbound/inbound worker and peer conversation cards on mobile dark'),
]);

export const PAGE_GROUPS = Object.freeze([...new Set(SHOTS.map((entry) => entry.pageGroup))]);

/** Filter SHOTS by optional CLI criteria. */
export function filterShots(shots, { only = [], viewport, theme, group } = {}) {
  return shots.filter((entry) => {
    if (viewport && entry.viewportKey !== viewport) return false;
    if (theme && entry.theme !== theme) return false;
    if (group && entry.pageGroup !== group) return false;
    if (only.length > 0) {
      const haystack = `${entry.id} ${entry.file} ${entry.route} ${entry.pageGroup}`.toLowerCase();
      if (!only.some((needle) => haystack.includes(needle.toLowerCase()))) return false;
    }
    return true;
  });
}

/** Build the serialized manifest.json payload from captured shot entries. */
export function buildManifest({ generatedAt, commit, entries }) {
  const desktopCount = entries.filter((entry) => entry.viewport === VIEWPORTS.desktop.label).length;
  const mobileCount = entries.filter((entry) => entry.viewport === VIEWPORTS.mobile.label).length;
  return {
    generatedAt,
    commit,
    count: entries.length,
    desktopCount,
    mobileCount,
    screenshots: entries.map(({ file, route, pageGroup, theme, viewport, description, bytes }) => ({
      file,
      route,
      pageGroup,
      theme,
      viewport,
      description,
      bytes,
    })),
  };
}
