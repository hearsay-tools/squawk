const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { parse } = require('yaml');

const source = readFileSync(join(__dirname, '../workflows/refresh-test-durations.yml'), 'utf8');
const workflow = parse(source);
const { measure, propose } = workflow.jobs;

test('daily refresh runs unattended with a read-only measurement and a guarded PR writer', () => {
  assert.deepEqual(workflow.on.schedule, [{ cron: '25 4 * * *' }]);
  assert.equal(workflow.on.workflow_dispatch.inputs.dry_run.default, true);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(measure.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(propose.permissions, { contents: 'write', checks: 'read', 'pull-requests': 'read' });
  assert.match(propose.if, /github.ref == 'refs\/heads\/main'/);
  assert.match(propose.if, /github.event_name == 'schedule'/);
  assert.match(propose.if, /github.event_name == 'workflow_dispatch' && inputs.dry_run == false/);
  assert.match(propose.if, /needs.measure.outputs.changed == 'true'/);
  assert.equal(propose.needs, 'measure');
  assert.equal(workflow.on.pull_request_target, undefined);
  assert.equal(workflow.on.merge_group, undefined);
  assert.equal(workflow.concurrency['cancel-in-progress'], false);
});

test('refresh artifacts carry only the manifests, and app-authored PRs receive normal CI', () => {
  const upload = measure.steps.find(step => step.name === 'Upload refreshed manifests');
  const download = propose.steps.find(step => step.name === 'Download refreshed manifests');
  assert.equal(upload.with.name, download.with.name);
  assert.equal(upload.with['include-hidden-files'], true);
  assert.equal(download.with.path, '.github');
  assert.deepEqual(upload.with.path.trim().split('\n'), ['.github/cockpit-test-durations.json', '.github/test-durations.json']);
  assert.equal(measure.steps.find(step => step.id === 'refresh').run, 'node .github/scripts/refresh-test-durations.mjs');
  const open = propose.steps.find(step => step.name === 'Open the refresh PR');
  assert.equal(open.env.GH_TOKEN, '${{ steps.app.outputs.token }}');
  assert.match(open.run, /gh pr create .*--base main --head/);
  assert.doesNotMatch(open.run, /--draft|gh pr merge/);
  const app = propose.steps.find(step => step.id === 'app');
  assert.equal(app.with['permission-pull-requests'], 'write');
  assert.equal(app.with['permission-contents'], undefined);
  for (const step of [...measure.steps, ...propose.steps].filter(step => step.uses)) {
    assert.match(step.uses, /^(?:[\w-]+\/[\w-]+@[0-9a-f]{40}|\.\/\.github\/actions\/node-dist)$/);
  }
});

test('a newer refresh replaces every open refresh PR except one the merge queue holds', () => {
  const ids = propose.steps.map(step => step.id ?? step.name);
  assert.ok(ids.indexOf('app') < ids.indexOf('existing'));
  const existing = propose.steps.find(step => step.id === 'existing');
  assert.equal(existing.env.GH_TOKEN, '${{ steps.app.outputs.token }}');
  assert.match(existing.run, /test "\$\{APP_SLUG\}\[bot\]" = "\$EXPECTED_LOGIN"/);
  assert.match(existing.run, /--paginate/);
  assert.match(existing.env.OPEN_PRS_QUERY, /pullRequests\(states: OPEN, baseRefName: "main", first: 100, after: \$endCursor\)/);
  assert.match(existing.env.OPEN_PRS_QUERY, /isInMergeQueue isCrossRepository author \{ login \}/);
  assert.match(existing.run, /select\(\.isCrossRepository == false and \.author\.login == env\.APP_SLUG\)/);
  assert.match(existing.run, /-f query="\$OPEN_PRS_QUERY"/);
  assert.match(existing.run, /startswith\("ci\/test-duration-refresh-"\)/);
  assert.match(existing.run, /if \[ "\$in_queue" = true \]; then queued=true; continue; fi/);
  assert.match(existing.run, /gh pr close "\$number"/);
  assert.match(existing.run, /git push origin --delete "\$branch"/);
  for (const step of propose.steps.slice(ids.indexOf('existing') + 1)) {
    assert.equal(step.if, "steps.existing.outputs.queued == 'false'", step.name);
  }
});

test('the refresh PR arms squash auto-merge only after CodeRabbit finishes and the arming guard agrees', () => {
  const ids = propose.steps.map(step => step.id ?? step.name);
  assert.ok(ids.indexOf('Open the refresh PR') < ids.indexOf('arm-app'));
  assert.deepEqual(propose.permissions, { contents: 'write', checks: 'read', 'pull-requests': 'read' });
  assert.equal(propose.steps[1].uses, './.github/actions/node-dist');
  assert.match(propose.steps[2].uses, /^actions\/setup-node@/);
  assert.equal(propose.steps[2].with['node-version-file'], '.node-version');
  const armApp = propose.steps.find(step => step.id === 'arm-app');
  assert.equal(armApp['continue-on-error'], true);
  assert.equal(armApp.with['permission-contents'], 'write');
  assert.equal(armApp.with['permission-pull-requests'], 'write');
  const arm = propose.steps.find(step => step.name === 'Arm auto-merge');
  assert.equal(arm['continue-on-error'], undefined);
  assert.equal(arm.env.GH_TOKEN, '${{ github.token }}');
  assert.equal(arm.env.ARM_TOKEN, '${{ steps.arm-app.outputs.token }}');
  assert.equal(arm.env.BRANCH, propose.steps.find(step => step.name === 'Open the refresh PR').env.BRANCH);
  assert.match(arm.run, /if \[ -z "\$ARM_TOKEN" \]; then\n\s+echo '::warning::[^\n]+'\n\s+exit 0/);
  // Runs are counted before the guard reads them, and arming needs a CodeRabbit run.
  const count = arm.run.indexOf('check_name=CodeRabbit');
  const guard = arm.run.indexOf('node .ai/skills/auto-merge/arm-check.mjs --pr "$number" --head "$head"');
  assert.ok(count > 0 && count < guard);
  assert.match(arm.run, /\[ "\$runs" -gt 0 \] && break/);
  assert.match(arm.run, /grep -q '\^WAIT\$'/);
  assert.match(arm.run, /GH_TOKEN="\$ARM_TOKEN" gh pr merge "\$number" --repo "\$GITHUB_REPOSITORY" --auto --squash --match-head-commit "\$head"$/m);
});
