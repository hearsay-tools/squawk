import { describeUiMapperRobustness } from '../../core/ui-mapper-robustness.testkit.ts';
import { uiMapperRow } from './ui-mapper-row.testkit.ts';

describeUiMapperRobustness('claude', 2, uiMapperRow);
