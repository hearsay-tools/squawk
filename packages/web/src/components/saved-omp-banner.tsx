import { savedOmpNotice } from '@open-mercato/cezar-api-client/contract/saved-omp-notice'
import { useHealth } from '@/api/queries'
import { PluginNoticeBanner } from '@/components/plugin-notice-banner'

/** Shell banner for projects that use OMP without the plugin that runs it (`health.savedOmp`, ADR 0094). */
export function SavedOmpBanner() {
  const health = useHealth().data
  const projects = health && (health.savedOmp?.projects ?? 0)
  const updatePlugin = health?.savedOmp?.updatePlugin
  // The install and the update notice ask for different commands, so each has its own dismissed state.
  const notice = updatePlugin === undefined ? 'saved-omp' : 'saved-omp-update'
  return (
    <PluginNoticeBanner
      key={notice}
      slot="saved-omp-banner"
      storageKey={`hsq:${notice}-dismissed`}
      dismissLabel="Dismiss the OMP notice"
      projects={projects}
      text={savedOmpNotice(projects ?? 0, updatePlugin)}
    />
  )
}
