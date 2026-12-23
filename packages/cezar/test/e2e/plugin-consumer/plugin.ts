import { z, type SquawkPlugin } from '@hearsay-tools/squawk/plugin';
import { artifactIndex, createProjectRoutes } from '@hearsay-tools/squawk/plugin/feature';

const textFiles = z.array(z.object({ id: z.string(), name: z.string() }));

/** A plugin as an author writes it: only public entries, no cockpit aliases. */
const plugin: SquawkPlugin = api => {
  api.registerHttpRoute({
    kind: 'bundle', id: 'text-files', scope: 'project',
    createRoutes: () => createProjectRoutes().get('/text-files', async c => {
      const files = await artifactIndex(c.get('project').store).list();
      return c.json(textFiles.parse(files.filter(file => file.name.endsWith('.txt'))));
    }),
  });
  api.registerCliCommand({
    name: 'text-files', usage: ['  hsq text-files'], homeMode: 'none', runtimeMode: 'none', parseMode: 'subcommand',
    load: async () => async (_argv, env) => {
      const response = await fetch(`${env.HSQ_COCKPIT_URL}/api/v1/p/${env.HSQ_PROJECT_ID}/text-files`);
      const files = textFiles.parse(await response.json());
      console.log(files.map(file => file.name).join('\n'));
      if (files.length === 0) console.error('no text files');
      return files.length === 0 ? 1 : 0;
    },
  });
  api.registerCockpitTaskBadge({ id: 'text-badge', order: 1, describe: (_project, run) => run.pluginOptions?.['text-option'] ? { icon: 'file-text', label: 'Text' } : null });
  api.registerCockpitTaskRowLabel({ id: 'text-label', order: 1, prepare: () => run => ({ text: run.status, icon: 'file-text' }) });
  api.registerCockpitTaskAction({
    id: 'text-actions', order: 1,
    // oxlint-disable-next-line cez/test-enum-literal -- a cockpit action kind, not a wait kind
    actions: () => [{ id: 'text-act', order: 1, label: 'Act', icon: 'file-text', action: { kind: 'request', actionId: 'act' } }],
    handlers: { act: async () => undefined },
  });
  api.registerCockpitNewTaskOption({
    id: 'text-option', order: 1, group: 'run',
    describe: () => ({ kind: 'toggle', label: 'Text', defaultValue: false }),
    validate: (_project, value) => value ? undefined : { error: 'text only' },
  });
  api.registerCockpitTranscriptEvent({ id: 'text-events', eventTypes: ['text-files.saved'], createTranslator: () => event => ({ tone: 'dim', text: `Saved ${String(event.name)}` }) });
  api.registerLaunchPart({ id: 'text-files', contribute: ({ cockpit }) => cockpit && { prompt: `Text files of ${cockpit.projectId}` } });
};
export default plugin;
