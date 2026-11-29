import { useState, type FormEvent } from 'react'

import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { PlusIcon } from '@/components/design-icons'
import { PageShellActionButton } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { branchNameProblem } from '@/lib/git-branch-name'

import { useSwitchBranch } from './use-git-checkout'

/**
 * The All branches header's New branch action (hearsay-tools/squawk#4378): a dialog that creates a
 * branch from the checkout and switches to it (`POST /repo/branch`). The name is checked live
 * against git's rules. A success closes the dialog and toasts; a refusal (a 409 with git's reason)
 * keeps the dialog open and shows the reason. Cancel or Escape closes it and drops the name.
 */
export function NewBranchAction({ from }: { from: string }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <PageShellActionButton variant="primary" data-action="new-branch" onClick={() => setOpen(true)}>
        <PlusIcon size={16} aria-hidden="true" />
        New branch
      </PageShellActionButton>
      {open ? <NewBranchDialog from={from} onClose={() => setOpen(false)} /> : null}
    </>
  )
}

/** Mounted only while open, so closing it drops the name and any refusal. */
function NewBranchDialog({ from, onClose }: { from: string; onClose: () => void }) {
  const create = useSwitchBranch(queryScope())
  const [name, setName] = useState('')
  const [refusal, setRefusal] = useState<string | null>(null)
  const trimmed = name.trim()
  const problem = branchNameProblem(trimmed)
  const hint = problem ?? refusal
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (!trimmed || problem || create.isPending) return
    setRefusal(null)
    create.mutate(trimmed, { onSuccess: onClose, onError: (error) => setRefusal(error.message) })
  }
  return (
    <Dialog open onOpenChange={(next) => { if (!next && !create.isPending) onClose() }}>
      <DialogContent data-slot="new-branch-dialog" className="sm:max-w-md">
        <form className="grid min-w-0 gap-4" onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>New branch</DialogTitle>
            <DialogDescription data-slot="new-branch-base">
              Create from <span className="font-mono text-foreground">{from}</span> and switch to it.
              Switching changes your working tree.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="flex flex-col gap-2">
            <label htmlFor="new-branch-name" className="text-sm font-medium">Branch name</label>
            <Input
              id="new-branch-name"
              autoComplete="off"
              spellCheck={false}
              placeholder="new-branch-name"
              className="h-11 bg-background font-mono placeholder:text-soft-foreground"
              value={name}
              aria-invalid={hint ? true : undefined}
              aria-describedby={hint ? 'new-branch-name-hint' : undefined}
              onChange={(event) => {
                setName(event.target.value)
                setRefusal(null)
              }}
            />
            {hint ? (
              <p id="new-branch-name-hint" data-slot={problem ? 'branch-name-hint' : 'branch-create-refusal'} role="alert" className="text-xs text-danger">
                {hint}
              </p>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" className="min-h-11" disabled={create.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              className="min-h-11"
              data-action="create-branch"
              disabled={!trimmed || problem !== null || create.isPending}
            >
              {create.isPending ? 'Creating…' : 'Create'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
