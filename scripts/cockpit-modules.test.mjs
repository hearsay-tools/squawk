import assert from 'node:assert/strict';
import test from 'node:test';
import { COCKPIT_MODULES } from '../packages/cezar/src/plugin/cockpit-modules.ts';
import config from '../packages/web/vite.config.ts';
import { COCKPIT_MODULES as REPORTS_MODULES } from '../plugins/reports/build.mjs';

// `hsq plugins build` and `check` read COCKPIT_MODULES. These two lists stay apart from it: the import
// map also names the files, and the Reports package builds outside this repository.
test('the cockpit supplies the modules that plugins leave out of their screens', () => {
  const plugin = config.plugins.flat().find(item => item?.name === 'cockpit-import-map');
  const [script] = plugin.transformIndexHtml.handler('', {});
  assert.deepEqual(Object.keys(JSON.parse(script.children).imports), COCKPIT_MODULES);
});

test('Reports leaves out the same modules', () => assert.deepEqual(REPORTS_MODULES, COCKPIT_MODULES));
