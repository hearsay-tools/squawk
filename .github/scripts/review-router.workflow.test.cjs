'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('yaml');

const workflowPath = path.resolve(__dirname, '../workflows/review-router.yml');
const workflow = yaml.parse(fs.readFileSync(workflowPath, 'utf8'));

test('review-router triggers only on completed check_run and manual workflow_dispatch', () => {
  assert.deepEqual(Object.keys(workflow.on), ['check_run', 'workflow_dispatch']);
  assert.deepEqual(workflow.on.check_run, { types: ['completed'] });
  assert.deepEqual(workflow.on.workflow_dispatch.inputs.provider.options, ['auto', 'cubic', 'greptile', 'codex']);
});

test('review-router runs only for neutral CodeRabbit check runs or manual dispatch', () => {
  const { route } = workflow.jobs;
  assert.match(route.if, /github\.event_name == 'workflow_dispatch'/);
  assert.match(route.if, /github\.event\.check_run\.app\.slug == 'coderabbitai'/);
  assert.match(route.if, /github\.event\.check_run\.conclusion == 'neutral'/);
});

test('review-router uses least-privilege permissions and default-branch checkout', () => {
  assert.deepEqual(workflow.permissions, {});
  const { route } = workflow.jobs;
  assert.deepEqual(route.permissions, {
    contents: 'read',
    'pull-requests': 'read',
    checks: 'read',
    issues: 'read',
  });
  const checkout = route.steps[0];
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.equal(checkout.with.ref, '${{ github.event.repository.default_branch }}');
  assert.equal(checkout.with['persist-credentials'], false);
});

test('review-router passes REVIEW_ROUTER_TOKEN and REVIEW_ROUTER_ORDER via env to pinned github-script', () => {
  const step = workflow.jobs.route.steps[1];
  assert.match(step.uses, /^actions\/github-script@[0-9a-f]{40}$/);
  assert.equal(step.env.REVIEW_ROUTER_TOKEN, '${{ secrets.REVIEW_ROUTER_TOKEN }}');
  assert.equal(step.env.REVIEW_ROUTER_ORDER, '${{ vars.REVIEW_ROUTER_ORDER }}');
});
