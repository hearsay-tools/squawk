import type { AgentBrowser } from './agent-browser'

/** How many times `retryInput` repeats the input before it fails. */
const ATTEMPTS = 5

/** Two animation frames: the page has committed and painted what the input caused. */
const NEXT_PAINT = `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`

/**
 * Repeat an input until the page shows its effect (the `one-shot-input` rule,
 * `packages/web/src/test/e2e-wait-discipline.ts`).
 *
 * Use it only when the input's whole effect is focus or a field's value: a render between the
 * input and a wait can replace the element or restore its value, and a wait cannot tell that from
 * a slow page. A key press or a click changes focus and value in the same task, so after two
 * frames `settled` either holds or the input was lost. A lost input is sent again.
 *
 * `input` must be safe to repeat: it sets up its own start state (focus the start element, then
 * press Tab), or it is idempotent (click a field, fill a field). Never pass a submission or a
 * navigation. Those have a durable effect: wait for that instead.
 */
export function retryInput(browser: Pick<AgentBrowser, 'evaluate'>, input: () => void, settled: string, failure: string): void {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    input()
    browser.evaluate(NEXT_PAINT)
    if (browser.evaluate(`Boolean(${settled})`) === true) return
  }
  throw new Error(`cezar e2e: ${failure} after ${ATTEMPTS} attempts: ${settled}`)
}
