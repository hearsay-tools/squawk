import { taskStageSchema, type TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'

const labels: Record<TaskStage, string> = { plan: 'Plan', build: 'Build', verify: 'Verify', deliver: 'Deliver' }
export const TASK_STAGES = taskStageSchema.options.map(stage => ({ stage, label: labels[stage] }))
