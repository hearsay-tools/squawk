import { useId, useState } from 'react'
import { CopyIcon, KeyRoundIcon } from '@/components/design-icons'
import { githubLoginCommand, type GithubLoginResponse } from '@open-mercato/cezar-api-client/contract/github-login-requests'

import { useGithubLogin, useHealth, usePutGithubLogin } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/components/ui/toaster'
import { useSavedCue } from './save-cue'
import { SettingsField } from './settings-field'

/** Not a valid login id, so no saved login can have this value. */
const HOST = '@host'
/** The folder in the shown command until the user types one. */
const EXAMPLE_FOLDER = '~/.config/gh-agent'

/** Project settings → GitHub login: the login that the project's agents use (spec 2026-12-23-github-logins). */
export function GithubLoginSection() {
  const logins = useGithubLogin()
  if (logins.isPending) {
    return <p data-slot="github-login-loading" className="p-4 text-[13px] text-soft-foreground md:p-6">Loading GitHub login…</p>
  }
  if (logins.isError) {
    return <CenteredState icon={<KeyRoundIcon />} tone="danger" title="GitHub login did not load" subtitle={logins.error.message} heading="h2" />
  }
  return <GithubLoginForm data={logins.data} />
}

function GithubLoginForm({ data }: { data: GithubLoginResponse }) {
  const admin = useHealth().data?.capabilities?.settingsAdmin === true
  return (
    <div data-slot="github-login-section" className="mx-auto flex w-full max-w-2xl flex-col gap-7 p-4 pb-6 md:p-6">
      <AgentsLoginField data={data} admin={admin} />
      {admin
        ? <AddLoginField />
        : <p className="text-[13px] text-muted-foreground">You can change this login only on the host, or with settings access to it.</p>}
    </div>
  )
}

function AgentsLoginField({ data, admin }: { data: GithubLoginResponse; admin: boolean }) {
  const save = usePutGithubLogin()
  const cue = useSavedCue()
  const id = useId()
  return (
    <SettingsField
      title="Agents login"
      hint="Agents use this login for git and gh. A change applies at the next launch."
      controlId={id}
      saved={cue.saved}
      more={
        <div className="flex flex-col gap-2">
          <p>GitHub enforces the permissions of this login on what an agent does with it. It also becomes the author of the agent’s commits and of autosaves.</p>
          <p>It does not lock the agent in. Agents run as the same system user as Squawk, so they can find the host login. They can also use the cockpit, which acts with the host login.</p>
          <p>The cockpit itself keeps the host login: Commit, Push, Draft PR, Merge, and the lists of issues and pull requests.</p>
        </div>
      }
    >
      <Select
        value={data.agents?.id ?? HOST}
        disabled={!admin || save.isPending}
        onValueChange={value => save.mutate(value === HOST ? { clear: true } : { loginId: value }, { onSuccess: cue.flash })}
      >
        <SelectTrigger id={id} data-slot="github-login-agents" className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={HOST}>Host login</SelectItem>
          {data.logins.map(login => <SelectItem key={login.id} value={login.id}>{login.account.login}{login.configDir ? ` · ${login.configDir}` : ''}</SelectItem>)}
        </SelectContent>
      </Select>
      {save.isPending ? <p role="status" className="text-xs text-muted-foreground">Checking the login with GitHub…</p> : null}
      {save.isError ? <p role="alert" className="text-xs break-words text-danger">{save.error.message}</p> : null}
    </SettingsField>
  )
}

async function copy(command: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(command)
    toast('Command copied')
  } catch { toast('Could not copy the command', { tone: 'danger' }) }
}

function AddLoginField() {
  const add = usePutGithubLogin()
  const [folder, setFolder] = useState('')
  const id = useId()
  const command = githubLoginCommand(folder.trim() || EXAMPLE_FOLDER)
  return (
    <SettingsField
      title="Add a login"
      hint="A login is a gh config folder with its own token. Squawk saves the folder and the account name, not the token."
      controlId={id}
      reportsDirty={folder.trim() !== ''}
    >
      <form
        className="flex flex-col gap-3"
        onSubmit={event => { event.preventDefault(); add.mutate({ configDir: folder.trim() }, { onSuccess: () => setFolder('') }) }}
      >
        <Input id={id} data-slot="github-login-folder" value={folder} placeholder={EXAMPLE_FOLDER} autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={add.isPending} onChange={event => setFolder(event.target.value)} />
        <div className="flex flex-col gap-1">
          <p className="text-xs text-muted-foreground">To make the folder, run this on the host:</p>
          <div className="flex items-start gap-1 rounded-md bg-muted p-2">
            <code data-slot="github-login-command" className="min-w-0 flex-1 text-xs break-words">{command}</code>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Copy command" onClick={() => void copy(command)}><CopyIcon /></Button>
          </div>
        </div>
        {add.isError ? <p role="alert" className="text-xs break-words text-danger">{add.error.message}</p> : null}
        <Button type="submit" className="self-start" disabled={add.isPending || !folder.trim()}>{add.isPending ? 'Checking with GitHub…' : 'Add and use for agents'}</Button>
      </form>
    </SettingsField>
  )
}
