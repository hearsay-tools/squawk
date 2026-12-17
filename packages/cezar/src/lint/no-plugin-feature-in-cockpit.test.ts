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
    "type T = import('@open-mercato/cezar-api-client').ReportsAppType;",
    "type U = import('@open-mercato/cezar-api-client/contract/reports').Report;",
  ])('blocks plugin feature import: %s', (code) => {
    expect(checkRule(noPluginFeatureInCockpit, PROD, code)).toHaveLength(1);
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
  ])('blocks capability read even in lib/capabilities.ts: %s', (code) => {
    expect(checkRule(noPluginFeatureInCockpit, 'packages/web/src/lib/capabilities.ts', code)).toHaveLength(1);
  });

  it.each([
    "const route = '/automations';",
    "const route = '/automations/new';",
    'const route = `/p/${id}/automations/${aid}`;',
    "const route = '/automation-log';",
    "const route = '/automation-checks';",
    "const route = '/reports';",
    "const route = '/reports/state';",
    'const route = `/api/v1/p/${id}/reports?page=1`;',
    'const topic = `reports:project:${projectId}`;',
    "const topic = 'reports:project:';",
    "const ev = 'automation-change';",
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

  it('allows core HTML report code, webhooks, prompt-templates drop, and generic UI states', () => {
    const allowed = [
      "import { reportTitle } from '@open-mercato/cezar-api-client/contract/report-title';",
      "import { HtmlReportFrame } from '@/components/html-report-frame';",
      "import { sanitizeHtmlReport } from '@/lib/html-report';",
      "import { ReportReader } from '@/routes/task-git/report-reader';",
      "import { ReportCards } from '@/routes/task-thread/report-cards';",
      "const paths = ['/tasks/:id/report', '/tasks/:id/report/:reportId', '/runs/:id/artifacts', '/runs/1/artifacts/a'];",
      'const taskReport = `/tasks/${id}/report/${reportId}`;',
      "const status = 'REPORT_MISSING';",
      "const webhook = 'webhook.report';",
      'const state = reduceWebhookReport(prev, event);',
      "if (id === 'create-automation') continue;",
      "const attrs = { 'data-reports-dirty': '', reportedState: true, reportReady: true };",
      "const cap = health.capabilities.webhooks;",
      "const cap2 = useCapabilityAvailable('webhooks');",
      'const text = "Set up automations or read your report";',
    ].join('\n');
    expect(checkRule(noPluginFeatureInCockpit, 'packages/web/src/lib/prompt-templates.ts', allowed)).toEqual([]);
  });

  it.each([
    'packages/web/src/routes/demo.test.tsx',
    'packages/web/src/routes/demo.spec.ts',
    'packages/web/src/routes/demo.testkit.ts',
    'packages/web/src/test/fixture.ts',
    'packages/cezar/src/features/reports/screen-src/reports-screen.tsx',
    'packages/cezar/src/features/automations/screen-src/index.tsx',
  ])('ignores test, testkit, and plugin screen-src file: %s', (file) => {
    const code = "import type { ReportsAppType } from '@open-mercato/cezar-api-client'; const x = run.automationId;";
    expect(checkRule(noPluginFeatureInCockpit, file, code)).toEqual([]);
  });
});
