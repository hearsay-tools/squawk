import type { HttpRouteContext, SquawkPluginApi } from '@hearsay-tools/squawk/plugin';

export const CONVERSATIONS_SETTINGS_READ_ROUTE = '/api/v1/p/:projectId/conversations/settings';
export const CONVERSATIONS_SETTINGS_WRITE_ROUTE = '/api/v1/p/:projectId/conversations/settings/save';
export const ALLOW_MESSAGING_FIELD_ID = 'allow-messaging';

const PATH_PATTERN = /^\/api\/v1\/p\/([^/]+)\/conversations\/settings(?:\/save)?$/;

function projectSegment(request: Request): string | undefined {
  return PATH_PATTERN.exec(new URL(request.url).pathname)?.[1];
}

function configUrl(segment: string): string {
  return `http://127.0.0.1/api/v1/p/${segment}/config`;
}

function parseAllowMessagingPatch(body: unknown): { ok: true; allowMessaging: boolean } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Expected a JSON object with a values map.' };
  }
  const values = (body as { values?: unknown }).values;
  if (!values || typeof values !== 'object' || Array.isArray(values)) {
    return { ok: false, error: 'Expected a values object.' };
  }
  const entries = Object.entries(values as Record<string, unknown>);
  if (entries.length !== 1 || entries[0]![0] !== ALLOW_MESSAGING_FIELD_ID || typeof entries[0]![1] !== 'boolean') {
    return { ok: false, error: `Expected boolean ${ALLOW_MESSAGING_FIELD_ID}.` };
  }
  return { ok: true, allowMessaging: entries[0]![1] };
}

async function handleRead(request: Request, context: HttpRouteContext): Promise<Response> {
  const segment = projectSegment(request);
  if (!segment) return Response.json({ error: 'Project not found.' }, { status: 404 });
  const response = await context.fetchApp(new Request(configUrl(segment), { method: 'GET', signal: request.signal }));
  if (!response.ok) return response;
  const config = (await response.json()) as { effectiveAllowMessaging?: unknown };
  const allowMessaging = typeof config.effectiveAllowMessaging === 'boolean' ? config.effectiveAllowMessaging : true;
  return Response.json({ values: { [ALLOW_MESSAGING_FIELD_ID]: allowMessaging } });
}

async function handleWrite(request: Request, context: HttpRouteContext): Promise<Response> {
  const segment = projectSegment(request);
  if (!segment) return Response.json({ error: 'Project not found.' }, { status: 404 });
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }
  const parsed = parseAllowMessagingPatch(body);
  if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
  const response = await context.fetchApp(new Request(configUrl(segment), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ allowMessaging: parsed.allowMessaging }),
    signal: request.signal,
  }));
  if (!response.ok) return response;
  return Response.json({ ok: true });
}

export function registerConversationsSettings(api: SquawkPluginApi): void {
  api.registerHttpRoute({
    id: 'conversations-settings-read',
    method: 'GET',
    path: CONVERSATIONS_SETTINGS_READ_ROUTE,
    handle: handleRead,
  });
  api.registerHttpRoute({
    id: 'conversations-settings-write',
    method: 'PATCH',
    path: CONVERSATIONS_SETTINGS_WRITE_ROUTE,
    handle: handleWrite,
  });
  api.registerCockpitSettingsSection({
    id: 'messaging',
    scope: 'project',
    order: 20,
    title: 'Messaging',
    description: 'Default peer task messaging access for new tasks in this project.',
    icon: 'message-square',
    kind: 'fields',
    readRoute: CONVERSATIONS_SETTINGS_READ_ROUTE,
    writeRoute: CONVERSATIONS_SETTINGS_WRITE_ROUTE,
    fields: [
      {
        id: ALLOW_MESSAGING_FIELD_ID,
        type: 'toggle',
        label: 'Allow task messaging',
        hint: 'Allow new tasks to discover, wait on, and message peer root tasks by default.',
        more: 'Applies to newly created tasks. Per-task flags (--messaging / --no-messaging), the New Task form, and automations can override this default. Supervisor-to-worker messaging always remains available.',
      },
    ],
  });
}
