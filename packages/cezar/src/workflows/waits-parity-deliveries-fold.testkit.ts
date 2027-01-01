import { waitFoldDescriber } from './waits-parity-fixture.testkit.ts';
import { completionCells } from './waits-parity-completion-cells.testkit.ts';
import { completionRepliesCells } from './waits-parity-completion-replies-cells.testkit.ts';
import { deliveryCells } from './waits-parity-delivery-cells.testkit.ts';
import { refusalCells } from './waits-parity-refusal-cells.testkit.ts';

// The every-runner rows of the delivery, refusal and completion wait fold (`WAIT_FOLDS` in `waits-parity-catalog.testkit.ts`).
export const describeWaitParity = waitFoldDescriber('deliveries', {
  delivery: deliveryCells,
  refusal: refusalCells,
  completion: completionCells,
  'completion-replies': completionRepliesCells,
});
