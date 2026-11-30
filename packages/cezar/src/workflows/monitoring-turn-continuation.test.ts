import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/fixture/fixture-runner.testkit.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { createMonitoringWebhookProbe } from '../features/webhooks/fetch.testkit.ts';
import { registerMonitoringPartition, setMonitoringWebhookFactory } from './monitoring-turn-rows.testkit.ts';

sealTestRunners(fixtureRunner);
setMonitoringWebhookFactory(createMonitoringWebhookProbe);

registerMonitoringPartition('continuation');
