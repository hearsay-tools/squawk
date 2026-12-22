import assert from 'node:assert/strict';
import test from 'node:test';
import { renderWithCockpitKit } from '@hearsay-tools/squawk/cockpit-kit/test';
import Notes from './screen.tsx';

test('a screen and its test share one project scope and one request interceptor', async () => {
  const requests: string[] = [];
  const view = renderWithCockpitKit(<Notes />, {
    projectId: 'demo',
    // The route names no project, so only the shared ProjectScopeContext can.
    initialEntries: ['/'],
    routes: screen => screen,
    onPluginApi: request => { requests.push(`${request.method} ${request.url}`); return { text: 'stubbed' }; },
  });
  try {
    assert.equal((await view.findByText(/stubbed|Error/)).textContent, 'demo: stubbed');
    assert.deepEqual(requests, ['GET /api/v1/p/demo/notes']);
    assert.equal(view.getByText('Reload').closest('button')?.tagName, 'BUTTON');
  } finally {
    view.unmount();
  }
});
