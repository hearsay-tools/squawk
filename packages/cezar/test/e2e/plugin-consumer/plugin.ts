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
};
export default plugin;
