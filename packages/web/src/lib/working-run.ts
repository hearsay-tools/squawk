import type { ActivityRun } from '@open-mercato/cezar-api-client/contract/activity'
import { needsPerson } from '@open-mercato/cezar-api-client/contract/project-signal'
import { isLiveStatus, isOpenWorkerStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'

export { isWorkingRoot, needsPerson, workingRoots } from '@open-mercato/cezar-api-client/contract/project-signal'

/** The same rule for a root in the Activity snapshot, which carries its workers. */
export function isActivityWorkingRoot(task: ActivityRun): boolean {
  return (isLiveStatus(task.status) || task.workers.some((worker) => isOpenWorkerStatus(worker.status))) && !needsPerson(task)
}
