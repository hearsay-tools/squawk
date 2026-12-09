/**
 * What `screenshot({ full: true })` refuses to resize the window under
 * (hearsay-tools/cezarion#1046): dialogs, menus, listboxes, Radix popper content and anything
 * Radix marks `data-state="open"` (popovers, selects, collapsibles), plus native popovers.
 * Evaluates to a short description of the first match, or null.
 */
export const OPEN_OVERLAY_PROBE = `(() => {
  const selectors = ['[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[role="listbox"]', '[data-radix-popper-content-wrapper]', '[data-state="open"]', ':popover-open']
  for (const selector of selectors) {
    let el = null
    try { el = document.querySelector(selector) } catch { continue }
    if (el) return selector + ' <' + el.tagName.toLowerCase() + (el.getAttribute('data-slot') ? ' data-slot=' + el.getAttribute('data-slot') : '') + '>'
  }
  return null
})()`
