import { ArrowLeftIcon } from '@/components/design-icons'
import { Link } from '@/lib/project-router'

/** The phone's way back to `/git` from a page of its own (the uncommitted files, a commit);
 *  present through every repository data gate.
 *  Own file: the loading surface is eager (routes.tsx), the repository view is a lazy chunk.
 *  It sits on the shell's own top padding: `-mt-3` takes back the 44px tap box's slack above the
 *  12px label, and no inline padding, so it lines up with the title (hearsay-tools/squawk#4915). */
export function RepoBackLink({ flush = false }: {
  /** The loading surface has no shell padding (`flushPadding`), so the row brings its own gutter
   *  and never pulls the tap box up past the scroller's top edge. */
  flush?: boolean
}) {
  return (
    <div data-slot="git-back-row" className={flush ? 'px-4 pt-2 md:hidden' : '-mt-3 mb-1 md:hidden'}>
      <Link to="/git" data-slot="git-back" className="inline-flex min-h-tap items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon size={16} aria-hidden="true" className="size-3.5" />
        Back to Git
      </Link>
    </div>
  )
}
