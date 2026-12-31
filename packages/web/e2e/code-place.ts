import type { AgentBrowser } from './agent-browser'
import { waitForSettledSample } from './visual-ready'

/** Where the Squawk code of the first matching row stands, seen from its title. */
export function codePlace(browser: AgentBrowser, row: string, title: string): 'before' | 'below' | 'elsewhere' {
  return waitForSettledSample(browser, `(() => {
    const row = document.querySelector('${row}');
    const code = row.querySelector('[data-slot="squawk-code"]').getBoundingClientRect();
    const title = row.querySelector('${title}').getBoundingClientRect();
    if (!code.width || !title.width) return 'elsewhere';
    if (code.top >= title.bottom - 1) return 'below';
    return code.right <= title.left && code.bottom > title.top ? 'before' : 'elsewhere';
  })()`, undefined, row)
}
