import { useId, useRef, useState } from 'react'
import type { GithubAppLevel, GithubAppPermissions, GithubLoginChoiceEntry, GithubLoginResponse, GithubLoginSetting } from '@open-mercato/cezar-api-client/contract/github-login-requests'

import { useAddGithubApp, useDeleteGithubApp, useFinishGithubApp, useGithubAppPermissions, useGithubLoginSaving, usePutGithubLogin } from '@/api/queries'
import { OptionSelect } from '@/components/option-select'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { useUnsentDraft } from '@/lib/version-reload'
import { SETTINGS_LABEL_CLASS, SettingsField } from './settings-field'

/** `agents` is the text for the Agents login: the buttons of the cockpit use the other one. */
const LEVELS: ReadonlyArray<{ value: GithubAppLevel; label: string; text: string; agents?: string }> = [
  { value: 'read', label: 'Read', text: 'Reads code, issues, pull requests and checks. Push, Draft PR, Merge and comments fail.', agents: 'Reads code, issues, pull requests and checks. It cannot push, open a pull request, merge or comment.' },
  { value: 'review', label: 'Review', text: 'Also writes comments and reviews. Push, Draft PR and Merge fail.', agents: 'Also writes comments and reviews. It cannot push or merge.' },
  { value: 'contribute', label: 'Contribute', text: 'Also pushes, opens pull requests and merges. A push that changes a workflow file fails.' },
  { value: 'contribute-workflows', label: 'Contribute and workflows', text: 'As Contribute, and a push can change workflow files.' },
  { value: 'custom', label: 'Own list', text: 'Has only the permissions that you choose.' },
]
const ACCESS = { none: 'No access', read: 'Read', write: 'Write', admin: 'Admin' } as const
type Access = keyof typeof ACCESS
const RANK: readonly Access[] = ['none', 'read', 'write', 'admin']

const nameOf = (permission: string): string => { const text = permission.replaceAll('_', ' '); return text.charAt(0).toUpperCase() + text.slice(1) }
const listOf = (permissions: GithubAppPermissions): string =>
  Object.entries(permissions).sort(([a], [b]) => a.localeCompare(b)).map(([name, access]) => `${nameOf(name)} (${access})`).join(', ')

/** What the user must know before a login gets these rights. */
function Warnings({ permissions }: { permissions: GithubAppPermissions }) {
  return (
    <>
      {permissions.workflows === 'write' ? <p>This login can change workflow files, and a workflow can use the secrets of the repository.</p> : null}
      {permissions.contents === 'write' ? <p>GitHub has no permission to push without the right to merge. Add a branch rule on GitHub that stops this App from merging.</p> : null}
    </>
  )
}

/** The rights of a GitHub App in this project. An App with a `refusal` is not saved, and has no level yet. */
export function GithubAppLevelField({ setting, title, choice, refusal, admin, onSaved }: {
  setting: GithubLoginSetting
  title: string
  choice: GithubLoginChoiceEntry & { appId: number }
  refusal: string | undefined
  admin: boolean
  onSaved: () => void
}) {
  const save = usePutGithubLogin()
  const saving = useGithubLoginSaving()
  const [listOpen, setListOpen] = useState(false)
  const id = useId()
  const level = listOpen ? 'custom' : choice.level
  const row = LEVELS.find(entry => entry.value === level)
  // The first refusal shows until the user tries something else.
  const error = save.error?.message ?? (save.isPending || listOpen ? undefined : refusal)
  const choose = (next: GithubAppLevel, permissions?: GithubAppPermissions) => save.mutate(
    { setting, loginId: choice.id, level: next, ...(permissions ? { permissions } : {}) },
    { onSuccess: () => { setListOpen(false); onSaved() } },
  )
  return (
    <div data-slot="github-app-level" className="flex flex-col gap-2">
      <label htmlFor={id} className={SETTINGS_LABEL_CLASS}>Level</label>
      <OptionSelect
        id={id}
        aria-label={`Level of the ${title}`}
        className="w-full"
        value={level ?? ''}
        placeholder="Choose a level"
        disabled={!admin || saving}
        options={LEVELS.map(({ value, label }) => ({ value, label }))}
        onValueChange={value => {
          // An own list is saved with its permissions, not when the user picks its name.
          if (value === 'custom') { save.reset(); setListOpen(true) } else choose(value as GithubAppLevel)
        }}
      />
      <div data-slot="github-app-level-text" className="flex flex-col gap-1 text-xs text-muted-foreground">
        {row ? <p>{setting === 'agents' ? row.agents ?? row.text : row.text}</p> : null}
        {listOpen ? null : <Warnings permissions={choice.permissions ?? {}} />}
      </div>
      {listOpen
        ? <PermissionList appId={choice.appId} selected={choice.permissions ?? {}} saving={saving} onSave={permissions => choose('custom', permissions)} onCancel={() => setListOpen(false)} />
        : <SavedPermissions choice={choice} admin={admin} saving={saving} onChange={() => setListOpen(true)} />}
      {save.isPending ? <p role="status" className="text-xs text-muted-foreground">Checking the App with GitHub…</p> : null}
      {error ? <p role="alert" className="text-xs break-words text-danger">{error}</p> : null}
    </div>
  )
}

/** The saved own list, and what GitHub took away from the saved level. */
function SavedPermissions({ choice, admin, saving, onChange }: { choice: GithubLoginChoiceEntry; admin: boolean; saving: boolean; onChange: () => void }) {
  return (
    <>
      {choice.level === 'custom' ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-xs break-words text-foreground">{listOf(choice.permissions ?? {})}</p>
          {admin ? <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onChange}>Change the list</Button> : null}
        </div>
      ) : null}
      {choice.missing ? <p role="alert" className="text-xs break-words text-danger">The App no longer has on GitHub: {listOf(choice.missing)}</p> : null}
    </>
  )
}

/** One row for each permission that the App has in this project's repository. */
function PermissionList({ appId, selected, saving, onSave, onCancel }: {
  appId: number
  selected: GithubAppPermissions
  saving: boolean
  onSave: (permissions: GithubAppPermissions) => void
  onCancel: () => void
}) {
  const app = useGithubAppPermissions(appId)
  const [changes, setChanges] = useState<Record<string, Access>>({})
  const id = useId()
  useUnsentDraft(Object.keys(changes).length > 0)
  if (app.isPending) return <p role="status" className="text-xs text-muted-foreground">Reading the permissions of the App from GitHub…</p>
  if (app.isError) {
    return (
      <div className="flex flex-col items-start gap-2">
        <p role="alert" className="text-xs break-words text-danger">{app.error.message}</p>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
      </div>
    )
  }
  // GitHub gives `metadata` with each other permission, so it is no choice.
  const rows = Object.entries(app.data.permissions).filter(([name]) => name !== 'metadata').sort(([a], [b]) => a.localeCompare(b))
  const accessOf = (name: string, most: Access): Access => {
    const wanted = changes[name] ?? selected[name] ?? 'none'
    return RANK.indexOf(wanted) > RANK.indexOf(most) ? most : wanted
  }
  const list = Object.fromEntries(rows.flatMap(([name, most]) => { const access = accessOf(name, most); return access === 'none' ? [] : [[name, access]] })) as GithubAppPermissions
  return (
    <div data-slot="github-app-permissions" data-reports-dirty={Object.keys(changes).length ? '' : undefined} className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2">
        {rows.map(([name, most]) => (
          <li key={name} className="grid grid-cols-[minmax(0,1fr)_8rem] items-center gap-3">
            <label htmlFor={`${id}-${name}`} className="text-[13px] break-words text-foreground">{nameOf(name)}</label>
            <OptionSelect
              id={`${id}-${name}`}
              className="w-full"
              value={accessOf(name, most)}
              disabled={saving}
              options={RANK.slice(0, RANK.indexOf(most) + 1).map(value => ({ value, label: ACCESS[value] }))}
              onValueChange={value => setChanges(before => ({ ...before, [name]: value as Access }))}
            />
          </li>
        ))}
      </ul>
      <div className="flex flex-col gap-1 text-xs text-muted-foreground"><Warnings permissions={list} /></div>
      <div className="flex gap-2">
        <Button type="button" size="sm" disabled={saving} onClick={() => onSave(list)}>Save the list</Button>
        <Button type="button" variant="outline" size="sm" disabled={saving} onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  )
}

export function AddGithubAppField() {
  const add = useAddGithubApp()
  const saving = useGithubLoginSaving()
  const [appId, setAppId] = useState('')
  const [privateKey, setPrivateKey] = useState('')
  const [result, setResult] = useState<{ error?: string }>()
  const file = useRef<HTMLInputElement>(null)
  const id = useId()
  const number = /^[1-9]\d{0,14}$/.test(appId.trim()) ? Number(appId.trim()) : undefined
  const typed = appId.trim() !== '' || privateKey !== ''
  useUnsentDraft(typed)
  const submit = () => {
    if (number === undefined || !privateKey.trim()) return
    setResult(undefined)
    add.mutate({ appId: number, privateKey }, {
      onSuccess: () => { setAppId(''); setResult({}) },
      onError: error => setResult({ error: error.message }),
      // The key stays in no field and in no saved request, whatever GitHub answered.
      onSettled: () => { setPrivateKey(''); add.reset() },
    })
  }
  return (
    <SettingsField
      title="Add a GitHub App"
      hint="Squawk keeps the private key on this host and never shows it again. The App gives each project a token for one hour, for that repository only."
      reportsDirty={typed}
      slot="github-app-add"
    >
      <form className="flex flex-col gap-3" onSubmit={event => { event.preventDefault(); submit() }}>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-app`} className={SETTINGS_LABEL_CLASS}>App ID</label>
          <Input id={`${id}-app`} data-slot="github-app-id" inputMode="numeric" autoComplete="off" value={appId} disabled={add.isPending} onChange={event => setAppId(event.target.value)} />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor={`${id}-key`} className={SETTINGS_LABEL_CLASS}>Private key</label>
          <Textarea id={`${id}-key`} data-slot="github-app-key" className="max-h-32 font-mono text-xs break-all" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="-----BEGIN RSA PRIVATE KEY-----" value={privateKey} disabled={add.isPending} onChange={event => setPrivateKey(event.target.value)} />
          <Button type="button" variant="outline" size="sm" className="self-start" disabled={add.isPending} onClick={() => file.current?.click()}>Choose .pem file</Button>
          <input
            ref={file}
            type="file"
            accept=".pem,application/x-pem-file"
            className="hidden"
            aria-hidden="true"
            tabIndex={-1}
            onChange={event => {
              const chosen = event.target.files?.[0]
              event.target.value = ''
              if (chosen) chosen.text().then(setPrivateKey, () => setResult({ error: 'The browser could not read the file' }))
            }}
          />
        </div>
        {result?.error ? <p role="alert" className="text-xs break-words text-danger">{result.error}</p> : null}
        <p role="status" className="text-xs text-muted-foreground empty:hidden">{result && !result.error ? 'App added. You can now choose it above.' : null}</p>
        <Button type="submit" className="self-start" disabled={saving || number === undefined || !privateKey.trim()}>{add.isPending ? 'Checking with GitHub…' : 'Add App'}</Button>
      </form>
    </SettingsField>
  )
}

/** The Apps of this host. The page shows it only when there is one. */
export function GithubAppsField({ data }: { data: GithubLoginResponse }) {
  const finish = useFinishGithubApp()
  const remove = useDeleteGithubApp()
  const saving = useGithubLoginSaving()
  const [deleting, setDeleting] = useState<{ appId: number; name: string } | null>(null)
  const apps = [
    ...data.logins.flatMap(({ appId, account, keyMissing }) => appId === undefined ? [] : [{ appId, name: account.login, state: keyMissing ? 'Key missing' as const : undefined }]),
    ...(data.unfinishedApps ?? []).map(({ appId }) => ({ appId, name: 'GitHub App', state: 'Not finished' as const })),
  ]
  if (!apps.length) return null
  const error = finish.error ?? remove.error
  return (
    <SettingsField wide title="GitHub Apps" hint="The Apps whose key is on this host." slot="github-apps">
      <ul className="divide-y divide-border rounded-md border border-border">
        {apps.map(({ appId, name, state }) => (
          <li key={appId} data-app={appId} className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
            <span className="min-w-0 flex-[1_1_11rem] text-[13px] break-words text-foreground">{name} · App {appId}</span>
            {state ? <Badge variant="outline">{state}</Badge> : null}
            <div className="ml-auto flex gap-2">
              {state === 'Not finished' ? <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => { remove.reset(); finish.mutate(appId) }}>Finish</Button> : null}
              <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => setDeleting({ appId, name })}>Delete</Button>
            </div>
          </li>
        ))}
      </ul>
      {apps.some(app => app.state === 'Not finished') ? <p className="text-xs text-muted-foreground">Squawk stopped before it saved the login of an App. Finish checks its key with GitHub and saves the login.</p> : null}
      {apps.some(app => app.state === 'Key missing') ? <p className="text-xs text-muted-foreground">The key of an App is not on this host. Add the App again to use it.</p> : null}
      {error ? <p role="alert" className="text-xs break-words text-danger">{error.message}</p> : null}
      <AlertDialog open={deleting !== null} onOpenChange={open => { if (!open) setDeleting(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete the login {deleting?.name}?</AlertDialogTitle>
            <AlertDialogDescription>Squawk deletes its private key and its tokens from this host. If a running session still uses this login, its GitHub calls fail. The App stays on GitHub.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              className="bg-danger text-danger-foreground hover:brightness-[0.96]"
              onClick={() => { if (deleting) { finish.reset(); remove.mutate(deleting.appId) } }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsField>
  )
}
