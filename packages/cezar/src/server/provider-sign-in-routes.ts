import { Hono } from 'hono';
import { providerConnectSchema, providerSignInParamsSchema, providerSignInRedirectSchema } from '@open-mercato/cezar-contract/provider-requests';
import { recheckProfile } from './providers-routes.ts';
import type { WorkspaceEventBus } from './server-types.ts';
import { productIdentity } from '../home/identity.ts';
import { registeredRunnerId, runnerDefinition } from '../core/runner-registry.ts';
import type { ResolvedAgentProfile } from '../workspace/agent-profiles.ts';
import type { ProviderAuthService } from '../core/provider-auth.ts';
import { jsonZodValidator, paramZodValidator } from './validators.ts';
import { ProviderSignIns } from './provider-sign-ins.ts';
import { BrowserSignInStartError } from '../core/browser-sign-in-error.ts';

export function createProviderSignInRoutes(options: {
  settingsAdmin(): boolean;
  resolve(provider: string, profileId?: string): Promise<{ profile: ResolvedAgentProfile } | { error: string }>;
  auth: ProviderAuthService;
  invalidateModels(provider: string): void;
  signIns?: ProviderSignIns;
  workspaceEvents?: WorkspaceEventBus;
}) {
  const signIns = options.signIns ?? new ProviderSignIns();
  return new Hono()
    .use('/providers/sign-in/*', async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (!options.settingsAdmin()) return c.json({ error: `Browser sign-in is disabled on this remote cockpit. Run \`${productIdentity().command} remote-settings enable\` on the host to allow it.` }, 409);
      await next();
    })
    .post('/providers/sign-in/start', jsonZodValidator(providerConnectSchema, { runners: { ids: ['provider'] } }), async c => {
      const body = c.req.valid('json');
      const provider = registeredRunnerId(body.provider);
      const loader = runnerDefinition(provider).loadBrowserSignIn;
      if (!loader) return c.json({ error: 'This runner has no browser sign-in flow.' }, 409);
      const resolved = await options.resolve(provider, body.profileId);
      if ('error' in resolved) return c.json({ error: resolved.error }, 400);
      const profile = resolved.profile;
      const observed = options.auth.runtimeFailureGeneration(provider, profile.id);
      try {
        const result = await signIns.start(JSON.stringify([provider, profile.id, profile.path]),
          async () => (await loader())(profile.isDefault ? undefined : profile.path),
          async () => {
            const current = await options.resolve(provider, profile.id);
            const active = options.auth.runtimeFailureGeneration(provider, profile.id);
            if ('error' in current || current.profile.path !== profile.path
              || (active !== undefined && active !== observed)) {
              throw new Error('The sign-in target changed.');
            }
            options.invalidateModels(provider);
            const status = await recheckProfile(options.auth, profile, options.workspaceEvents);
            if (status.status !== 'connected') throw new Error('Could not verify sign-in.');
          });
        return c.json(result);
      } catch (error) {
        return c.json({ error: error instanceof BrowserSignInStartError ? error.message : 'Browser sign-in could not start. Check the installation and try again.' }, 409);
      }
    })
    .get('/providers/sign-in/:id', paramZodValidator(providerSignInParamsSchema), c => {
      const result = signIns.get(c.req.valid('param').id);
      return result ? c.json(result) : c.json({ error: 'Sign-in expired. Start a new sign-in.' }, 404);
    })
    .post('/providers/sign-in/:id/redirect', paramZodValidator(providerSignInParamsSchema), jsonZodValidator(providerSignInRedirectSchema), async c => {
      try {
        const result = await signIns.redirect(c.req.valid('param').id, c.req.valid('json').redirectUrl);
        return result ? c.json(result) : c.json({ error: 'Sign-in expired. Start a new sign-in.' }, 404);
      } catch { return c.json({ error: 'The code could not be accepted. Paste the code or the full page address from this sign-in, or start a new sign-in.' }, 409); }
    })
    .delete('/providers/sign-in/:id', paramZodValidator(providerSignInParamsSchema), async c => {
      const result = await signIns.cancel(c.req.valid('param').id);
      return result ? c.json(result) : c.json({ error: 'Sign-in expired. Start a new sign-in.' }, 404);
    });
}
