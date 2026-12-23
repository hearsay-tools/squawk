import { createPluginTestHost, type PluginTestHost, type PluginTestRunStatus } from '@hearsay-tools/squawk/plugin/test';
import setup from './index.ts';

/** The task states these tests set, by name, so no test repeats a status value. */
export const RUN_STATUS = {
  queued: 'queued', running: 'running', waiting: 'waiting', done: 'done', failed: 'failed', cancelled: 'cancelled',
} as const satisfies Partial<Record<PluginTestRunStatus, PluginTestRunStatus>>;

/** One POST a webhook endpoint received. */
export interface Posted {
  readonly url: string;
  readonly init: Record<string, unknown>;
  readonly body: Record<string, unknown>;
}

/** Records every POST to an `.example` endpoint in place of `globalThis.fetch`; other requests go through. */
export function recordPosts(answer: (posted: Posted, index: number) => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
  const posts: Posted[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (!new URL(url).hostname.endsWith('.example')) return real(input, init);
    const { body, signal, ...rest } = init ?? {};
    const posted = { url, init: { ...rest, deadline: signal instanceof AbortSignal }, body: JSON.parse(String(body)) as Record<string, unknown> };
    posts.push(posted);
    return answer(posted, posts.length - 1);
  };
  return {
    posts,
    restore() { globalThis.fetch = real; },
    /** Waits until `count` POSTs arrived. */
    async until(count: number) {
      const deadline = Date.now() + 15_000;
      while (posts.length < count) {
        if (Date.now() > deadline) throw new Error(`${posts.length} of ${count} deliveries arrived.`);
        await new Promise(resolve => { setTimeout(resolve, 5); });
      }
    },
  };
}

const LIST = {
  webhooks: [
    { id: 'every', name: 'Every state', url: 'https://every.example/hook?key=1', token: 'every-token', tasks: true, agent: false,
      triggers: ['needs-you', 'running', 'done'] },
    { id: 'usual', name: 'Usual states', description: 'The default selection', url: 'https://usual.example/hook', tasks: true, agent: true },
  ],
};
const SINGLE = { webhook: { url: 'https://single.example/hook', token: 'single-token' } };

const post = (body?: unknown): RequestInit => ({
  method: 'POST', ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
});

async function answered(host: PluginTestHost, path: string, body?: unknown): Promise<void> {
  const response = await host.request(path, post(body));
  if (response.status !== 200) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
}

/** The ids and times of one recording, each named by its first use. */
function normalized(value: unknown): unknown {
  const names = new Map<string, string>();
  const named = (kind: string) => (id: string) => {
    if (!names.has(id)) names.set(id, `<${kind} ${names.size + 1}>`);
    return names.get(id)!;
  };
  const text = JSON.stringify(value)
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
    .replace(/"squawkCode":"\d+"/g, '"squawkCode":"<code>"')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, named('id'));
  return JSON.parse(text) as unknown;
}

/**
 * What the endpoints of one project receive while a task starts, runs, asks, gets an answer, is
 * handed off with a note and finishes, then for a test delivery and an agent report. The first
 * endpoint refuses the last state once. Deliveries of one endpoint are in the order they arrived.
 */
export async function recordDeliveries(form: 'list' | 'single'): Promise<unknown> {
  const host = await createPluginTestHost(setup);
  const first = form === 'list' ? 'every' : 'single';
  let failed = false;
  const recorder = recordPosts(({ url, body }) => {
    if (failed || body.state !== RUN_STATUS.done || !url.includes(first)) return new Response(null, { status: 204 });
    failed = true;
    return new Response(null, { status: 503 });
  });
  try {
    const project = await host.createProject();
    await host.setProjectKeys(form === 'list' ? LIST : SINGLE);
    const run = await host.seedRun({ title: 'Ship it', task: 'Ship the release', options: { webhooks: true } });
    await host.setRunStatus(run.id, RUN_STATUS.running);
    const question = host.askQuestion(run.id, {
      context: '## Findings\nTwo modules fit.',
      questions: [{ header: 'Module', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner', description: 'The executor' }] }],
    });
    await host.setRunStatus(run.id, RUN_STATUS.waiting);
    question.answer('Parser');
    await host.setRunStatus(run.id, RUN_STATUS.running);
    await answered(host, `/api/v1/p/${project.id}/runs/${run.id}/notify`, { notify: true, message: 'Take over\nfrom here' });
    await host.setRunStatus(run.id, RUN_STATUS.done);
    await recorder.until(form === 'list' ? 13 : 6);
    await answered(host, `/api/v1/projects/${project.id}/webhook/test`);
    if (form === 'list') {
      await answered(host, `/api/v1/projects/${project.id}/webhooks/usual/test`);
      await answered(host, `/api/v1/p/${project.id}/agent-webhooks/Usual%20states`, { runId: run.id, title: 'Report', message: '# Result', data: { level: 1 } });
    }
    const urls = [...new Set(recorder.posts.map(({ url }) => url))].sort();
    return normalized(Object.fromEntries(urls.map(url => [url, recorder.posts.filter(item => item.url === url).map(({ init, body }) => ({ ...init, body }))])));
  } finally {
    recorder.restore();
    await host.close();
  }
}
