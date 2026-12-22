import { describe, expect, it } from 'vitest';
import { checkRule } from './ast-rule.testkit.ts';
import { noPluginFeatureInCockpit } from './no-plugin-feature-in-cockpit.ts';

const PROD = 'packages/web/src/routes/demo.tsx';

describe('cez/no-plugin-feature-in-cockpit', () => {
  it.each([
    "import { x } from '@open-mercato/cezar-api-client/contract/automation-constants';",
    "import type { Automation } from '@open-mercato/cezar-contract/automations';",
    "import { x } from '@open-mercato/cezar-api-client/contract/reports';",
    "import { x } from '@open-mercato/cezar-api-client/contract/reports-constants';",
    "import type { Report } from '@open-mercato/cezar-contract/reports';",
    "import { x } from '@open-mercato/cezar-contract/reports-constants';",
    "import { useTaskReports } from '@/api/reports';",
    "import { ReportsFence } from '@/api/reports-live';",
    "import { useTaskReports } from '../api/reports';",
    "import { ReportsFence } from '../api/reports-live.ts';",
    "const mod = import('@/api/reports');",
    "export { x } from '@/api/reports-live';",
    "import type { AutomationsAppType } from '@open-mercato/cezar-api-client';",
    "import type { ReportsAppType } from '@open-mercato/cezar-api-client';",
    "import type { AutomationsRoutesSchema } from '@open-mercato/cezar-api-client';",
    "import type { ReportsRoutesSchema } from '@open-mercato/cezar-api-client';",
    "import type { Automation } from '@open-mercato/cezar-api-client';",
    "import type { AutomationDefinition } from '@open-mercato/cezar-api-client';",
    "import type { AutomationsResponse } from '@open-mercato/cezar-api-client';",
    "import type { AutomationCreateRequest } from '@open-mercato/cezar-contract';",
    "import { AUTOMATION_EVENTS } from '@open-mercato/cezar-contract';",
    "import { isAutomationTask } from '@open-mercato/cezar-contract';",
    "import type { OnceStatus } from '@open-mercato/cezar-contract';",
    "import type { Automation as AutoDef } from '@open-mercato/cezar-api-client';",
    "import type { Report } from '@open-mercato/cezar-api-client';",
    "import type { ReportsResponse } from '@open-mercato/cezar-api-client';",
    "import type { ReportsState } from '@open-mercato/cezar-contract';",
    "import type { ReportsQuery } from '@open-mercato/cezar-api-client';",
    "import { findReportById } from '@open-mercato/cezar-contract';",
    "export type { ReportsResponse } from '@open-mercato/cezar-api-client';",
    "type T = import('@open-mercato/cezar-api-client').ReportsAppType;",
    "type U = import('@open-mercato/cezar-api-client/contract/reports').Report;",
    "type V = import('@open-mercato/cezar-api-client').ReportsState;",
    "type W = import('@open-mercato/cezar-contract').AutomationDefinition;",
    "import type * as Contract from '@open-mercato/cezar-contract'; type A = Contract.Automation;",
    "import * as Api from '@open-mercato/cezar-api-client'; const fn = Api.findReportById;",
    "import * as Api from '@open-mercato/cezar-api-client'; const { ReportsResponse } = Api;",
  ])('blocks plugin feature import: %s', (code) => {
    expect(checkRule(noPluginFeatureInCockpit, PROD, code)).toHaveLength(1);
  });

  it('reports every blocked specifier in a barrel import', () => {
    const code = "import type { Report, ReportsResponse, Automation } from '@open-mercato/cezar-api-client';";
    expect(checkRule(noPluginFeatureInCockpit, PROD, code)).toHaveLength(3);
  });

  it.each([
    'const x = health.capabilities.automations;',
    'const x = health?.capabilities?.reports;',
    'const x = capabilities["automations"];',
    'const x = capabilities?.[`reports`];',
    'const { automations } = capabilities;',
    'const { reports: hasReports } = health?.capabilities ?? {};',
    'const { capabilities: { automations } } = health;',
    'function read({ capabilities: { reports } = {} }: { capabilities?: { reports?: boolean } }) { return reports; }',
    "const state = useCapabilityAvailability('automations');",
    "const state = useCapabilityAvailability('reports');",
    "const ok = useCapabilityAvailable('automations');",
    "const ok = useCapabilityAvailable('reports');",
    "const ok = useCapabilityAvailable('auto' + 'mations');",
    'const caps = health.capabilities; const ok = caps.automations;',
    "const caps = health?.capabilities ?? {}; const ok = caps['reports'];",
    'const caps = health?.capabilities ?? {}; const { reports } = caps;',
    'const caps = health?.capabilities ?? {}; const { automations: enabled } = caps;',
    'const { capabilities: caps } = health; const ok = caps.automations;',
    'let caps; caps = health.capabilities; const ok = caps.reports;',
    'const caps = health.capabilities as Record<string, boolean>; const copy = caps ?? {}; const ok = copy.automations;',
    "const caps = health.capabilities; const ok = caps['auto' + 'mations'];",
  ])('blocks capability read even in lib/capabilities.ts: %s', (code) => {
    expect(checkRule(noPluginFeatureInCockpit, 'packages/web/src/lib/capabilities.ts', code)).toHaveLength(1);
  });

  it.each([
    "const match = origin === 'automations';",
    "const match = label.id === 'automation';",
    "const match = group.id === 'reports';",
    'const el = <button data-origin="automations" />;',
    'const id = `automations`;',
    'const id = `automation`;',
    'const id = `reports`;',
    "const id = 'auto' + 'mations';",
    "const id = 're' + 'ports';",
    "type Origin = 'all' | 'direct' | 'automations';",
  ])('blocks feature ID literals: %s', (code) => {
    expect(checkRule(noPluginFeatureInCockpit, PROD, code)).toHaveLength(1);
  });

  it.each([
    "const route = '/automations';",
    "const route = '/automations/new';",
    "const route = '/auto' + 'mations/new';",
    "const route = '/auto' + 'ma' + 'tions';",
    "const route = '/automations' + '/new';",
    'const route = `/p/${id}/automations/${aid}`;',
    "const route = '/automation-log';",
    "const route = '/automation-checks';",
    "const route = '/reports';",
    "const route = '/reports/state';",
    "const route = '/re' + 'ports/state';",
    'const route = `/api/v1/p/${id}/reports?page=1`;',
    'const topic = `reports:project:${projectId}`;',
    "const topic = 'reports:project:';",
    "const topic = 'reports:' + 'project:' + id;",
    "const ev = 'automation-change';",
    "const ev = 'automation-' + 'change';",
  ])('blocks feature API paths, routes, topics, and events: %s', (code) => {
    expect(checkRule(noPluginFeatureInCockpit, PROD, code)).toHaveLength(1);
  });

  it.each([
    'const id = run.automationId;',
    'const trigger = run.automationTrigger;',
    'const flag = isAutomationTask(run);',
    'const ok = automationsAvailable(health);',
    'const state = useAutomationsAvailability();',
    'const ok = useAutomationsAvailable();',
    'const ok = reportsAvailable(health);',
    'const state = reportsAvailability(health);',
    'const state = useReportsAvailability();',
    'const id = run["automationId"];',
    'const { automationId } = run;',
    "type Id = RunSummary['automationId'];",
  ])('blocks feature run fields and identifiers: %s', (code) => {
    expect(checkRule(noPluginFeatureInCockpit, PROD, code)).toHaveLength(1);
  });

  it.each([
    "import type { WebhooksAppType as Client } from '@open-mercato/cezar-api-client';",
    "import type { WebhooksRoutesSchema } from '@open-mercato/cezar-api-client';",
    "import type { ProjectWebhook } from '@open-mercato/cezar-api-client';",
    "import type { WebhookTrigger } from '@open-mercato/cezar-api-client';",
    "import { WEBHOOK_TRIGGERS } from '@open-mercato/cezar-contract';",
    "import type { ProjectWebhook } from '@open-mercato/cezar-api-client/contract/projects';",
    "import { WEBHOOK_TRIGGERS } from '@open-mercato/cezar-api-client/contract/attention-constants';",
    "import type { NotifyRunInput } from '@open-mercato/cezar-contract';",
    "import type * as Api from '@open-mercato/cezar-api-client'; type W = Api.ProjectWebhook;",
    "import type * as Projects from '@open-mercato/cezar-api-client/contract/projects'; type W = Projects.ProjectWebhook;",
    "type W = Project['webhooks'];",
    "import { x } from '@open-mercato/cezar-api-client/webhooks-routes';",
    "import { x } from '@/lib/webhook';",
    "import { x } from '../lib/webhook.ts';",
    "import { x } from '@/routes/settings/webhooks/editor';",
    "import { x } from './settings/webhooks-card';",
    "import { x } from './task-thread/handoff-action.tsx';",
    "const cap = health.capabilities.webhooks;",
    'const caps = health?.capabilities ?? {}; const ok = caps.webhooks;',
    'const { webhooks: enabled } = capabilities;',
    "const cap2 = useCapabilityAvailable('webhooks');",
    "useCapabilityAvailability('webhooks');",
    "const webhook = 'webhook.report';",
    "const event = 'webhook.' + 'dry-run';",
    "caseName('webhook.failed');",
    "caseName('webhook.delivered');",
    'fetch(`/projects/${id}/webhooks`);',
    "fetch('/webhook/test');",
    "fetch('/agent-webhooks?test');",
    'fetch(`/runs/${id}/notify`);',
    "client.api.v1.projects[':projectId'].webhooks.$get({ param: { projectId } });",
    "client.api.v1.projects[':projectId']['webhooks'].$post({ param: { projectId } });",
    "client.api.v1.projects[':projectId'].webhook.test.$post({ param: { projectId } });",
    "client.api.v1.p[':projectId']['agent-webhooks'].$get();",
    "client.api.v1.p[':projectId'].runs[':id'].notify.$post({ param: { id }, json: {} });",
    'run.notify;', 'props.run?.["notify"];', 'const { notify } = run;',
    'task.notify;', 'item?.["notify"];', 'const { notify } = task;',
    'const body = { notify: true };', 'const body = { notify: false };', 'const body = { notify };',
    'const el = <HandoffDialog />;',
    ...['webhooksAvailability', 'webhooksAvailabilityQuery', 'webhooksAvailable', 'useWebhooksAvailability',
      'useNotifyRun', 'notifyRun', 'useNotifyWebhook', 'taskWebhooks', 'webhookLabel', 'webhookNames',
      'ProjectWebhooksField', 'NotifyingStatus', 'HandoffDialog'].map(name => `${name}();`),
  ])('blocks Webhooks: %s', code => {
    expect(checkRule(noPluginFeatureInCockpit, PROD, code)).toHaveLength(1);
  });

  it.each([
    ['capabilities', 'const w = health.capabilities.webhooks;'],
    ['prompt-templates', "const hook = 'webhook.report';"],
  ])('rejects Webhooks even in lib/%s.ts', (file, code) => {
    expect(checkRule(noPluginFeatureInCockpit, `packages/web/src/lib/${file}.ts`, code)).toHaveLength(1);
  });

  it('allows core HTML report code, prompt-templates drop, and generic UI states', () => {
    const allowed = [
      "const policy = card.notify; const { notify } = card; const { card: { notify: nested } } = wrapper; const draft = { notify: 'while-open' };",
      "getRunHandoff('/runs/:id/handoff'); useRunHandoff('Notes / handoff');",
      'const github = "gh-handoff-action";',
      "import { reportTitle } from '@open-mercato/cezar-api-client/contract/report-title';",
      "import { reportTitle } from '@open-mercato/cezar-api-client';",
      "import type { HealthResponse, RunSummary, WorkerChangeReport, SendAgentReportInput } from '@open-mercato/cezar-api-client';",
      "import type { Report } from './local-report';",
      "import { HtmlReportFrame } from '@/components/html-report-frame';",
      "import { sanitizeHtmlReport } from '@/lib/html-report';",
      "import { ReportReader } from '@/routes/task-git/report-reader';",
      "import { ReportCards } from '@/routes/task-thread/report-cards';",
      "const paths = ['/tasks/:id/report', '/tasks/:id/report/:reportId', '/runs/:id/artifacts', '/runs/1/artifacts/a'];",
      'const taskReport = `/tasks/${id}/report/${reportId}`;',
      "const kind = 'report';",
      "const status = 'REPORT_MISSING';",
      'const state = reduceWebhookReport(prev, event);',
      "if (id === 'create-automation') continue;",
      "const attrs = { 'data-reports-dirty': '', reportedState: true, reportReady: true };",
      'const caps = health?.capabilities ?? {}; const { localHandoff } = caps;',
      'function shadowed(h: any, other: any) { const caps = h.capabilities; { const caps = other; return caps.automations; } }',
      'function shadowedParam(h: any) { const caps = h.capabilities; function read(caps: { reports: number }) { return caps.reports; } return read({ reports: 1 }); }',
      'function shadowedDestructuredParam(h: any) { const caps = h.capabilities; const fn = ({ caps }: { caps: { automations: boolean } }) => caps.automations; return fn({ caps: { automations: true } }); }',
      "import type * as Contract from '@open-mercato/cezar-contract'; type H = Contract.HealthResponse;",
      'const text = "Set up automations or read your report";',
    ].join('\n');
    expect(checkRule(noPluginFeatureInCockpit, 'packages/web/src/lib/prompt-templates.ts', allowed)).toEqual([]);
    expect(checkRule(noPluginFeatureInCockpit, PROD, 'const el = <div data-slot="report">Manage automations and reports</div>;')).toEqual([]);
  });

  it.each([
    'packages/web/src/routes/demo.test.tsx',
    'packages/web/src/routes/demo.spec.ts',
    'packages/web/src/routes/demo.testkit.ts',
    'packages/web/src/test/fixture.ts',
    'packages/cezar/src/features/webhooks/screen-src/webhooks-section.tsx',
    'packages/cezar/src/features/automations/screen-src/index.tsx',
  ])('ignores test, testkit, and plugin screen-src file: %s', (file) => {
    const code = "import type { ReportsAppType } from '@open-mercato/cezar-api-client'; const x = run.automationId;";
    expect(checkRule(noPluginFeatureInCockpit, file, code)).toEqual([]);
  });
});
