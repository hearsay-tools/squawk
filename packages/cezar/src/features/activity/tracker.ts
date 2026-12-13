import { ToolActivityTracker } from './tool-activity.ts';

let tracker: ToolActivityTracker | undefined;

/**
 * The ONE tool activity tracker of the process (live activity view): run ids are unique across
 * projects, and every server's activity reads every project's runs from it. Each served store
 * attaches when it opens; its close detaches it and drops its runs. It lives in memory only, so a
 * new process starts it empty.
 */
export function activityTracker(): ToolActivityTracker {
  tracker ??= new ToolActivityTracker();
  return tracker;
}
