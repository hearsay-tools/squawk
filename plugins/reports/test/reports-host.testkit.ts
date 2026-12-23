import { expect, onTestFinished } from 'vitest';
import setup from '@hearsay-tools/squawk-plugin-reports';
import { createPluginTestHost, type PluginTestRunStatus, type SeedRunInput } from '@hearsay-tools/squawk/plugin/test';
import type { ReportsResponse } from '../src/contract.ts';

export const RUN_STATUS = {
  queued: 'queued',
  running: 'running',
  waiting: 'waiting',
  review: 'review',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
} as const satisfies Record<PluginTestRunStatus, PluginTestRunStatus>;

/** A test host with Reports installed, its project, and the reads and writes the tests share. */
export async function reportsHost(plugin: Parameters<typeof createPluginTestHost>[0] = setup) {
  const host = await createPluginTestHost(plugin);
  onTestFinished(() => host.close());
  const project = await host.createProject();
  const get = (query = '', projectId = project.id) => host.request(`/api/v1/p/${projectId}/reports${query}`);
  return {
    host, project, get,
    task: (title = 'Source task', input: SeedRunInput = {}) => host.seedRun({ title, ...input }),
    publish: (runId: string, name = 'analysis.html', title = 'Quarterly results', key?: string, createdAt?: string) =>
      host.publishArtifact(runId, { name, content: `<!doctype html><title>${title}</title><p>report</p>`, key, createdAt }),
    async page(query = ''): Promise<ReportsResponse> {
      const response = await get(query);
      expect(response.status).toBe(200);
      return await response.json() as ReportsResponse;
    },
    topic: () => host.subscribeLiveTopic(`reports:project:${project.id}`),
  };
}
