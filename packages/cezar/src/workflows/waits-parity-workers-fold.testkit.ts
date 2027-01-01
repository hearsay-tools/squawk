import { waitFoldDescriber } from './waits-parity-fixture.testkit.ts';
import { closedCells } from './waits-parity-closed-cells.testkit.ts';
import { conversationsCells } from './waits-parity-conversations-cells.testkit.ts';
import { mixedCells } from './waits-parity-mixed-cells.testkit.ts';
import { recoveryCells } from './waits-parity-recovery-cells.testkit.ts';

// The every-runner rows of the worker, recovery and closed-session wait fold (`WAIT_FOLDS` in `waits-parity-catalog.testkit.ts`).
export const describeWaitParity = waitFoldDescriber('workers', {
  mixed: mixedCells,
  recovery: recoveryCells,
  conversations: conversationsCells,
  closed: closedCells,
});
