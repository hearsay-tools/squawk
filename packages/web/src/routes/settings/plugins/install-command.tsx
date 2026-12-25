import { CopyIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'

async function copy(command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command)
    toast('Command copied')
  } catch { toast('Could not copy the command', { tone: 'danger' }) }
}

/** A command for the host's terminal, whole and ready to copy. */
export function InstallCommand({ command, copyLabel }: { command: string; copyLabel: string }) {
  return (
    <div className="flex items-center gap-1 rounded-md bg-muted p-2">
      <code data-slot="plugin-command" className="min-w-0 flex-1 text-xs [overflow-wrap:anywhere]">{command}</code>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={copyLabel} onClick={() => void copy(command)}><CopyIcon /></Button>
    </div>
  )
}
