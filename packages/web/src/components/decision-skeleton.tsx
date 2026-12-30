import { Skeleton } from '@/components/ui/skeleton'

/** The place of a decision's text and buttons while its task is read. `label` is for a screen reader. */
export function DecisionSkeleton({ label }: { label: string }) {
  return (
    <div role="status" data-slot="decision-skeleton" className="flex min-w-0 flex-col gap-3">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-4 w-full max-w-[32rem]" />
      <Skeleton className="h-4 w-2/3 max-w-[22rem]" />
      <div className="flex gap-2 pt-1">
        <Skeleton className="h-9 w-28" />
        <Skeleton className="h-9 w-20" />
      </div>
    </div>
  )
}
