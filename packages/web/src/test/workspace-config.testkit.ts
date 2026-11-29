import type { WorkspaceConfigResponse } from '@open-mercato/cezar-api-client'

/** A whole `GET /api/v1/workspace/config` answer at the zero-config defaults. */
export const WORKSPACE_CONFIG: WorkspaceConfigResponse = {
  homeDir: '/home/piotr',
  agentDefaults: {},
  browseRoot: '~/',
  projectsDir: '~/cezar/projects',
  archiveOnMerge: null,
  effectiveArchiveOnMerge: false,
  archiveOnMergeSource: 'default',
  composerDefaults: {
    autonomous: null,
    worktree: null,
    inheritedAutonomous: 'source-dependent',
    inheritedWorktree: true,
  },
  resources: {
    maxParallel: 2,
    maxMonitoringSessions: 2,
    monitoringWakeIntervalMinutes: null,
    autoResumeOnUsageLimit: true,
    memoryLimitMb: null,
    worktreeRetentionDefault: 10,
  },
}
