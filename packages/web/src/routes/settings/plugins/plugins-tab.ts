import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { PLUGINS_SETTINGS_PATH } from '../registry'

/** The two tabs of the Plugins page. The address names the Marketplace, and no tab means Installed. */
export type PluginsTab = 'installed' | 'marketplace'

const PARAM = 'tab'
export const PLUGINS_MARKETPLACE_PATH = `${PLUGINS_SETTINGS_PATH}?${PARAM}=marketplace`

export function usePluginsTab(): [PluginsTab, (tab: PluginsTab) => void] {
  const [params, write] = useSearchParamsWriter()
  const show = (tab: PluginsTab) => write(current => {
    if (tab === 'marketplace') current.set(PARAM, tab)
    else current.delete(PARAM)
    return current
  })
  return [params.get(PARAM) === 'marketplace' ? 'marketplace' : 'installed', show]
}
