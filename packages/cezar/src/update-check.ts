import { z } from 'zod';
import type { UpdateChannel } from '@open-mercato/cezar-contract/update-guidance';
import { isNewerVersion, parseUpdateVersion } from '@open-mercato/cezar-contract/version';
import { productIdentity } from './home/identity.ts';
import { verifiedInvocation, type Publication } from './update-check/provenance.ts';

const npmPackage = productIdentity().npmPackage;
const registry = `https://registry.npmjs.org/${encodeURIComponent(npmPackage)}`;
const tags = { stable: 'latest', nightly: 'nightly', dev: 'dev' };
const maxBytes = 1_048_576;
const metadata = z.object({
  name: z.literal(npmPackage), version: z.string().max(256), gitHead: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  dist: z.object({ integrity: z.string().regex(/^sha512-[A-Za-z0-9+/]{85}[AQgw]==$/), tarball: z.string().optional() }),
});

function validDay(day: string) {
  if (!/^[1-9]\d{7}$/.test(day)) return false;
  const date = `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6)}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

/** A version identifies the installed channel, not how or where it was built. */
export function installedChannel(version: string): UpdateChannel | null {
  const parsed = parseUpdateVersion(version);
  if (!parsed) return null;
  const [channel, ...ids] = parsed.pre;
  if (!channel) return 'stable';
  if (channel !== 'nightly' && channel !== 'dev') return null;
  if (channel === 'nightly' && !validDay(ids.shift() ?? '')) return null;
  if (ids.length > 2 || !/^[1-9]\d*$/.test(ids[0] ?? '')) return null;
  if (ids[1] && (!/^[1-9]\d*$/.test(ids[1]) || ids[1] === '1')) return null;
  return channel;
}

async function readJson(url: string, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const response = await fetch(url, { signal, credentials: 'omit', redirect: 'error', cache: 'no-store' });
  if (response.status !== 200 || response.redirected || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error('No update record');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new Error('Update record too large');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    void reader.cancel().catch(() => {});
  }
}

function publication(data: unknown, channel: UpdateChannel): Publication | null {
  const { version, dist, gitHead } = metadata.parse(data);
  if (installedChannel(version) !== channel || version.includes('+')) return null;
  if ((channel === 'dev' || dist.tarball !== undefined) && dist.tarball !== `https://registry.npmjs.org/${npmPackage}/-/squawk-${version}.tgz`) return null;
  return { version, integrity: dist.integrity, commit: gitHead ?? '' };
}

export type UpdateBuild = Publication & { invocation?: string };

/** Resolve only the requested tag. One deadline covers headers, bodies and all proof reads. */
export async function resolveUpdate(channel: UpdateChannel): Promise<UpdateBuild | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), channel === 'dev' ? 12_000 : 3_000);
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('Update lookup timed out')), { once: true });
  });
  const read = (url: string) => Promise.race([readJson(url, controller.signal), deadline]);
  try {
    const build = publication(await read(`${registry}/${tags[channel]}`), channel);
    if (!build || channel !== 'dev') return build;
    if (!build.commit) return null;
    const exact = publication(await read(`${registry}/${build.version}`), channel);
    if (exact?.version !== build.version || exact.commit !== build.commit || exact.integrity !== build.integrity) return null;
    const invocation = await verifiedInvocation(build, read);
    return invocation ? { ...build, invocation } : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Startup discovery stays silent on registry failure. */
export async function checkForUpdate(current: string): Promise<string | null> {
  const build = await resolveUpdate('stable');
  return build && isNewerVersion(build.version, current) ? build.version : null;
}
