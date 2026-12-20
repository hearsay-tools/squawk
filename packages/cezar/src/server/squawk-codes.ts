import type { TaskWaitHttpRequest } from '@open-mercato/cezar-contract/task-wait';
import { Hono } from 'hono';
import { runIdParamSchema } from '@open-mercato/cezar-contract/events';
import { parseSquawkCode } from '@open-mercato/cezar-contract/run-limits';
import { squawkResolveQuerySchema } from '@open-mercato/cezar-contract/run-requests';
import { squawkLookupRequestSchema, toRunSummary, type SquawkLookupResponse } from '@open-mercato/cezar-contract/runs';
import type { SessionProject } from '../core/session-controller.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';

type AddressProject = Pick<SessionProject, 'id' | 'store'>;

/** Leave unknown references to the usual missing-target and actor-scope checks. */
export function addressedRunId({ store }: AddressProject, ref: string): string {
  const code = parseSquawkCode(ref);
  return code === undefined ? ref : store.codes.resolveSquawkCode(code) ?? ref;
}

export function addressedWait(project: AddressProject, input: TaskWaitHttpRequest): TaskWaitHttpRequest | undefined {
  const ids = input.ids.map(id => addressedRunId(project, id));
  return new Set(ids).size === ids.length ? { ...input, ids } : undefined;
}

function lookupSquawkCodes({ store }: AddressProject, codes: string[]): SquawkLookupResponse {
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
      if (!project.store.getRun(id)) return c.json({ error: 'not found' }, 404);
      return c.json({ id });
    });
}
