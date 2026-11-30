import type { ReportsFrame, ReportsMetadata } from '@open-mercato/cezar-contract/reports';
import type { LiveTopicDefinition, LiveTopicPublisher } from '../../plugin/index.ts';
import { reportsIndex, type ReportsIndex } from './reports-index.ts';

export function reportsPublisher(index: ReportsIndex): LiveTopicPublisher {
  return {
    snapshot: async () => ({ type: 'snapshot', ...index.state() }),
    start(publish) {
      const release = index.watch();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let content = false;
      const runs = new Map<string, ReportsMetadata>();
      const off = index.onChange(frame => {
        if (frame.type === 'content') content = true;
        if (frame.type === 'metadata') for (const run of frame.runs) runs.set(run.runId, run);
        timer ??= setTimeout(() => {
          timer = undefined;
          const next: ReportsFrame = content ? { type: 'content', ...index.state() }
            : { type: 'metadata', ...index.state(), runs: [...runs.values()] };
          content = false; runs.clear(); publish(next);
        }, 500);
        timer.unref?.();
      });
      return () => { clearTimeout(timer); off(); release(); };
    },
  };
}

/** Project-scoped live topic `reports:project:<project id>`. */
export const reportsLiveTopic: LiveTopicDefinition = {
  id: 'reports',
  scope: 'project',
  loopbackReadable: false,
  publisher(project) {
    if (project.store.unavailable) return undefined;
    return reportsPublisher(reportsIndex(project.store));
  },
};
