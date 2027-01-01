import { Hono } from 'hono';
import { updateGuidanceRequestSchema } from '@open-mercato/cezar-contract/update-guidance';
import type { Home } from '../home/home.ts';
import { readRemoteSettings } from '../remote-settings.ts';
import { createUpdateReview, type UpdateSource } from '../update-check/review.ts';
import { isLoopbackHost } from './capabilities.ts';
import { jsonZodValidator } from './validators.ts';

type Context = {
  source: UpdateSource | undefined;
  generation: string;
  capabilities: () => { settingsAdmin: boolean; localHandoff: boolean };
  port: (() => number | undefined) | undefined;
  bindHost: string | undefined;
  home: Home;
};

function authority(ctx: Context) {
  const port = ctx.port?.();
  if (!port || !isLoopbackHost(ctx.bindHost)) return null;
  const caps = ctx.capabilities();
  if (!caps.settingsAdmin) return null;
  const grant = caps.localHandoff ? 'local' : readRemoteSettings(process.env, ctx.home).grants.find(g => g.port === port)?.enabledAt;
  return grant ? `${ctx.generation}:${port}:${grant}` : null;
}

function refusal(ctx: Context) {
  const port = ctx.port?.();
  if (port && isLoopbackHost(ctx.bindHost) && !ctx.capabilities().settingsAdmin) {
    return `Ask the host operator to run hsq remote-settings enable --port ${port}.`;
  }
  return 'Review unavailable. Start a new review as an administrator on this server.';
}

export function createUpdateGuidanceRoutes(ctx: Context) {
  const review = ctx.source && createUpdateReview({ ...ctx.source, access: () => authority(ctx) });
  return new Hono().post('/update-guidance',
    async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (c.req.header('x-hsq-direct') !== '1') return c.json({ error: 'Direct requests only.' }, 409);
      await next();
    },
    jsonZodValidator(updateGuidanceRequestSchema, { message: 'Invalid review request.' }),
    async c => {
      const answer = await review?.(c.req.valid('json'), c.req.raw.signal);
      if (!answer) return c.json({ error: refusal(ctx) }, 409);
      return c.json(answer, 200);
    });
}
