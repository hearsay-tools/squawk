import type { SearchParamsUpdate } from '@/lib/use-search-params-writer'

export function setFlightGroup(keys: string[]): SearchParamsUpdate {
  return params => {
    params.delete('flight')
    for (const key of keys) params.append('flight', key)
    return params
  }
}

/** Use the same writer as search so an in-flight debounce cannot undo a group change. */
export function flightGroup(searchParams: URLSearchParams, write: (update: SearchParamsUpdate) => void) {
  const members = new Set(searchParams.getAll('flight'))
  return { members, show: (keys: string[]) => write(setFlightGroup(keys)) }
}
