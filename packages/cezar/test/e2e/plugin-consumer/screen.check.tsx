import assert from 'node:assert/strict';
import test from 'node:test';
import { hasUnsentInput, renderWithCockpitKit, trackTyping } from '@hearsay-tools/squawk/cockpit-kit/test';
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

test('a typed field counts as input a reload would lose, until its text is what it was', () => {
  const stop = trackTyping();
  const view = renderWithCockpitKit(<input aria-label="Title" defaultValue="saved" />);
  try {
    const field = view.getByLabelText('Title') as HTMLInputElement;
    const type = (text: string) => { field.value = text; field.dispatchEvent(new window.Event('input', { bubbles: true })); };
    field.focus();
    assert.equal(hasUnsentInput(), false);
    type('new');
    assert.equal(hasUnsentInput(), true);
    assert.equal(hasUnsentInput(view.container), true);
    type('saved');
    assert.equal(hasUnsentInput(), false);
  } finally {
    view.unmount();
    stop();
  }
});
