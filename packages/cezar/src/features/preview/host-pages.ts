import { attachedSchema, type BrowserHandle } from './browser-launch.ts';
import type { RunEntry } from './host-entry.ts';
import { PreviewSession } from './session.ts';

/** Squawk's own sessions on pages the agent opened (moved verbatim from `host.ts`). */

/** A session of Squawk's own on `targetId`, carrying the page's current URL. */
export async function openPageSession(entry: RunEntry, browser: BrowserHandle, targetId: string): Promise<{ session: PreviewSession; sessionId: string } | undefined> {
  const attached = await browser.connection.call('Target.attachToTarget', { targetId, flatten: true }, undefined, 15_000);
  const sessionId = attachedSchema.safeParse(attached.result).data?.sessionId;
  if (!sessionId) return undefined;
  let session: PreviewSession;
  try {
    session = await PreviewSession.create(browser.connection.session(sessionId), {
      onFirstFrame: viewer => viewer.send({ t: 'state', stage: 'streaming', adopted: false }),
      quality: () => entry.quality,
    });
  } catch {
    browser.connection.request('Target.detachFromTarget', { sessionId }, undefined, () => {});
    return undefined;
  }
  try {
    const info = await browser.connection.call('Target.getTargetInfo', { targetId }, undefined, 15_000);
    const url = (info.result as { targetInfo?: { url?: unknown } } | undefined)?.targetInfo?.url;
    if (typeof url === 'string' && url) session.url ??= url;
    return { session, sessionId };
  } catch (error) {
    session.close();
    throw error;
  }
}
