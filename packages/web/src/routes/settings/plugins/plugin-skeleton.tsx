import { Skeleton } from '@/components/ui/skeleton'

/** The rows of either tab before the first answer. */
export function PluginSkeleton() {
  return (
    <div data-slot="plugins-skeleton" aria-hidden="true" className="flex flex-col gap-3">
      {[0, 1, 2].map(row => (
        <div key={row} className="flex flex-col gap-3 rounded-md border border-border px-3.5 py-3">
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-10 w-full" />
        </div>
      ))}
    </div>
  )
}
