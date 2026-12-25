import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { DevinRunner } from './devin-runner.ts';
import { onlyRunner, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeNativeSkillTriggers } from '../../core/runner-skill-trigger.testkit.ts';
import { devinRunner } from './definition.ts';
useRunners(onlyRunner(devinRunner, () => new DevinRunner()));
sealTestRunners();
describeNativeSkillTriggers('devin');
