import { mapper } from '../../core/ui-mapper-row.testkit.ts';
import { createDevinUiState, mapDevinFrame } from './devin-ui-mapper.ts';
export const uiMapperRow = mapper(createDevinUiState, mapDevinFrame);
