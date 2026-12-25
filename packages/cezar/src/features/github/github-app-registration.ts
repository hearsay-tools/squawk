/**
 * A new GitHub App from a manifest (spec 2026-12-23-github-logins). The browser posts the manifest to
 * GitHub, the user clicks Create there, and GitHub sends back a code that gives the key once. The code
 * and the reply are secrets: no error here repeats a part of them, or the text of GitHub.
 */
import { z, type ForgeLoginApp } from '@hearsay-tools/squawk/plugin';
import { GithubAppRequestError, type GithubAppReply } from './github-app-request.ts';

/** The public page of Squawk. GitHub shows it with the App, so it is never the address of this cockpit. */
const HOMEPAGE = 'https://github.com/hearsay-tools/squawk';
/** It goes into the path of a request, so nothing that can change the path gets there. */
const CODE_RE = /^[A-Za-z0-9_-]{1,128}$/;

/** The reply also has `client_secret` and `webhook_secret`. The parser drops them. */
const createdSchema = z.object({
  id: z.number().int().positive(),
  pem: z.string().min(1).max(16_384),
  owner: z.object({ login: z.string().min(1).max(100) }).optional().catch(undefined),
});
const accountSchema = z.object({ type: z.enum(['User', 'Organization']) });

type Registration = NonNullable<ForgeLoginApp['registration']>;

export function githubAppRegistration(ask: (method: 'GET' | 'POST', path: string) => Promise<GithubAppReply>): Registration {
  return {
    form({ name, organization, permissions, state }) {
      const account = organization === undefined ? '' : `/organizations/${encodeURIComponent(organization)}`;
      return {
        action: `https://github.com${account}/settings/apps/new?state=${encodeURIComponent(state)}`,
        // No webhook, no events and no user authorization: Squawk uses none.
        manifest: { name, url: HOMEPAGE, public: false, default_permissions: permissions },
      };
    },
    async exchange(code) {
      if (!CODE_RE.test(code)) return null;
      const { status, body } = await ask('POST', `/app-manifests/${encodeURIComponent(code)}/conversions`);
      if (status === 404 || status === 422) return null;
      if (status !== 201) throw new GithubAppRequestError(`GitHub did not give the key of the new App (HTTP ${status})`, status);
      const created = createdSchema.safeParse(body);
      return created.success ? { appId: created.data.id, privateKey: created.data.pem, owner: created.data.owner?.login } : null;
    },
    async accountType(name) {
      const { status, body } = await ask('GET', `/users/${encodeURIComponent(name)}`);
      const account = status === 200 ? accountSchema.safeParse(body).data : undefined;
      return account && (account.type === 'User' ? 'user' : 'organization');
    },
  };
}
