import { useId, useState, type FormEvent } from 'react'
import { pluginInstallSourceSchema } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { Disclosure, DisclosureContent, DisclosureTrigger } from '@/components/ui/disclosure'
import { Input } from '@/components/ui/input'
import { productCommand } from '@/lib/product-name'
import { ChangeButton } from './change-button'
import { InstallCommand } from './install-command'
import { commandLineSource } from './plugin-source'

/** Reviews a package that the list does not show. The cockpit takes npm and https://github.com only. */
export function DirectSource({ busy, onReview }: { busy: boolean; onReview: (source: string) => void }) {
  const id = useId()
  const [value, setValue] = useState('')
  const [refused, setRefused] = useState<string | null>(null)
  const submit = (event: FormEvent) => {
    event.preventDefault()
    const text = value.trim()
    if (text === '' || busy) return
    const source = pluginInstallSourceSchema.safeParse(text)
    setRefused(source.success ? null : text)
    if (source.success) onReview(source.data)
  }
  return (
    <Disclosure data-slot="plugin-direct-source">
      <DisclosureTrigger className="min-h-tap text-[13px] font-medium">Install from a name or URL</DisclosureTrigger>
      <DisclosureContent>
        <form onSubmit={submit} className="flex flex-col gap-2 pt-1">
          <label htmlFor={id} className="text-[13px] font-medium">npm package name or GitHub URL</label>
          <div className="flex flex-wrap items-stretch gap-2">
            <Input id={id} data-slot="plugin-direct-field" value={value} placeholder="@scope/my-plugin or https://github.com/owner/repo"
              autoComplete="off" autoCapitalize="none" spellCheck={false} aria-invalid={refused !== null}
              onChange={event => { setValue(event.target.value); setRefused(null) }} className="min-w-0 flex-1 basis-64" />
            <ChangeButton off={busy} type="submit" variant="outline" className="h-auto">Review</ChangeButton>
          </div>
          {refused === null ? null : (
            <div role="alert" className="flex flex-col gap-2 text-[13px] text-foreground">
              <p>The cockpit installs only npm packages and https://github.com repositories. For another source, run this command on the host:</p>
              <InstallCommand command={`${productCommand()} plugins install ${commandLineSource(refused)}`} copyLabel="Copy the install command of this source" />
            </div>
          )}
        </form>
      </DisclosureContent>
    </Disclosure>
  )
}
