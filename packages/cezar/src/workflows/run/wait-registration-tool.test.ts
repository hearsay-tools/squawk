import '../../features/pull-requests/boot.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { describe, expect, it } from 'vitest';
import { WAIT_KIND, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { PrWaitError, PrWaitRefusal } from '../../core/forge-pr-wait.ts';
import { waitErrorMessage } from '../../ci-wait/errors.ts';
import type { ToolHost } from './squawk-tools.ts';
import { registrationToolHandler } from './wait-registration-tool.ts';

function hostRefusing(error: unknown): ToolHost {
  return {
    store: { getRun: () => undefined },
    registerWait: async () => { throw error; },
  } as unknown as ToolHost;
}

const request = { kind: WAIT_KIND.pr, pr: 'https://git.example.com/o/r/pulls/7', until: 'checks' } as const;

describe('PR wait refusals (spec 2026-11-28-forge-plugin-seam, decision 4)', () => {
  it('quotes the refusal that names the forge and what it lacks', async () => {
    const refusal = new PrWaitRefusal('unsupported_host', 'Forge `fake` cannot report checks.');
    const answer = await registrationToolHandler('run', 'g', hostRefusing(refusal))(request, WAIT_VIA.squawk_wait, new AbortController().signal);
    expect(answer.answer).toMatchObject({ ok: false, code: 'unsupported_host', message: 'Forge `fake` cannot report checks.' });
  });

  it('names the field of a PR address no forge accepts', async () => {
    const error = new PrWaitError('invalid_request', 'raw text the agent never reads');
    const answer = await registrationToolHandler('run', 'g', hostRefusing(error))(request, WAIT_VIA.squawk_wait, new AbortController().signal);
    expect(answer.answer).toMatchObject({ ok: false, code: 'invalid_request', message: '`pr` must be an HTTPS pull request URL (kind "pr").' });
  });

  it('keeps the fixed message for any other error with a wait code', async () => {
    const error = new PrWaitError('unsupported_host', 'raw text the agent never reads');
    const answer = await registrationToolHandler('run', 'g', hostRefusing(error))(request, WAIT_VIA.squawk_wait, new AbortController().signal);
    expect(answer.answer).toMatchObject({ ok: false, code: 'unsupported_host', message: waitErrorMessage('unsupported_host') });
  });
});
