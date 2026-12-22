import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished } from 'vitest';
import setup from '@hearsay-tools/squawk-plugin-reports';
import { runStatusSchema } from '@hearsay-tools/squawk/plugin/contract/run-status';
import { createPluginTestHost, type SeedRunInput } from '@hearsay-tools/squawk/plugin/test';
import type { ReportsResponse } from '../src/contract.ts';

export const RUN_STATUS = runStatusSchema.enum;

/** A test host with Reports installed, its project, and the reads and writes the tests share. */
export async function reportsHost(plugin: Parameters<typeof createPluginTestHost>[0] = setup) {
  const host = await createPluginTestHost(plugin);
  onTestFinished(() => host.close());
  const project = await host.createProject();
  const get = (query = '', projectId = project.id) => host.request(`/api/v1/p/${projectId}/reports${query}`);
  const artifact = (runId: string, id: string) => join(project.dataDir, 'runs', `${runId}-artifacts`, id);
  return {
    host, project, get, artifact,
    task: (title = 'Source task', input: SeedRunInput = {}) => host.seedRun({ title, ...input }),
    publish: (runId: string, name = 'analysis.html', title = 'Quarterly results', key?: string) =>
      host.publishArtifact(runId, { name, content: `<!doctype html><title>${title}</title><p>report</p>`, key }),
    /** Gives a published snapshot its creation time. The index reads it at the next scan. */
    stamp(runId: string, id: string, createdAt: string) {
      const path = join(artifact(runId, id), 'metadata.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), createdAt }));
    },
    async page(query = ''): Promise<ReportsResponse> {
      const response = await get(query);
      expect(response.status).toBe(200);
      return await response.json() as ReportsResponse;
    },
    sql<T>(work: (db: DatabaseSync) => T): T {
      const db = new DatabaseSync(join(project.dataDir, 'runs.db'));
      try { return work(db); } finally { db.close(); }
    },
    topic: () => host.subscribeLiveTopic(`reports:project:${project.id}`),
  };
}
