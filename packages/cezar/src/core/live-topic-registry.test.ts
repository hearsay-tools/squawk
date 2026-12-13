import { describe, expect, it, vi } from 'vitest';
import type { LiveTopicDefinition, ProjectLiveTopicDefinition, WorkspaceLiveTopicDefinition } from './live-topic-registry.ts';

async function fresh() {
  vi.resetModules();
  return import('./live-topic-registry.ts');
}

const publisher = () => ({ snapshot: async () => ({}), start: () => () => undefined });
const topic = (id: string, over: Partial<ProjectLiveTopicDefinition> = {}): ProjectLiveTopicDefinition => ({
  id,
  scope: 'project',
  publisher,
  ...over,
});
const workspaceTopic = (id: string, over: Partial<WorkspaceLiveTopicDefinition> = {}): WorkspaceLiveTopicDefinition => ({
  id,
  scope: 'workspace',
  publisher,
  ...over,
});

describe('live-topic-registry', () => {
  it('fails closed when read unsealed and names boot.ts', async () => {
    const reg = await fresh();
    expect(reg.liveTopicsSealed()).toBe(false);
    expect(() => reg.registeredLiveTopics()).toThrow(/unsealed.*boot\.ts/);
    expect(() => reg.liveTopic('reports')).toThrow(/unsealed.*boot\.ts/);
  });

  it('registers, seals, reads in registration order, and accepts the same reference twice', async () => {
    const reg = await fresh();
    const first = topic('alpha');
    const second = topic('beta-2', { loopbackReadable: true });
    reg.registerLiveTopic(first);
    reg.registerLiveTopic(first);
    reg.registerLiveTopic(second);
    reg.sealLiveTopics();
    expect(reg.liveTopicsSealed()).toBe(true);
    expect(reg.registeredLiveTopics()).toEqual([first, second]);
    expect(reg.liveTopic('alpha')).toBe(first);
    expect(reg.liveTopic('missing')).toBeUndefined();
    // Same-reference re-registration remains a no-op after seal.
    expect(() => reg.registerLiveTopic(first)).not.toThrow();
    expect(() => reg.registerLiveTopic(topic('gamma'))).toThrow(/Live topics is sealed/);
  });

  it.each([
    ['empty string', ''],
    ['uppercase', 'Reports'],
    ['colon', 'reports:project'],
    ['underscore', 'my_topic'],
    ['leading hyphen', '-reports'],
    ['trailing hyphen', 'reports-'],
    ['double hyphen', 'my--topic'],
    ['leading digit', '1topic'],
    ['space', 'my topic'],
    ['over 55 chars (exceeds 128-char wire limit with max project id)', 'a'.repeat(56)],
  ])('refuses an id that is not a lowercase slug: %s', async (_label, badId) => {
    const reg = await fresh();
    expect(() => reg.registerLiveTopic(topic(badId))).toThrow(/lowercase slug/);
  });

  it('accepts a 55-char slug so <id>:project:<64-char project id> fits the 128-char wire limit', async () => {
    const reg = await fresh();
    const maxId = 'a'.repeat(reg.MAX_LIVE_TOPIC_ID_LENGTH);
    expect(`${maxId}:project:${'p'.repeat(64)}`).toHaveLength(128);
    expect(() => reg.registerLiveTopic(topic(maxId))).not.toThrow();
  });

  it.each(['health', 'home'])('refuses reserved core topic prefix %s', async (reserved) => {
    const reg = await fresh();
    expect(() => reg.registerLiveTopic(topic(reserved))).toThrow(/reserved for core/);
    expect(() => reg.registerLiveTopic(workspaceTopic(reserved))).toThrow(/reserved for core/);
  });

  it('leaves the activity id to the bundled Activity feature', async () => {
    const reg = await fresh();
    expect(() => reg.registerLiveTopic(topic('activity'))).not.toThrow();
  });

  it('holds one id under both scopes and reads each by its scope', async () => {
    const reg = await fresh();
    const project = topic('activity');
    const workspace = workspaceTopic('activity');
    reg.registerLiveTopic(workspace);
    reg.registerLiveTopic(project);
    reg.sealLiveTopics();
    expect(reg.registeredLiveTopics()).toEqual([workspace, project]);
    expect(reg.liveTopic('activity')).toBe(project);
    expect(reg.liveTopic('activity', 'workspace')).toBe(workspace);
  });

  it.each([
    ['project', () => topic('reports')],
    ['workspace', () => workspaceTopic('reports')],
  ])('refuses a second %s topic under one id', async (scope, make) => {
    const reg = await fresh();
    reg.registerLiveTopic(make());
    expect(() => reg.checkLiveTopicRegistration(make())).toThrow(new RegExp(`conflicting registration for 'reports:${scope}'`));
    expect(() => reg.registerLiveTopic(make())).toThrow(new RegExp(`conflicting registration for 'reports:${scope}'`));
  });

  it('refuses invalid shapes', async () => {
    const reg = await fresh();
    expect(() => reg.registerLiveTopic(null as unknown as LiveTopicDefinition)).toThrow(/must be an object/);
    expect(() => reg.registerLiveTopic({ ...topic('bad-scope'), scope: 'global' as never })).toThrow(/unsupported scope/);
    expect(() => reg.registerLiveTopic({ ...topic('bad-unavailable'), unavailable: 'yes' as never })).toThrow(/unavailable must be a function/);
    expect(() => reg.registerLiveTopic(workspaceTopic('async-pub', { publisher: (async () => publisher()) as never }))).toThrow(/must be synchronous/);
    expect(() => reg.registerLiveTopic({ ...topic('bad-flag'), loopbackReadable: 'yes' as never })).toThrow(/loopbackReadable must be a boolean/);
    expect(() => reg.registerLiveTopic({ id: 'no-pub', scope: 'project' } as unknown as LiveTopicDefinition)).toThrow(/needs a publisher function/);
  });
});
