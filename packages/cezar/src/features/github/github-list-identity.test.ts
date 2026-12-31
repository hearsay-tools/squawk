import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const execFileMock = vi.hoisted(() => vi.fn());
const origin = vi.hoisted(() => ({ host: 'github.com' }));
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
/** These roots are not checkouts, so the project remote names their repository. */
vi.mock('./project-remote.ts', async original => ({
  ...await original<typeof import('./project-remote.ts')>(),
  projectRemote: () => ({ host: origin.host, owner: 'acme', repo: 'old' }),
}));
import { githubRequestGate } from '../../core/github-request-gate.ts';
import { fetchGithub, type GithubPageRequest } from './github-list.ts';
import { hostProject } from './github-project.testkit.ts';
import { __clearRepoHandleCacheForTests, forgetRepoHandle, resolveRepoHandle } from './github-repo-handle.ts';

type Side = 'issues' | 'pullRequests';
type Read = { side: Side; after: string | undefined; asked: string };
const project = hostProject('/renamed-while-running');
const OLD = { owner: 'acme', name: 'old' };
const NEW = { owner: 'acme', name: 'new' };
/** The name `gh repo view` gives. */
let current: string;
/** The name a list response carries. A promise holds the response back. */
let nameOf: (read: Read) => string | null | Promise<string | null>;
let lookups: number;
/** Ends a read that a failed test left open: it keeps its place in the request gate. */
let endHeldRead: () => Promise<unknown>;

const variable = (args: string[], name: string) => args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);

function listPage(args: string[], name: string | null, side: Side, after: string | undefined): string {
  const next = Number(variable(args, 'first')) === 100 && !after;
  const number = after ? 2 : 1;
  const node = { number, title: 'T', author: { login: 'a' }, createdAt: '', url: `https://github.com/acme/new/issues/${number}`, labels: { nodes: [] } };
  return JSON.stringify({ data: { repository: {
    ...(name === null ? {} : { nameWithOwner: name }),
    [side]: { totalCount: 200, pageInfo: { hasNextPage: next, endCursor: next ? 'c1' : null }, nodes: next ? Array.from({ length: 100 }, () => node) : [node] },
  } } });
}

beforeEach(() => {
  vi.stubEnv('HSQ_DRY_RUN', '0');
  __clearRepoHandleCacheForTests();
  githubRequestGate.record(false);
  origin.host = 'github.com';
  current = 'acme/old';
  nameOf = () => current;
  lookups = 0;
  endHeldRead = async () => {};
  execFileMock.mockReset().mockImplementation(async (_file, args: string[], _opts, reply) => {
    if (args[0] === 'repo') {
      lookups++;
      return reply(null, { stdout: `${current}\n`, stderr: '' });
    }
    const query = variable(args, 'query') ?? '';
    if (query.includes('viewer')) return reply(null, { stdout: '{"data":{"viewer":{"login":"me"}}}', stderr: '' });
    const side: Side = query.includes('issues(first') ? 'issues' : 'pullRequests';
    const after = variable(args, 'after');
    const name = await nameOf({ side, after, asked: `${variable(args, 'owner')}/${variable(args, 'name')}` });
    reply(null, { stdout: listPage(args, name, side, after), stderr: '' });
  });
});
afterEach(async () => {
  await endHeldRead();
  vi.unstubAllEnvs();
});

const list = (limit = 1, page: GithubPageRequest = {}) => fetchGithub(project, true, limit, page);

it('answers the current name after a rename that the running server did not see, with no extra lookup', async () => {
  expect((await list()).repo).toBe('acme/old');
  current = 'acme/new';
  expect((await list()).repo).toBe('acme/new');
  expect(await resolveRepoHandle(project)).toEqual(NEW);
  expect((await list()).repo).toBe('acme/new');
  expect(lookups).toBe(1);
});

const only = (match: (read: Read) => boolean) => (read: Read) => (match(read) ? 'acme/new' : 'acme/old');
it.each<{ part: string; limit: number; page: GithubPageRequest; answer: (read: Read) => string }>([
  { part: 'the issues', limit: 1, page: {}, answer: only(read => read.side === 'issues') },
  { part: 'the pull requests', limit: 1, page: {}, answer: only(read => read.side === 'pullRequests') },
  { part: 'the second page of the issues', limit: 150, page: {}, answer: only(read => read.side === 'issues' && read.after === 'c1') },
  { part: 'a side that has ended', limit: 1, page: { issuesDone: true, prsCursor: 'c1' }, answer: only(read => read.side === 'issues') },
])('takes the new name when only $part give it', async ({ limit, page, answer }) => {
  await list();
  nameOf = answer;
  expect((await list(limit, page)).repo).toBe('acme/new');
  expect(await resolveRepoHandle(project)).toEqual(NEW);
});

it.each([
  ['has no name', null],
  ['has a name that is not owner/name', 'acme'],
])('gives the rows but no name when one response %s', async (_case, bad) => {
  await list();
  nameOf = read => (read.side === 'issues' ? bad : 'acme/old');
  const data = await list();
  expect(data).toMatchObject({ available: true, issues: [{ number: 1 }], prs: [{ number: 1 }] });
  expect(data.repo).toBeUndefined();
  expect(await resolveRepoHandle(project)).toEqual(OLD);
});

it('gives no name when two responses disagree on the new one, and asks GitHub next time', async () => {
  await list();
  nameOf = read => (read.side === 'issues' ? 'acme/new' : 'acme/newest');
  expect((await list()).repo).toBeUndefined();
  current = 'acme/newest';
  nameOf = () => current;
  expect((await list()).repo).toBe('acme/newest');
  expect(lookups).toBe(2);
});

/** Starts a read and holds its responses. `finish` answers them all with one name. */
async function heldRead(): Promise<(name: string) => Promise<string | undefined>> {
  const answers: Array<(name: string) => void> = [];
  let bothAsked!: () => void;
  const asked = new Promise<void>(resolve => { bothAsked = resolve; });
  nameOf = () => new Promise(resolve => {
    if (answers.push(resolve) === 2) bothAsked();
  });
  const read = list(2);
  await asked;
  nameOf = () => current;
  const finish = async (name: string) => {
    answers.forEach(answer => answer(name));
    return (await read).repo;
  };
  endHeldRead = () => finish(current);
  return finish;
}

it.each([
  ['the old name', 'acme/old', 'acme/new', NEW, 1],
  ['the same new name', 'acme/new', 'acme/new', NEW, 1],
  ['a third name', 'acme/newest', undefined, { owner: 'acme', name: 'newest' }, 2],
])('keeps a newer name when a late response has %s', async (_case, late, expected, then, asked) => {
  await list();
  const finish = await heldRead();
  current = 'acme/new';
  expect((await list()).repo).toBe('acme/new');
  expect(await finish(late)).toBe(expected);
  current = late === 'acme/old' ? 'acme/new' : late;
  expect(await resolveRepoHandle(project)).toEqual(then);
  expect(lookups).toBe(asked);
});

it.each([
  ['the old name is not trusted', 'acme/old', undefined],
  ['a new name is', 'acme/new', 'acme/new'],
])('when the name was dropped during the read, %s', async (_case, late, expected) => {
  await list();
  const finish = await heldRead();
  forgetRepoHandle(project);
  current = 'acme/new';
  expect(await finish(late)).toBe(expected);
  expect(await resolveRepoHandle(project)).toEqual(NEW);
  expect(lookups).toBe(2);
});

it.each([
  ['host', () => { origin.host = 'ghe.example.com'; }],
  ['account', () => { vi.stubEnv('GH_CONFIG_DIR', '/another-account'); }],
])('keeps the name of another %s', async (_case, change) => {
  await list();
  change();
  expect((await list()).repo).toBe('acme/old');
  current = 'acme/new';
  expect((await list()).repo).toBe('acme/new');
  origin.host = 'github.com';
  vi.unstubAllEnvs();
  vi.stubEnv('HSQ_DRY_RUN', '0');
  expect(await resolveRepoHandle(project)).toEqual(OLD);
  expect(lookups).toBe(2);
});
