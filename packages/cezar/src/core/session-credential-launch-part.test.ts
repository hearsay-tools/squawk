import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { testHome } from '../home/test-home.testkit.ts';
import type { LaunchPartContext, LaunchRunSnapshot, LaunchSessionHandle } from './launch-registry.ts';
import { coreSessionCredentialLaunchPart, needsSessionCredential } from './session-credential-launch-part.ts';
import { CredentialRegistry } from './session-credentials.ts';

const LOOPBACK_URL = 'http://127.0.0.1:43210/api/v1/delegation';

function runSnapshot(overrides: Partial<LaunchRunSnapshot> = {}): LaunchRunSnapshot {
  return Object.freeze({
    id: randomUUID(),
    allowWorkers: true,
    allowMessaging: true,
    hasSupervisedTasks: false,
    hasOpenCompletionRequests: false,
    hasReceipts: false,
    maySpawn: false,
    supervisedByFamilyRecord: false,
    ...overrides,
  });
}

function makeContext(overrides: Partial<LaunchPartContext> & { credentials?: CredentialRegistry; secrets?: string[] } = {}) {
  const credentials = overrides.credentials ?? new CredentialRegistry();
  const secrets = overrides.secrets ?? [];
  const run = overrides.run === undefined ? runSnapshot() : overrides.run;
  const session: LaunchSessionHandle | undefined = 'session' in overrides ? overrides.session : {
    url: LOOPBACK_URL,
    issueCredential: (projectId, runId, generation) => credentials.issue(projectId, runId, generation),
    revokeCredential: (runId, generation) => credentials.revoke(runId, generation),
    registerSessionSecret: token => { secrets.push(token); },
  };
  const context: LaunchPartContext = {
    runId: run?.id ?? randomUUID(),
    dataDir: '/tmp/data',
    repoRoot: '/tmp/repo',
    home: testHome(),
    cockpit: undefined,
    env: Object.freeze({}),
    projectId: 'project-1',
    ...(session ? { session } : {}),
    ...(run ? { run } : {}),
    ...(overrides.ensureRootDelegation ? { ensureRootDelegation: overrides.ensureRootDelegation } : {}),
    ...(overrides.runner ? { runner: overrides.runner } : {}),
    ...overrides,
  };
  return { context, credentials, secrets, run };
}

describe('core:session-credential launch part', () => {
  const registries: CredentialRegistry[] = [];
  afterEach(() => {
    for (const registry of registries.splice(0)) registry.close();
  });

  it('registers with id core:session-credential and order 1', () => {
    expect(coreSessionCredentialLaunchPart.id).toBe('core:session-credential');
    expect(coreSessionCredentialLaunchPart.order).toBe(1);
  });

  it('returns undefined when session, run or delegation role is unavailable or invalid', () => {
    expect(coreSessionCredentialLaunchPart.contribute(makeContext({ session: undefined }).context)).toBeUndefined();
    const withoutRun: LaunchPartContext = {
      runId: randomUUID(), dataDir: '/tmp/data', repoRoot: '/tmp/repo', home: testHome(),
      cockpit: undefined, env: Object.freeze({}),
      session: {
        url: LOOPBACK_URL,
        issueCredential: () => 'unused',
        revokeCredential: () => {},
        registerSessionSecret: () => {},
      },
    };
    expect(coreSessionCredentialLaunchPart.contribute(withoutRun)).toBeUndefined();
    const invalid = makeContext({ run: runSnapshot({ delegationRole: 'invalid' }) });
    registries.push(invalid.credentials);
    expect(coreSessionCredentialLaunchPart.contribute(invalid.context)).toBeUndefined();
  });

  it('refuses a non-loopback session URL', () => {
    const { context, credentials } = makeContext({
      session: {
        url: 'http://example.com/api/v1/delegation',
        issueCredential: () => 'unused',
        revokeCredential: () => {},
        registerSessionSecret: () => {},
      },
    });
    registries.push(credentials);
    expect(() => coreSessionCredentialLaunchPart.contribute(context)).toThrow('Invalid session endpoint');
  });

  it('issues URL-only env without calling ensureRootDelegation or issueCredential when no capability needs a token', () => {
    const issueCredential = vi.fn(() => 'never');
    const ensureRootDelegation = vi.fn();
    const run = runSnapshot({ allowWorkers: false, allowMessaging: false });
    expect(needsSessionCredential(run)).toBe(false);
    const { context, credentials } = makeContext({
      run,
      ensureRootDelegation,
      session: {
        url: LOOPBACK_URL,
        issueCredential,
        revokeCredential: () => {},
        registerSessionSecret: () => {},
      },
    });
    registries.push(credentials);
    const result = coreSessionCredentialLaunchPart.contribute(context);
    expect(result).toEqual({
      restrictCrossSessionMessaging: true,
      env: { HSQ_DELEGATION_URL: LOOPBACK_URL, CEZ_DELEGATION_URL: LOOPBACK_URL },
    });
    expect(issueCredential).not.toHaveBeenCalled();
    expect(ensureRootDelegation).not.toHaveBeenCalled();
  });

  it('issues, redacts, and revokes a bearer credential and commits legacy root delegation only when absent', () => {
    const ensureRoot = vi.fn();
    const first = makeContext({ ensureRootDelegation: ensureRoot });
    registries.push(first.credentials);
    const contribution = coreSessionCredentialLaunchPart.contribute(first.context) as {
      env: Record<string, string>;
      restrictCrossSessionMessaging: boolean;
      revoke: () => void;
    };
    expect(ensureRoot).toHaveBeenCalledTimes(1);
    expect(contribution.restrictCrossSessionMessaging).toBe(true);
    expect(contribution.env.HSQ_DELEGATION_URL).toBe(LOOPBACK_URL);
    expect(contribution.env.CEZ_DELEGATION_URL).toBe(LOOPBACK_URL);
    const token = contribution.env.HSQ_DELEGATION_TOKEN!;
    expect(contribution.env.CEZ_DELEGATION_TOKEN).toBe(token);
    expect(first.secrets).toEqual([token]);
    expect(first.credentials.authenticate(token)).toMatchObject({ projectId: 'project-1', runId: first.run!.id });
    contribution.revoke();
    expect(first.credentials.authenticate(token)).toBeUndefined();

    const ensureExisting = vi.fn();
    const existing = makeContext({
      run: runSnapshot({ delegationRole: 'root' }),
      ensureRootDelegation: ensureExisting,
    });
    registries.push(existing.credentials);
    coreSessionCredentialLaunchPart.contribute(existing.context);
    expect(ensureExisting).not.toHaveBeenCalled();
  });

  it('revokes an issued credential if registering the session secret throws, leaving no live token', () => {
    const credentials = new CredentialRegistry();
    registries.push(credentials);
    let issuedToken: string | undefined;
    const { context } = makeContext({
      credentials,
      session: {
        url: LOOPBACK_URL,
        issueCredential: (projectId, runId, generation) => {
          issuedToken = credentials.issue(projectId, runId, generation);
          return issuedToken;
        },
        revokeCredential: (runId, generation) => credentials.revoke(runId, generation),
        registerSessionSecret: () => { throw new Error('redaction registry unavailable'); },
      },
    });
    expect(() => coreSessionCredentialLaunchPart.contribute(context)).toThrow('redaction registry unavailable');
    expect(issuedToken).toBeTypeOf('string');
    expect(credentials.authenticate(issuedToken!)).toBeUndefined();
  });
});
