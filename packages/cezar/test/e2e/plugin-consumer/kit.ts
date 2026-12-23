import { parseArgs } from 'node:util';
import { squawkCommand, z, type CockpitNewTaskOptionDefinition, type SquawkPlugin } from '@hearsay-tools/squawk/plugin';
import {
  EXIT, hasTaskSessionCredential, invalidResponse, refuse, request, resolveCockpit, resolveSessionCockpit, resolveTaskId,
  TaskCliError, workerParent, type Cockpit, type DiscoverOptions, type HttpResult,
} from '@hearsay-tools/squawk/plugin/cli';
import {
  cockpitNoteEventSchema, componentAssets, createProjectRoutes, jsonZodValidator, openTaskQuestion, paramZodValidator,
  projectPluginData, runIdParamSchema, setTaskOption, taskStatus, type CockpitNotePayload, type RunEvent,
} from '@hearsay-tools/squawk/plugin/feature';

/** A plugin that uses every entry of hearsay-tools/squawk#5744, as an author writes it. */
const option: CockpitNewTaskOptionDefinition = { id: 'kit-hooks', group: 'run', order: 10, describe: () => ({ kind: 'toggle', label: 'Call my hooks', defaultValue: false }) };
const hooks = z.array(z.object({ url: z.string(), token: z.string() }));
const change = z.object({ on: z.boolean() });
const taskAnswer = z.object({ command: z.string(), hooks: z.number(), on: z.boolean(), question: z.unknown().optional(), task: z.looseObject({ id: z.string() }) });

const translate = (event: RunEvent): CockpitNotePayload | null => {
  const note = { type: 'cockpit.note', seq: event.seq, ts: event.ts, text: String(event.text), tone: 'dim' };
  return cockpitNoteEventSchema.safeParse(note).success ? { text: note.text, tone: 'dim' } : null;
};

const answer = (result: HttpResult) => {
  if (result.status !== 200) refuse(result);
  const parsed = taskAnswer.safeParse(result.data);
  return parsed.success ? parsed.data : invalidResponse('kit');
};

async function command(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  try {
    const { values, positionals: [verb = '', address = ''] } = parseArgs({ args: argv, allowPositionals: true, options: { url: { type: 'string' }, repo: { type: 'string' } } });
    if (verb !== 'on' && verb !== 'off' && verb !== 'show') throw new TaskCliError(EXIT.usage, { code: 'invalid_input', error: `unknown verb ${verb}` });
    const discover: ((options: DiscoverOptions) => Promise<Cockpit>) | undefined = undefined;
    const cockpit = verb !== 'show' && hasTaskSessionCredential(env) ? resolveSessionCockpit(env) : await resolveCockpit(env, values, discover, 'name a cockpit');
    const id = await resolveTaskId(cockpit, address, 'steer');
    const run = await request(cockpit, `/runs/${id}`);
    if (run.status !== 200) refuse(run);
    const parent = workerParent(run.data as Parameters<typeof workerParent>[0]);
    if (parent) throw new TaskCliError(EXIT.refused, { code: 'worker', error: `use the task ${parent}` });
    const result = answer(await request(cockpit, `/kit/${id}`, verb === 'show' ? {} : { method: 'POST', body: { on: verb === 'on' } }));
    console.log(JSON.stringify(result));
    return EXIT.ok;
  } catch (error) {
    if (!(error instanceof TaskCliError)) throw error;
    console.log(JSON.stringify(error.body));
    return error.exitCode;
  }
}

const plugin: SquawkPlugin = api => {
  api.registerCockpitNewTaskOption(option);
  api.registerCockpitTranscriptEvent({ id: 'kit', eventTypes: ['kit.called'], createTranslator: () => translate });
  api.registerCockpitComponent({ id: 'kit', place: 'task-dialog', title: 'Kit', ...componentAssets(import.meta.url) });
  api.registerCliCommand({
    name: 'kit', usage: ['  hsq kit on|off|show <task>'], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => command,
  });
  api.registerHttpRoute({
    kind: 'bundle', id: 'kit', scope: 'project',
    createRoutes: () => {
      const describe = async (project: Parameters<typeof projectPluginData>[0], store: Parameters<typeof openTaskQuestion>[0], id: string) => {
        const run = store.getRun(id);
        if (!run) return undefined;
        const question = await openTaskQuestion(store, id);
        const saved = await projectPluginData(project, ['kitHooks', 'kitHook']).read();
        const { kitHook, kitHooks } = saved?.values ?? {};
        return {
          command: squawkCommand(), hooks: hooks.parse(kitHooks ?? (kitHook === undefined ? [] : [kitHook])).length,
          on: run.pluginOptions?.[option.id] === true, question, task: taskStatus(run, `/runs/${id}`, question),
        };
      };
      return createProjectRoutes()
        .get('/kit/:id', paramZodValidator(runIdParamSchema), async c => {
          const project = c.get('project');
          const answered = await describe(project, project.store, c.req.valid('param').id);
          return answered ? c.json(answered) : c.json({ error: 'no such task' }, 404);
        })
        .post('/kit/:id', paramZodValidator(runIdParamSchema), jsonZodValidator(change), async c => {
          const project = c.get('project');
          const { id } = c.req.valid('param');
          // The first change stores the list and deletes the old key.
          await projectPluginData(project, ['kitHooks', 'kitHook']).update(({ kitHook, kitHooks }) => (kitHook === undefined ? undefined : { kitHooks: kitHooks ?? [kitHook] }));
          const changed = setTaskOption(project.store, id, option, c.req.valid('json').on);
          if (!changed.ok) return c.json({ error: changed.error, code: changed.reason }, changed.reason === 'full' ? 409 : 404);
          return c.json(await describe(project, project.store, id));
        });
    },
  });
};
export default plugin;
