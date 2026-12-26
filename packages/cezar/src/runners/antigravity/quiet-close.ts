import type { UiEvent } from '@hearsay-tools/squawk/plugin';
import { AUTO_END_DELAY_MS } from '@hearsay-tools/squawk/plugin/runtime';

/** A background command or timer can wake the idle session and ask after a done: the session stays
 *  up AUTO_END_DELAY_MS for that, and ends once no turn it opened still runs. */
export class QuietClose {
  private timer: NodeJS.Timeout | undefined;
  private ended = false;
  constructor(private readonly session: { readonly idle: boolean; readonly windingDown: boolean; end(): void }) {}

  arm(): void {
    clearTimeout(this.timer);
    if (this.session.windingDown && !this.ended) this.timer = setTimeout(() => { if (this.session.idle) this.session.end(); }, AUTO_END_DELAY_MS);
  }
  observe(event: UiEvent): void {
    if (event.type === 'turn.started') clearTimeout(this.timer);
    if (event.type === 'turn.completed') this.arm();
  }
  /** The process ended. A failed turn that is reported after that starts no timer. */
  cancel(): void { this.ended = true; clearTimeout(this.timer); }
}
