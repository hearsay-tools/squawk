import type { NewTaskDraft } from './new-task-draft'

/** The `/new?skill=&ref=` prefill: what the form says about the link, and what it writes, once it
 *  knows whether the named skill is installed here. */

interface LinkNotice {
  patch: Partial<NewTaskDraft> | null
  notice: { message: string; tone: 'default' | 'danger' } | null
}

/** `edits` tells what the user changed before the answer: that stays, and the notice claims nothing
 *  that did not happen. */
export function linkNotice(
  { skill, ref }: { skill: string; ref: string },
  unknown: boolean,
  edits: { text: boolean; source: boolean },
): LinkNotice {
  if (!unknown) {
    const prefilled = (ref !== '' && !edits.text) || (skill !== '' && !edits.source)
    return { patch: null, notice: prefilled ? { message: 'Prefilled from link — review and press Start', tone: 'default' } : null }
  }
  const say = (rest: string): LinkNotice['notice'] => ({ message: `Unknown skill "${skill}" — ${rest}`, tone: 'danger' })
  if (edits.source) return { patch: null, notice: say('your own choice stays; review before starting') }
  // `null` is the quick-task run, and needs no catalog lookup to say so.
  if (ref !== '' && !edits.text) {
    return { patch: { text: unknownSkillPrefillText(skill, ref), source: null }, notice: say('prefilled for quick-task; review and press Start') }
  }
  return { patch: ref !== '' ? { source: null } : null, notice: say('no skill selected; review before starting') }
}

/** The prefill for a skill the picker cannot select: the intent goes into the task text
 *  verbatim, and quick-task resolves it from prose. */
function unknownSkillPrefillText(skill: string, ref: string): string {
  return `Use the "${skill}" skill on: ${ref}`
}
