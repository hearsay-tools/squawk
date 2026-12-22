import { agentAccountRouteId, type AgentProfile } from '@open-mercato/cezar-api-client/contract/agent-profiles'
import type { RunnerEntry } from '@open-mercato/cezar-api-client/contract/runners'
import { ApiError } from '@/api/client'
import { useConnectAgentAccount, useHealth, useRecheckAgentAccount } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { BrowserSignInButton } from './browser-sign-in'

type Account = Pick<AgentProfile, 'provider' | 'id' | 'label' | 'isDefault'>
interface AccountActionsProps {
  account: Account
  entry: RunnerEntry
  editable: boolean
}

export function AccountSignIn({ account, entry, editable, onStarted }: AccountActionsProps & { onStarted?: () => void }) {
  const connect = useConnectAgentAccount()
  const target = { provider: account.provider, ...(account.isDefault ? {} : { profileId: account.id }) }
  const action = onStarted ? 'Sign in' : 'Connect'
  return <>
    {entry.browserLogin ? <BrowserSignInButton {...target} label={account.label} onConnected={onStarted} /> : null}
    {editable && entry.terminalLogin !== false ? (
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-action="account-connect"
        disabled={connect.isPending}
        onClick={() => connect.mutate(target, {
          onSuccess: (result) => {
            onStarted?.()
            toast(result.opened
              ? 'Finish signing in in the terminal, then Recheck.'
              : 'This account is already connected.')
          },
          onError: (error) => {
            if (error instanceof ApiError && error.command) {
              onStarted?.()
              toast(`${error.message} — run: ${error.command}`, { tone: 'danger' })
            } else toast(error.message, { tone: 'danger' })
          },
        })}
      >
        {entry.browserLogin && onStarted ? 'Sign in with terminal' : action}
      </Button>
    ) : null}
  </>
}

/** Key this by incident: only a fresh check of this failure can authorize the sign-in step. */
export function AccountRecovery(props: AccountActionsProps & { incidentId: string }) {
  const { account, entry, editable, incidentId } = props
  const check = useRecheckAgentAccount()
  const admin = useHealth().data?.capabilities?.settingsAdmin === true
  const result = check.data?.status
  // The refreshed listing can arrive after this mutation. Show the verified result in between.
  if (result?.status === 'connected' && !result.authFailureId) return <span role="status" className="text-xs">Connected</span>
  const signedOut = result?.authFailureId === incidentId && result.status === 'disconnected'
  const canSignIn = (editable && entry.terminalLogin !== false) || (admin && entry.browserLogin)
  const message = signedOut ? 'Signed out.' : result ? 'Could not verify sign-in.' : 'Authentication failed.'
  return <div className="flex flex-wrap items-center gap-2 text-xs">
    <span role="status">{message}</span>
    {signedOut && canSignIn ? <AccountSignIn {...props} onStarted={check.reset} /> : (
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-action="account-recheck"
        disabled={check.isPending}
        onClick={() => check.mutate(agentAccountRouteId(account), {
          onSuccess: ({ status }) => {
            if (status.status === 'connected' && !status.authFailureId) toast(`${account.label}: Connected`)
          },
          onError: error => toast(error.message, { tone: 'danger' }),
        })}
      >
        {check.isPending ? 'Checking…' : 'Recheck'}
      </Button>
    )}
  </div>
}
