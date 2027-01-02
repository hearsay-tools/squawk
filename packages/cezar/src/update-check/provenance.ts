import { z } from 'zod';

const repo = 'hearsay-tools/squawk';
const repository = `https://github.com/${repo}`;
const workflow = '.github/workflows/ci.yml';
const provenance = 'https://slsa.dev/provenance/v1';
const repositorySchema = z.object({
  id: z.literal(1352758052), full_name: z.literal(repo), owner: z.object({ id: z.literal(288449433) }),
});
const success = { status: z.literal('completed'), conclusion: z.literal('success') };
const envelopes = z.object({ attestations: z.array(z.object({
  predicateType: z.string(), bundle: z.object({ dsseEnvelope: z.object({
    payloadType: z.literal('application/vnd.in-toto+json'), payload: z.base64(),
  }) }),
})) });

export type Publication = { version: string; integrity: string; commit: string };
type Read = (url: string) => Promise<unknown>;

// The trust anchor here is npm's exact publication over HTTPS, not a local
// signature check. A successful Actions job alone could have been a dry run.
function invocation(data: unknown, build: Publication) {
  const records = envelopes.parse(data).attestations.filter(item => item.predicateType === provenance);
  if (records.length !== 1) return null;
  const bytes = Buffer.from(records[0]!.bundle.dsseEnvelope.payload, 'base64');
  const digest = Buffer.from(build.integrity.slice(7), 'base64').toString('hex');
  const definition = z.object({
    buildType: z.literal('https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1'),
    externalParameters: z.object({ workflow: z.object({
      ref: z.literal('refs/heads/main'), repository: z.literal(repository), path: z.literal(workflow),
    }) }),
    internalParameters: z.object({ github: z.object({
      event_name: z.literal('push'), repository_id: z.literal('1352758052'), repository_owner_id: z.literal('288449433'),
    }) }),
    resolvedDependencies: z.tuple([z.object({
      uri: z.literal(`git+${repository}@refs/heads/main`), digest: z.object({ gitCommit: z.literal(build.commit) }),
    })]),
  });
  const statement = z.object({
    _type: z.literal('https://in-toto.io/Statement/v1'), predicateType: z.literal(provenance),
    subject: z.tuple([z.object({
      name: z.literal(`pkg:npm/%40hearsay-tools/squawk@${build.version}`), digest: z.strictObject({ sha512: z.literal(digest) }),
    })]),
    predicate: z.object({ buildDefinition: definition, runDetails: z.object({
      builder: z.object({ id: z.literal('https://github.com/actions/runner/github-hosted') }),
      metadata: z.object({ invocationId: z.string() }),
    }) }),
  }).parse(JSON.parse(bytes.toString('utf8')));
  return statement.predicate.runDetails.metadata.invocationId;
}

function successfulJobs(data: unknown, run: { id: number; head_sha: string; run_attempt: number }) {
  const { jobs, total_count } = z.object({ total_count: z.int().positive(), jobs: z.array(z.object({ name: z.string() }).passthrough()) }).parse(data);
  if (jobs.length !== total_count) return false;
  function passed(name: string, stepName: string) {
    const matching = jobs.filter(job => job.name === name);
    if (matching.length !== 1) return false;
    const job = z.object({
      ...success, run_id: z.literal(run.id), head_sha: z.literal(run.head_sha), head_branch: z.literal('main'),
      run_attempt: z.literal(run.run_attempt), steps: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string() })),
    }).parse(matching[0]);
    const steps = job.steps.filter(step => step.name === stepName);
    return steps.length === 1 && z.object(success).safeParse(steps[0]).success;
  }
  return passed('Unit, build, E2E, and package', 'Require every verification job') && passed('Publish npm snapshot', 'Publish snapshot');
}

export async function verifiedInvocation(build: Publication, read: Read) {
  const proof = await read(`https://registry.npmjs.org/-/npm/v1/attestations/@hearsay-tools%2fsquawk@${build.version}`);
  const id = invocation(proof, build);
  const match = id?.match(/^https:\/\/github\.com\/hearsay-tools\/squawk\/actions\/runs\/([1-9]\d*)\/attempts\/([1-9]\d*)$/);
  const [runNumber, attempt = '1'] = build.version.split('-dev.')[1]!.split('.');
  if (!match || match[2] !== attempt || ![match[1], runNumber, attempt].every(n => Number.isSafeInteger(Number(n)))) return null;
  const url = `https://api.github.com/repos/${repo}/actions/runs/${match[1]}/attempts/${attempt}`;
  const run = z.object({
    ...success, id: z.literal(Number(match[1])), run_number: z.literal(Number(runNumber)), run_attempt: z.literal(Number(attempt)),
    event: z.literal('push'), path: z.literal(workflow), name: z.literal('CI'), head_branch: z.literal('main'),
    head_sha: z.literal(build.commit), repository: repositorySchema, head_repository: repositorySchema,
  }).parse(await read(url));
  return successfulJobs(await read(`${url}/jobs?per_page=100`), run) ? id : null;
}
