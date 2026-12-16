import type { TaskWaitHttpRequest } from '@open-mercato/cezar-contract/task-wait';
import { Hono } from 'hono';
import { runIdParamSchema } from '@open-mercato/cezar-contract/events';
import type { ProjectApiEnv } from './server-types.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';
import { taskFailure } from './runs-routes-helpers.ts';
import { parseSquawkCode } from '@open-mercato/cezar-contract/run-limits';
import { squawkLookupRequestSchema, squawkResolveQuerySchema, toRunSummary, type SquawkLookupResponse, type SquawkOperation } from '@open-mercato/cezar-contract/runs';
import { isTaskActor, authorizeTaskAnswer, authorizeTaskContinue, authorizeTaskOperation } from '../core/task-actor-policy.ts';
import type { Caller } from '../core/session-credentials.ts';
import type { ProjectContext } from './project-context.ts';

type Project = Pick<ProjectContext, 'store' | 'id'>;

/** Leave unknown references to the usual missing-target and actor-scope checks. */
export function addressedRunId({ store }: Project, ref: string): string {
  const code = parseSquawkCode(ref);
  return code === undefined ? ref : store.codes.resolveSquawkCode(code) ?? ref;
}

export function addressedWait(project: Project, input: TaskWaitHttpRequest): TaskWaitHttpRequest | undefined {
  const ids = input.ids.map(id => addressedRunId(project, id));
  return new Set(ids).size === ids.length ? { ...input, ids } : undefined;
}

/** Resolving a code must not require inspect in addition to the requested operation. The
 * eventual write still authorizes the caller again against the current task state. */
function authorizeResolution(project: Project, caller: Caller, id: string, operation: SquawkOperation): void {
  const actor = project.store.getRun(caller.runId);
  const target = project.store.getRun(id);
  if (operation === 'continue') {
    authorizeTaskContinue(caller, actor, target, project.id, key => project.store.getRun(key));
  } else if (operation === 'answer') {
    authorizeTaskAnswer(caller, actor, target, project.id);
  } else {
    authorizeTaskOperation(caller, actor, target, project.id, operation);
  }
}

function lookupSquawkCodes({ store }: Project, codes: string[]): SquawkLookupResponse {
  const results: SquawkLookupResponse = [];
  for (const squawkCode of new Set(codes)) {
    const squawkCodeAssignedAt = store.codes.squawkCodeAssignedAt(squawkCode);
    if (!squawkCodeAssignedAt) continue;
    const id = store.codes.resolveSquawkCode(squawkCode);
    const run = id && store.getRun(id);
    if (run) results.push({ ...toRunSummary(run), squawkCode, squawkCodeAssignedAt });
    else if (!id) results.push({ squawkCode, squawkCodeAssignedAt, deleted: true });
  }
  return results;
}

export function createSquawkCodeRoutes() {
  return new Hono<ProjectApiEnv>()
    .post('/run-summaries/squawk', jsonZodValidator(squawkLookupRequestSchema), c =>
      c.json(lookupSquawkCodes(c.get('project'), c.req.valid('json').codes)))
    .post('/runs/:id/squawk', paramZodValidator(runIdParamSchema), c => {
      const { store } = c.get('project');
      const { id } = c.req.valid('param');
      if (!store.getRun(id)) return c.json({ error: 'not found' }, 404);
      return c.json({ squawkCode: store.codes.ensureSquawkCode(id) });
    })
    .get('/runs/:id/resolve', queryZodValidator(squawkResolveQuerySchema), c => {
      const project = c.get('project');
      const id = addressedRunId(project, c.req.param('id'));
      if (isTaskActor(c.get('actor'))) {
        try { authorizeResolution(project, c.get('caller')!, id, c.req.valid('query').operation); }
        catch (error) { return taskFailure(c, error); }
      }
      if (!project.store.getRun(id)) return c.json({ error: 'not found' }, 404);
      return c.json({ id });
    });
}
