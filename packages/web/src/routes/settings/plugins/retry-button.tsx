import { Button } from '@/components/ui/button'

/** It keeps the focus while the retry runs. */
export function RetryButton({ pending, onRetry }: { pending: boolean; onRetry: () => void }) {
  return <Button type="button" variant="outline" aria-disabled={pending} onClick={() => { if (!pending) onRetry() }}>{pending ? 'Retrying…' : 'Retry'}</Button>
}
