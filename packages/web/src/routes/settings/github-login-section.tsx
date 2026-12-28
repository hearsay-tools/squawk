import { useId, useState, type ReactNode } from 'react'
import { CopyIcon, KeyRoundIcon } from '@/components/design-icons'
import { githubLoginCommand, type GithubLoginEntry, type GithubLoginResponse, type GithubLoginSetting, type GithubLoginUnusable } from '@open-mercato/cezar-api-client/contract/github-login-requests'

import { useGithubLogin, useGithubLoginSaving, useHealth, usePutGithubLogin } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { OptionSelect } from '@/components/option-select'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { toast } from '@/components/ui/toaster'
import { useUnsentDraft } from '@/lib/version-reload'
import { CreateGithubAppField, GithubAppReturnField } from './github-app-create'
import { AddGithubAppField, GithubAppLevelField, GithubAppsField } from './github-app-fields'
import { useSavedCue } from './save-cue'
import { SettingsField } from './settings-field'

/** Not a valid login id, so no saved login can have this value. */
const HOST = '@host'
/** The folder in the shown command until the user types one. */
const EXAMPLE_FOLDER = '~/.config/gh-agent'

/** Project settings → GitHub login: the logins that the cockpit and the project's agents use (spec 2026-12-23-github-logins). */
export function GithubLoginSection() {
  const logins = useGithubLogin()
  const health = useHealth()
  const admin = health.data?.capabilities?.settingsAdmin === true
  // What the user can change comes from health, so the form needs both answers.
  const error = logins.error ?? (health.data ? null : health.error)
  return (
    <div data-slot="github-login-section" className="mx-auto flex w-full max-w-2xl flex-col gap-7 p-4 pb-6 md:p-6">
      {/* The return holds a code that works once, so it stays while the list loads or fails. */}
      {admin ? <GithubAppReturnField /> : null}
      {error
        ? <CenteredState icon={<KeyRoundIcon />} tone="danger" title="GitHub login did not load" subtitle={error.message} heading="h2" />
        : logins.data && health.data
          ? <GithubLoginForm data={logins.data} admin={admin} />
          : <p data-slot="github-login-loading" className="text-[13px] text-soft-foreground">Loading GitHub login…</p>}
    </div>
  )
}

function GithubLoginForm({ data, admin }: { data: GithubLoginResponse; admin: boolean }) {
  return (
    <>
      <LoginField
        setting="cockpit"
        title="Cockpit login"
        hint="Squawk uses this login when you click Commit, Push, Draft PR or Merge, and to read issues, pull requests and checks. A change applies at the next action."
        data={data}
        admin={admin}
      />
      <LoginField
        setting="agents"
        title="Agents login"
        hint="Agents use this login for git and gh. A change applies at the next launch."
        more={
          <div className="flex flex-col gap-2">
            <p>GitHub enforces the permissions of this login on what an agent does with it. It also becomes the author of the agent’s commits and of autosaves.</p>
            <p>It does not lock the agent in. Agents run as the same system user as Squawk, so they can find the host login. They can also use the cockpit, which acts with the Cockpit login.</p>
            <p>It does not cover a command that starts its own login shell, or the MCP servers of Codex. These can use the host login.</p>
          </div>
        }
        data={data}
        admin={admin}
      />
      {admin
        ? <><AddLoginField /><CreateGithubAppField /><AddGithubAppField /><GithubAppsField data={data} /></>
        : <p className="text-[13px] text-muted-foreground">You can change these logins only on the host, or with settings access to it.</p>}
    </>
  )
}

function loginOption({ id, account, appId, configDir }: GithubLoginEntry) {
  const detail = appId === undefined ? configDir : `App ${appId}`
  return { value: id, label: `${account.login}${detail ? ` · ${detail}` : ''}` }
}

function LoginField({ setting, title, hint, more, data, admin }: {
  setting: GithubLoginSetting
  title: string
  hint: string
  more?: ReactNode
  data: GithubLoginResponse
  admin: boolean
}) {
  const save = usePutGithubLogin()
  const saving = useGithubLoginSaving()
  const cue = useSavedCue()
  const id = useId()
  const named = data[setting]
  const [chosen, unusable] = named && 'unusable' in named ? [null, named] : [named, undefined]
  /** The saved value of the field. An empty one is no option, so each choice is a new one, also of the login that the setting names. */
  const present = unusable ? '' : chosen?.id ?? HOST
  /** An App that GitHub refused with the first level. It stays on the page, so that the user can choose another level. */
  const [refusedId, setRefusedId] = useState<string | null>(null)
  const refused = refusedId === chosen?.id ? undefined : data.logins.find(login => login.id === refusedId)
  const shown = refused ?? chosen
  const saved = () => { setRefusedId(null); save.reset(); cue.flash() }
  const choose = (value: string) => {
    setRefusedId(null)
    // The user goes back from a refused App to the login that is saved.
    if (value === present) { save.reset(); return }
    const app = data.logins.find(login => login.id === value)?.appId !== undefined
    // An App starts with the least rights. The user then gives it more.
    save.mutate(
      { setting, loginId: value === HOST ? null : value, ...(app ? { level: 'read' as const } : {}) },
      { onSuccess: saved, onError: () => { if (app) setRefusedId(value) } },
    )
  }
  return (
    <SettingsField title={title} hint={hint} controlId={id} saved={cue.saved} more={more}>
      <OptionSelect
        id={id}
        data-slot={`github-login-${setting}`}
        className="w-full"
        value={shown?.id ?? present}
        placeholder={unusable ? `${unusable.id} (cannot be used)` : ''}
        disabled={!admin || saving}
        options={[{ value: HOST, label: 'Host login' }, ...data.logins.map(loginOption)]}
        onValueChange={choose}
      />
      <LoginStatus save={save} chosen={chosen} unusable={unusable} refused={refused !== undefined} admin={admin} />
      {shown?.appId !== undefined
        ? <GithubAppLevelField key={shown.id} setting={setting} title={title} choice={{ ...shown, appId: shown.appId }} refusal={refused && save.error?.message} admin={admin} onSaved={saved} />
        : null}
    </SettingsField>
  )
}

/** What the page says about one setting: a login that Squawk cannot use, a check that runs, and a choice that GitHub refused. */
function LoginStatus({ save, chosen, unusable, refused, admin }: {
  save: Pick<ReturnType<typeof usePutGithubLogin>, 'isPending' | 'isError' | 'error'>
  chosen: GithubLoginEntry | null
  unusable: GithubLoginUnusable | undefined
  /** The refused choice is an App, which shows its error at its level. */
  refused: boolean
  admin: boolean
}) {
  const current = unusable ? `The setting still names '${unusable.id}', which Squawk cannot use.` : `Squawk still uses ${chosen?.account.login ?? 'the host login'}.`
  return (
    <>
      {unusable && !refused ? <p role="alert" className="text-xs break-words text-danger">Squawk cannot use this login: {unusable.unusable}.{admin ? ' Choose another login or the host login.' : null}</p> : null}
      {save.isPending ? <p role="status" className="text-xs text-muted-foreground">Checking the login with GitHub…</p> : null}
      {save.isError && !refused ? <p role="alert" className="text-xs break-words text-danger">{save.error?.message}</p> : null}
      {refused ? <p data-slot="github-login-not-saved" className="text-xs break-words text-foreground">Not saved. {current} Choose another level or an own list for this App.</p> : null}
    </>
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
  const saving = useGithubLoginSaving()
  const [folder, setFolder] = useState('')
  const id = useId()
  const typed = folder.trim() !== ''
  useUnsentDraft(typed)
  const command = githubLoginCommand(folder.trim() || EXAMPLE_FOLDER)
  return (
    <SettingsField
      title="Add a login"
      hint="A login is a gh config folder with its own token. Squawk saves the folder and the account name, not the token."
      controlId={id}
      reportsDirty={typed}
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
        <p role="status" className="text-xs text-muted-foreground empty:hidden">{add.isSuccess ? 'Login added. You can now choose it above.' : null}</p>
        <Button type="submit" className="self-start" disabled={saving || !folder.trim()}>{add.isPending ? 'Checking with GitHub…' : 'Add login'}</Button>
      </form>
    </SettingsField>
  )
}
