import { useEffect, useId, useState } from 'react'
import { GITHUB_APP_NAME_MAX, type FinishGithubAppRegistrationResponse, type GithubAppOwnerResponse, type GithubAppRegistrationLevel, type StartGithubAppResponse } from '@open-mercato/cezar-api-client/contract/github-login-requests'

import { ApiError } from '@/api/client'
import { useFinishGithubAppRegistration, useGithubAppOwner, useGithubAppPermissions, useGithubLoginSaving, useStartGithubApp } from '@/api/queries'
import { OptionSelect } from '@/components/option-select'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { forgetGithubAppReturn, githubAppReturnAddress, pendingGithubAppReturn } from '@/lib/github-app-return'
import { useUnsentDraft } from '@/lib/version-reload'
import { GITHUB_APP_LEVELS, GithubAppWarnings, githubAppInstallUrl } from './github-app-levels'
import { SETTINGS_LABEL_CLASS, SettingsField } from './settings-field'

const LEVELS = GITHUB_APP_LEVELS.filter(({ value }) => value !== 'custom')
const ORGANIZATION_RE = /^[A-Za-z0-9_-]{1,39}$/

/** A name that is probably free: GitHub takes each App name once. */
function firstName(repository: string): string {
  return `squawk-${repository}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, GITHUB_APP_NAME_MAX).replace(/-+$/, '')
}

/** Leave for GitHub with the prepared App. The answer can come from another host, so its address is checked here. */
function openOnGithub({ action, manifest }: StartGithubAppResponse): void {
  if (new URL(action).origin !== 'https://github.com') throw new Error('The address of the form is not on GitHub')
  const form = document.createElement('form')
  form.method = 'post'
  form.action = action
  form.hidden = true
  const input = document.createElement('input')
  input.type = 'hidden'
  input.name = 'manifest'
  input.value = JSON.stringify({ ...manifest, redirect_url: githubAppReturnAddress() })
  form.append(input)
  document.body.append(form)
  form.submit()
  form.remove()
}

export function CreateGithubAppField() {
  const [open, setOpen] = useState(false)
  return (
    <SettingsField
      title="Create a GitHub App"
      hint="You confirm the App on GitHub, and Squawk then gets its key. You copy no file."
      slot="github-app-create"
    >
      {open
        ? <CreateForm onCancel={() => setOpen(false)} />
        : <Button type="button" className="self-start" onClick={() => setOpen(true)}>Create an App</Button>}
    </SettingsField>
  )
}

function CreateForm({ onCancel }: { onCancel: () => void }) {
  const owner = useGithubAppOwner()
  if (owner.isPending) return <p role="status" className="text-xs text-muted-foreground">Reading the owner of the repository…</p>
  if (owner.isError) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-xs break-words text-danger">{owner.error.message}</p>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
      </div>
    )
  }
  return <CreateFields repository={owner.data} onCancel={onCancel} />
}

function CreateFields({ repository: { owner, repository, ownerType }, onCancel }: { repository: GithubAppOwnerResponse; onCancel: () => void }) {
  const start = useStartGithubApp()
  const saving = useGithubLoginSaving()
  const [name, setName] = useState(() => firstName(repository))
  const [account, setAccount] = useState<'' | 'own' | 'organization'>(ownerType === undefined ? '' : ownerType === 'user' ? 'own' : 'organization')
  const [organization, setOrganization] = useState(ownerType === 'user' ? '' : owner)
  const [level, setLevel] = useState<GithubAppRegistrationLevel>('contribute')
  const [error, setError] = useState<string>()
  const values = JSON.stringify([name, account, organization, level])
  const [prefilled] = useState(values)
  /** The values that went to GitHub. They must not hold the page while it leaves for GitHub. */
  const [sent, setSent] = useState<string>()
  useUnsentDraft(values !== prefilled && values !== sent)
  const id = useId()
  const ready = name.trim() !== '' && (account === 'own' || (account === 'organization' && ORGANIZATION_RE.test(organization.trim())))
  const submit = () => {
    if (!ready) return
    const fail = (failure: unknown) => { setSent(undefined); setError(failure instanceof Error ? failure.message : String(failure)) }
    setError(undefined)
    setSent(values)
    start.mutate({ name: name.trim(), level, ...(account === 'organization' ? { organization: organization.trim() } : {}) }, {
      onSuccess: answer => { try { openOnGithub(answer) } catch (failure) { fail(failure) } },
      onError: fail,
    })
  }
  return (
    <form data-reports-dirty="" className="flex flex-col gap-3" onSubmit={event => { event.preventDefault(); submit() }}>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-name`} className={SETTINGS_LABEL_CLASS}>Name</label>
        <Input id={`${id}-name`} data-slot="github-app-name" autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={GITHUB_APP_NAME_MAX} aria-describedby={`${id}-name-text`} value={name} disabled={start.isPending} onChange={event => setName(event.target.value)} />
        <p id={`${id}-name-text`} className="text-xs text-muted-foreground">GitHub shows this name on the work of the App. No other App can have it.</p>
      </div>
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-account`} className={SETTINGS_LABEL_CLASS}>Owner of the App</label>
        <OptionSelect
          id={`${id}-account`}
          data-slot="github-app-account"
          className="w-full"
          value={account}
          placeholder="Choose an account"
          disabled={start.isPending}
          options={[{ value: 'own', label: 'My own account' }, { value: 'organization', label: 'An organization' }]}
          onValueChange={value => setAccount(value as 'own' | 'organization')}
        />
        <p className="text-xs break-words text-muted-foreground">The App is private, so it works only in repositories of its owner. {repository} belongs to {owner}.</p>
      </div>
      {account === 'organization' ? (
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-organization`} className={SETTINGS_LABEL_CLASS}>Organization</label>
          <Input id={`${id}-organization`} data-slot="github-app-organization" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} maxLength={39} aria-describedby={`${id}-organization-text`} value={organization} disabled={start.isPending} onChange={event => setOrganization(event.target.value)} />
          <p id={`${id}-organization-text`} className="text-xs text-muted-foreground">You must be an owner or a GitHub App manager of it. Otherwise GitHub shows an error page.</p>
        </div>
      ) : null}
      <div className="flex flex-col gap-1">
        <label htmlFor={`${id}-level`} className={SETTINGS_LABEL_CLASS}>The most that the App may do</label>
        <OptionSelect
          id={`${id}-level`}
          data-slot="github-app-most"
          className="w-full"
          value={level}
          disabled={start.isPending}
          options={LEVELS.map(({ value, label }) => ({ value, label }))}
          onValueChange={value => setLevel(value as GithubAppRegistrationLevel)}
        />
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <p>{LEVELS.find(entry => entry.value === level)?.text} Each project can give the App less.</p>
          <GithubAppWarnings permissions={level === 'contribute-workflows' ? { contents: 'write', workflows: 'write' } : level === 'contribute' ? { contents: 'write' } : {}} />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">GitHub gets the address of this cockpit, so that it can send you back to this page.</p>
      {error ? <p role="alert" className="text-xs break-words text-danger">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" disabled={saving || start.isPending || !ready}>{start.isPending ? 'Opening GitHub…' : 'Continue on GitHub'}</Button>
        <Button type="button" variant="outline" disabled={start.isPending} onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}

type Result = { app: FinishGithubAppRegistrationResponse } | { error: string; again: boolean }

/** Only the finish route ends the code, with 400 or 403. Any other failure came before it, or says that GitHub gave no answer. */
const canTryAgain = (error: Error): boolean => !(error instanceof ApiError && [400, 403].includes(error.status))

/** At the top of the page after the return from GitHub: Squawk gets the key, and the page says what comes next. */
export function GithubAppReturnField() {
  const { mutate, reset } = useFinishGithubAppRegistration()
  const [back] = useState(pendingGithubAppReturn)
  const [result, setResult] = useState<Result>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!back) return
    // React can run an effect twice in development. The timer makes that one request.
    const timer = setTimeout(() => mutate(back, {
      onSuccess: app => { forgetGithubAppReturn(); setResult({ app }) },
      onError: error => {
        const again = canTryAgain(error)
        if (!again) forgetGithubAppReturn()
        setResult({ error: error.message, again })
      },
      // The request holds the code.
      onSettled: () => reset(),
    }))
    return () => clearTimeout(timer)
  }, [back, attempt, mutate, reset])
  if (!back) return null
  return (
    <SettingsField title="New GitHub App" hint="GitHub sent you back to Squawk." slot="github-app-return">
      {result === undefined ? <p role="status" className="text-[13px] text-foreground">Getting the key of the App from GitHub…</p> : null}
      {result && 'app' in result ? <CreatedApp app={result.app} /> : null}
      {result && 'error' in result ? (
        <div className="flex flex-col items-start gap-2">
          <p role="alert" className="text-[13px] break-words text-danger">{result.error}</p>
          {result.again
            ? <Button type="button" variant="outline" size="sm" onClick={() => { setResult(undefined); setAttempt(count => count + 1) }}>Try again</Button>
            : <Button asChild variant="outline" size="sm"><a href="https://github.com/settings/apps" target="_blank" rel="noopener noreferrer">Open your Apps on GitHub</a></Button>}
          {result.again ? null : <p className="text-xs text-muted-foreground">The Apps of an organization are in the settings of the organization, under Developer settings.</p>}
        </div>
      ) : null}
    </SettingsField>
  )
}

function CreatedApp({ app: { appId, login, owner, repository } }: { app: FinishGithubAppRegistrationResponse }) {
  const repositoryOwner = repository.split('/', 1)[0]!
  const elsewhere = owner !== undefined && owner.toLowerCase() !== repositoryOwner.toLowerCase()
  const [opened, setOpened] = useState(false)
  const { isSuccess: installed, refetch } = useGithubAppPermissions(appId, false)
  // The user installs the App in another tab, so the answer can change each time the user comes back.
  useEffect(() => {
    if (!opened || installed) return
    const ask = () => { if (document.visibilityState === 'visible') void refetch({ cancelRefetch: false }) }
    window.addEventListener('focus', ask)
    document.addEventListener('visibilitychange', ask)
    return () => {
      window.removeEventListener('focus', ask)
      document.removeEventListener('visibilitychange', ask)
    }
  }, [opened, installed, refetch])
  return (
    <div className="flex flex-col items-start gap-2">
      <p role="status" className="text-[13px] break-words text-foreground">
        {installed
          ? `${login} is installed on ${repository}. Choose it below as the Cockpit login or the Agents login.`
          : `Squawk added ${login}. Now install it on ${repository}, then choose it below.`}
      </p>
      {elsewhere ? <p role="alert" className="text-[13px] break-words text-danger">The App belongs to {owner}, but {repository} belongs to {repositoryOwner}. GitHub does not let you install a private App there. Create another App that belongs to {repositoryOwner}.</p> : null}
      {installed ? null : <Button asChild size="sm" variant={elsewhere ? 'outline' : 'primary'}><a href={githubAppInstallUrl(login)} target="_blank" rel="noopener noreferrer" onClick={() => setOpened(!elsewhere)}>Install on GitHub</a></Button>}
    </div>
  )
}
