import type { AgentBrowser } from './agent-browser'

/** A section shell is not a mount gate for independently loaded settings controls. */
export function waitForSettingsControl(
  browser: AgentBrowser,
  selector: string,
  { enabled = true }: { enabled?: boolean } = {},
): void {
  browser.waitForFunction(`(() => {
    const control = document.querySelector(${JSON.stringify(selector)})
    if (!control) return false
    return !(${enabled} && (control.matches(':disabled') || control.getAttribute('aria-disabled') === 'true'))
  })()`)
}

/**
 * Choose `value` in a shared Radix select the way a user does: click the trigger, click the option
 * that carries `value` (`data-value`, `''` for an inherit choice), then wait until the trigger
 * reports it.
 */
export function chooseSelectOption(browser: AgentBrowser, trigger: string, value: string): void {
  waitForSettingsControl(browser, trigger)
  browser.click(trigger)
  browser.click(`[role="option"][data-value=${JSON.stringify(value)}]`)
  browser.waitForFunction(
    `document.querySelector(${JSON.stringify(trigger)})?.getAttribute('data-value') === ${JSON.stringify(value)}`,
  )
  // The list fades out over the page and blocks its pointer events until it unmounts.
  browser.waitForFunction(`document.querySelector('[role="listbox"]') === null && getComputedStyle(document.body).pointerEvents !== 'none'`)
}

/** The `data-value` of every option a shared Radix select offers, read while it is open. */
export function selectOptionValues(browser: AgentBrowser, trigger: string): string[] {
  waitForSettingsControl(browser, trigger)
  browser.click(trigger)
  browser.waitForFunction(`document.querySelector('[role="listbox"] [role="option"]') !== null`)
  const values = browser.evaluate(
    `[...document.querySelectorAll('[role="listbox"] [role="option"]')].map(option => option.getAttribute('data-value'))`,
  ) as string[]
  browser.press('Escape')
  browser.waitForFunction(`document.querySelector('[role="listbox"]') === null && getComputedStyle(document.body).pointerEvents !== 'none'`)
  return values
}
