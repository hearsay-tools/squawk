import { z } from '@hearsay-tools/squawk/plugin';
import type { GraphqlRunner } from './github.ts';

const viewerSchema = z.object({ data: z.object({ viewer: z.object({ login: z.string().min(1) }) }) });

/** The login behind the list's "Assigned to me" filter, cached with the list. */
export async function fetchViewerLogin(run: GraphqlRunner): Promise<string | undefined> {
  try {
    return viewerSchema.parse(JSON.parse(await run('query { viewer { login } }', {}))).data.viewer.login;
  } catch { return undefined; }
}
