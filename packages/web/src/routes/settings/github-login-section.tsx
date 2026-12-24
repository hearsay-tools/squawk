import { useEffect, useState } from 'react'
import { KeyRoundIcon } from '@/components/design-icons'
import { useProjectScope } from '@/api/project-scope-context'
import { toast } from '@/components/ui/toaster'
import { SettingsField } from './settings-field'

interface GithubLoginResponse { login: { id: string; account: { login: string; id: number } } | null; command: string }

export function GithubLoginSection() {
  const { apiBase } = useProjectScope()
  const [data, setData] = useState<GithubLoginResponse | null>(null)
  const [folder, setFolder] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { void fetch(`${apiBase}/github/login`).then(async response => { const body = await response.json() as GithubLoginResponse; if (response.ok) setData(body); else toast((body as unknown as { error?: string }).error ?? 'GitHub login settings could not be loaded', { tone: 'danger' }) }) }, [apiBase])
  const save = async (value = folder.trim(), clear = false) => {
    setBusy(true)
    try {
      const response = await fetch(`${apiBase}/github/login`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(clear ? { clear: true } : { configDir: value }) })
      const body = await response.json() as GithubLoginResponse & { error?: string }
      if (!response.ok) throw new Error(body.error ?? 'GitHub login could not be saved')
      setData(body); setFolder(''); toast('Agents login saved')
    } catch (error) { toast(error instanceof Error ? error.message : String(error), { tone: 'danger' }) } finally { setBusy(false) }
  }
  return <div data-slot="github-login-section" className="mx-auto flex w-full max-w-2xl flex-col gap-7 p-4 pb-6 md:p-6">
    <SettingsField title="Agents GitHub login" hint="Used by sessions, workers and autosave. Cockpit actions keep using the host login in this release." more="The login is checked before each new launch. A changed setting applies to the next launch or Continue.">
      <div className="flex flex-col gap-3">
        <p data-slot="github-login-current" className="text-sm text-soft-foreground">{data?.login ? `Current: ${data.login.account.login}` : 'Host login (not set)'}</p>
        <input aria-label="GitHub login folder" value={folder} onChange={event => setFolder(event.target.value)} placeholder="~/.config/gh-agent" className="rounded-md border border-input bg-card px-3 py-2 text-sm" />
        <p className="text-xs text-muted-foreground">Create a folder with:</p><code className="break-all rounded bg-muted p-2 text-xs">{data?.command ?? 'GH_TOKEN= GITHUB_TOKEN= GH_CONFIG_DIR=&lt;folder&gt; gh auth login --insecure-storage'}</code>
        <div className="flex flex-wrap gap-2"><button type="button" disabled={busy || !folder.trim()} onClick={() => void save()} className="w-fit rounded-md bg-foreground px-3 py-2 text-sm text-background disabled:opacity-50">{busy ? 'Checking…' : 'Save login'}</button><button type="button" disabled={busy || !data?.login} onClick={() => { setFolder(''); void save('', true) }} className="w-fit rounded-md border border-input px-3 py-2 text-sm disabled:opacity-50">Use host login</button></div>
      </div>
    </SettingsField>
    <p className="text-xs text-muted-foreground"><KeyRoundIcon className="mr-1 inline size-3" />Squawk stores the folder and verified account name, never the token.</p>
  </div>
}
