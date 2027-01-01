import { afterEach, expect, it, vi } from 'vitest';
import { resolveUpdate } from '../update-check.ts';

// Public npm and Actions records for the 1A commit, reduced to identity and outcome fields.
const repo = 'hearsay-tools/squawk';
const sha = '2f10a7dfd0f1f937a443d8ff1187f988760ab8b1';
const path = '.github/workflows/ci.yml';
const predicateType = 'https://slsa.dev/provenance/v1';
const integrity = 'sha512-YJRHvcP6KwpFdJKqdnxAzYHgZwx6eBMSVrlBlhTW6Qp6HfgnTK329mZ0HD/KrRlLiRaDp9T5k2M8g68rVD1VsA==';
function evidence(attempt = 1) {
  const version = `0.21.0-dev.13280${attempt === 1 ? '' : `.${attempt}`}`;
  const publication = { name: '@hearsay-tools/squawk', version, gitHead: sha, dist: { integrity, tarball: `https://registry.npmjs.org/@hearsay-tools/squawk/-/squawk-${version}.tgz` } };
  const repository = { id: 1352758052, full_name: repo, owner: { id: 288449433 } };
  const success = { status: 'completed', conclusion: 'success' };
  const identity = { ...success, head_sha: sha, head_branch: 'main', run_attempt: attempt };
  const run = { ...identity, id: 53202662604, run_number: 13280, name: 'CI', event: 'push', path, repository, head_repository: repository };
  const build = { buildType: 'https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1',
    externalParameters: { workflow: { path, repository: `https://github.com/${repo}`, ref: 'refs/heads/main' } },
    internalParameters: { github: { event_name: 'push', repository_id: '1352758052', repository_owner_id: '288449433' } },
    resolvedDependencies: [{ uri: `git+https://github.com/${repo}@refs/heads/main`, digest: { gitCommit: sha } }] };
  const metadata = { invocationId: `https://github.com/${repo}/actions/runs/53202662604/attempts/${attempt}` };
  const subject = { name: `pkg:npm/%40hearsay-tools/squawk@${version}`,
    digest: { sha512: '609447bdc3fa2b0a457492aa767c40cd81e0670c7a78131256b9419614d6e90a7a1df8274cadf6f666741c3fcaad194b891683a7d4f993633c83af2b543d55b0' } };
  const statement = { _type: 'https://in-toto.io/Statement/v1', predicateType, subject: [subject],
    predicate: { buildDefinition: build, runDetails: { metadata, builder: { id: 'https://github.com/actions/runner/github-hosted' } } } };
  const job = (name: string, step: string) => ({ ...identity, name, run_id: run.id, steps: [{ ...success, name: step }] });
  const publish = job('Publish npm snapshot', 'Publish snapshot');
  const jobs = { total_count: 2, jobs: [job('Unit, build, E2E, and package', 'Require every verification job'), publish] };
  const envelope = { payloadType: 'application/vnd.in-toto+json', payload: '' };
  const proof = { attestations: [{ predicateType, bundle: { dsseEnvelope: envelope } }] };
  const tag = structuredClone(publication);
  function serve() {
    envelope.payload = Buffer.from(JSON.stringify(statement)).toString('base64');
    const request = vi.fn();
    for (const record of [tag, publication, proof, run, jobs]) request.mockResolvedValueOnce(Response.json(record));
    vi.stubGlobal('fetch', request);
    return request;
  }
  return { serve, statement, build, subject, metadata, tag, publication, run, jobs, publish, proof };
}
afterEach(() => vi.unstubAllGlobals());

it.each([1, 2])('checks the exact main publication, provenance and successful attempt %i', async attempt => {
  const fixture = evidence(attempt);
  const fetch = fixture.serve();
  const version = fixture.tag.version;
  expect(await resolveUpdate('dev')).toMatchObject({ version, integrity });
  const registry = 'https://registry.npmjs.org';
  const api = `https://api.github.com/repos/${repo}/actions/runs/53202662604/attempts/${attempt}`;
  expect(fetch.mock.calls.map(call => call[0])).toEqual([`${registry}/%40hearsay-tools%2Fsquawk/dev`,
    `${registry}/%40hearsay-tools%2Fsquawk/${version}`, `${registry}/-/npm/v1/attestations/@hearsay-tools%2fsquawk@${version}`,
    api, `${api}/jobs?per_page=100`]);
  for (const [, init] of fetch.mock.calls) expect(init).toMatchObject({ redirect: 'error', credentials: 'omit' });
});

it('rejects conflicting, partial, duplicated, off-main and dry-run-only proof', async () => {
  const changes: ((f: ReturnType<typeof evidence>) => void)[] = [
    f => { f.tag.version = '0.21.0-pr1.13280'; }, f => { f.publication.gitHead = '0'.repeat(40); },
    f => { f.publication.dist.tarball = 'https://other.invalid'; },
    f => { f.publication.dist.integrity = 'sha512-invalid'; }, f => { f.subject.digest.sha512 = '0'.repeat(128); },
    f => { f.proof.attestations.push(f.proof.attestations[0]!); }, f => { f.statement.subject.push(f.subject); },
    f => { f.build.internalParameters.github.repository_id = '0'; }, f => { f.build.externalParameters.workflow.ref = 'refs/heads/feature'; },
    f => { f.metadata.invocationId = 'https://example.org/1'; }, f => { f.run.run_number++; }, f => { f.run.run_attempt++; },
    f => { f.run.event = 'pull_request'; }, f => { f.run.conclusion = 'failure'; }, f => { f.run.head_sha = '0'.repeat(40); },
    f => { f.jobs.jobs.shift(); }, f => { f.jobs.jobs.push(f.publish); f.jobs.total_count++; },
    f => { f.publish.steps[0]!.conclusion = 'skipped'; }, f => { f.publish.run_id++; }, f => { f.publish.run_attempt++; },
    f => { f.publish.steps = []; }, f => { f.jobs.jobs[0]!.status = 'in_progress'; },
  ];
  for (const change of changes) {
    const fixture = evidence();
    change(fixture);
    const fetch = fixture.serve();
    expect(await resolveUpdate('dev'), change.toString()).toBeNull();
    expect(fetch.mock.calls.some(call => call[0].includes('example.org'))).toBe(false);
  }
});
