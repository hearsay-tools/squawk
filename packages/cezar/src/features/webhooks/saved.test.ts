import { afterEach, expect, it } from 'vitest';
import { openWebhookHost, type WebhookHost } from './host.testkit.ts';
import { changeWebhooks, destinations, readWebhooks, taskWebhooks, webhooksFrom } from './saved.ts';

let kit: WebhookHost | undefined;
afterEach(async () => { await kit?.close(); kit = undefined; });

const saved = (id: string, extra: Record<string, unknown> = {}) => ({ id, name: id.toUpperCase(), url: `https://${id}.example/hook`, tasks: true, agent: false, ...extra });
const single = { url: 'https://single.example/hook', token: 'single-token', triggers: ['done', 'failed'] };
const fromSingle = { id: 'task-webhook', name: 'Task webhook', ...single, tasks: true, agent: false };

it('keeps the webhooks with task notifications on, in order', () => {
  expect(taskWebhooks(webhooksFrom({ webhooks: [saved('a'), saved('b', { tasks: false }), saved('c')] })).map(({ id }) => id)).toEqual(['a', 'c']);
});

it.each([
  ['nothing', {}, []],
  ['the single key as one task webhook closed to agents', { webhook: single }, [fromSingle]],
  ['a single key without a token or states', { webhook: { url: single.url } }, [{ id: 'task-webhook', name: 'Task webhook', url: single.url, tasks: true, agent: false }]],
  ['no webhook from a damaged single key', { webhook: { url: 'file:///etc/passwd' } }, []],
  ['the list when both keys exist', { webhook: single, webhooks: [saved('a')] }, [saved('a')]],
  ['an empty list, not the single key beside it', { webhook: single, webhooks: [] }, []],
  ['no webhook from a list whose entries are all damaged', { webhook: single, webhooks: [{ id: 'a' }, 7] }, []],
  ['the single key beside a list that is not a list', { webhook: single, webhooks: 'damaged' }, [fromSingle]],
  ['the good entries around a damaged one', { webhooks: [saved('a'), saved('b', { url: 'not a url' }), null, saved('c')] }, [saved('a'), saved('c')]],
  ['the first of two entries with one id', { webhooks: [saved('a'), saved('a', { name: 'Again' })] }, [saved('a')]],
  ['the known states of a selection', { webhooks: [saved('a', { triggers: ['done', 'from-a-newer-squawk', 'failed', 'done'] })] }, [saved('a', { triggers: ['done', 'failed'] })]],
  ['an empty selection as empty', { webhooks: [saved('a', { triggers: [] })] }, [saved('a', { triggers: [] })]],
  ['a damaged selection, token and switches as absent', { webhooks: [saved('a', { triggers: 'done', token: 5, tasks: 'yes', agent: null })] }, [saved('a', { triggers: undefined, token: undefined, tasks: false })]],
  ['a key of an entry that this version does not know', { webhooks: [saved('a', { color: 'red' })] }, [saved('a', { color: 'red' })]],
])('reads %s', (_name, values, expected) => {
  expect(webhooksFrom(values)).toEqual(expected);
});

it('keeps at most 16 webhooks', () => {
  expect(webhooksFrom({ webhooks: Array.from({ length: 20 }, (_, index) => saved(`w${index}`)) })).toHaveLength(16);
});

it('changes the single key to the list, keeps every other key and removes both keys with the last webhook', async () => {
  kit = await openWebhookHost({ webhook: single, anotherPlugin: { on: true } });
  const before = await kit.host.projectKeys();
  expect(await changeWebhooks(kit.project, webhooks => [...webhooks, saved('b', { color: 'red' })])).toBe(true);
  const { webhook: _single, ...others } = before;
  expect(await kit.host.projectKeys()).toEqual({ ...others, webhooks: [fromSingle, saved('b', { color: 'red' })] });
  expect(await changeWebhooks(kit.project, () => [])).toBe(true);
  expect(await kit.host.projectKeys()).toEqual(others);
});

it('writes nothing when the change is refused', async () => {
  kit = await openWebhookHost({ webhook: single, webhooks: 'damaged' });
  const before = await kit.host.projectKeys();
  expect(await changeWebhooks(kit.project, () => undefined)).toBe(false);
  expect(await kit.host.projectKeys()).toEqual(before);
});

it('names the registry id of the project and has no destination for an unknown project', async () => {
  kit = await openWebhookHost({ webhook: single });
  expect(await readWebhooks({ ...kit.project, id: 'default' })).toEqual({ id: kit.project.id, webhooks: [fromSingle] });
  const unknown = { ...kit.project, id: 'unknown', root: '/nowhere' };
  expect(await readWebhooks(unknown)).toBeUndefined();
  expect(await changeWebhooks(unknown, () => [saved('a')])).toBe(false);
  expect(await destinations(unknown)).toEqual([]);
});
