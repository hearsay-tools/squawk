import { RunnerIcon } from '@/components/runner-icon'
import {
  BotIcon,
  BoxesIcon,
  BracesIcon,
  CodeIcon,
  CpuIcon,
  DiamondIcon,
  ExternalLinkIcon,
  FeatherIcon,
  FolderIcon,
  GemIcon,
  GlobeIcon,
  HammerIcon,
  HexagonIcon,
  MousePointer2Icon,
  RocketIcon,
  ShapesIcon,
  SmartphoneIcon,
  SparklesIcon,
  SquareTerminalIcon,
  WavesIcon,
  ZapIcon,
  type LucideIcon,
} from 'lucide-react'
import type { ReactNode } from 'react'

import type { OpenTarget, Runner } from '@open-mercato/cezar-api-client'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'
import { runnerEntry, useRunners } from '@/api/runners'
import { ownLookup } from '@open-mercato/cezar-api-client/contract/own-lookup'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

/**
 * The shared "Open in…" menu: hand a local path to whichever app the machine actually has.
 *
 * Extracted from the task thread's run header when Settings → Agents needed the same
 * choice for a config file (a user asked for "system tools or for example vscode" — the same
 * question the thread already answered for a worktree). One menu, one icon table, one place where
 * an unknown target degrades to a generic glyph.
 *
 * What stays with the CALLER is anything about what is being opened: the run header keeps its
 * "Terminal (resume session)" item, its agent-availability filtering and its copy-path row; the
 * accounts pane keeps its per-file filtering. This component knows only how to render a target
 * list and report the pick.
 */

/** Icon key (`OpenTarget.icon`, #361, and a runner's `icon` from `GET /api/v1/runners`) → the Lucide
 *  icon that renders it in the menu. The runners' keys (`bot`, `sparkles`) are keys of the icon
 *  set, not runner ids: a runner names its key in its definition's `display` part. Distinct per
 *  target so the "Open in…" list reads at a glance instead of as a wall of text — a few picks
 *  lean on the target's own branding (RubyMine → gem, Android Studio → phone, CLion → cpu),
 *  the rest just aim for visual variety. An icon key the client doesn't recognize (older server,
 *  newer server) falls back to the menu's own ExternalLinkIcon rather than rendering nothing. */
const OPEN_IN_ICONS: Record<string, LucideIcon> = {
  folder: FolderIcon,
  terminal: SquareTerminalIcon,
  vscode: CodeIcon,
  cursor: MousePointer2Icon,
  zed: ZapIcon,
  windsurf: WavesIcon,
  sublime: FeatherIcon,
  idea: DiamondIcon,
  pycharm: HexagonIcon,
  webstorm: GlobeIcon,
  goland: ShapesIcon,
  rubymine: GemIcon,
  phpstorm: BracesIcon,
  clion: CpuIcon,
  rider: BoxesIcon,
  'android-studio': SmartphoneIcon,
  xcode: HammerIcon,
  warp: RocketIcon,
  bot: BotIcon,
  sparkles: SparklesIcon,
}

/** The icon component for a target — `target.icon` when it's one the UI knows, else the
 *  same generic glyph the trigger button itself uses. An agent CLI target takes the icon key of
 *  its runner's entry in the runners list, so it shows the generic glyph until that list answers. */
export function OpenInTargetIcon({ target, runners }: { target: OpenTarget; runners: RunnersResponse | undefined }) {
  const runner = cliTargetRunner(target.id)
  const logo = runner && runnerEntry(runners, runner)?.logo
  const Icon = openInIcon(target, runners)
  return logo ? <RunnerIcon logo={logo} className="me-0" /> : <Icon aria-hidden="true" />
}

export function openInIcon(target: OpenTarget, runners?: RunnersResponse): LucideIcon {
  const runner = cliTargetRunner(target.id)
  const key = runner === undefined ? target.icon : runnerEntry(runners, runner)?.icon
  return ownLookup(OPEN_IN_ICONS, key) ?? ExternalLinkIcon
}

/** The runner a `cli:<runner>` Open-in target hands off to, or undefined for every other
 *  target (editors, Finder, terminal). The server names a `cli:` target only for a registered
 *  runner (`agentCliRunner`, open-in-app.ts), so any non-empty id after the prefix is one. */
export function cliTargetRunner(targetId: string): Runner | undefined {
  const runner = targetId.startsWith('cli:') ? targetId.slice('cli:'.length) : ''
  return runner === '' ? undefined : runner
}

/** A target the caller has decided is applicable, plus how it should read in the menu. */
export interface OpenInChoice {
  target: OpenTarget
  /** Appended to the label — the run header's `(resume)`, for instance. */
  suffix?: string
  title?: string
}

export function OpenInMenu({
  choices,
  onPick,
  label = 'Open in…',
  title,
  triggerVariant = 'ghost',
  disabled = false,
  /** Rendered ABOVE the target list, separated — the run header's resume item. */
  leading,
  /** Rendered BELOW it, separated — the run header's "Copy worktree path". */
  trailing,
  slot,
  className,
}: {
  choices: OpenInChoice[]
  onPick: (targetId: string) => void
  label?: string
  title?: string
  triggerVariant?: 'ghost' | 'outline'
  disabled?: boolean
  leading?: ReactNode
  trailing?: ReactNode
  slot?: string
  /** Extra trigger classes — a phone row needs the 44px target. */
  className?: string | undefined
}) {
  const runners = useRunners().data
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant={triggerVariant} size="sm" title={title} disabled={disabled} data-slot={slot} className={className}>
          <ExternalLinkIcon aria-hidden="true" />
          {label}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {leading}
        {leading && choices.length > 0 ? <DropdownMenuSeparator /> : null}
        {choices.map(({ target, suffix, title: itemTitle }) => {
          return (
            <DropdownMenuItem
              key={target.id}
              data-target={target.id}
              title={itemTitle}
              onSelect={() => onPick(target.id)}
            >
              <OpenInTargetIcon target={target} runners={runners} />
              {target.label}
              {suffix ?? ''}
            </DropdownMenuItem>
          )
        })}
        {trailing}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
