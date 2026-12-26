import { toast } from '@/components/ui/toaster'
import { hasUnsavedPageInput } from '@/lib/version-reload'

/** One sentence for every input that goes with the page: settings, a workflow, a line note, a recording. */
export const UNSAVED_INPUT_NOTICE = 'This key leaves the page, and you would lose unsaved input. Finish or discard it first.'

/** Asked by a key just before it leaves the page. When the page has unsaved input, it says why the
 *  key does nothing. */
export function unsavedInputBlocksKey(): boolean {
  if (!hasUnsavedPageInput()) return false
  toast(UNSAVED_INPUT_NOTICE, { once: true })
  return true
}
