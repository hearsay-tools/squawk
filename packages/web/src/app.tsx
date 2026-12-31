import { QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { BrowserRouter } from 'react-router'

import { GlobalEventsProvider } from './api/global-events'
import { HomeRecoveryController } from './components/home-recovery-controller'
import { createQueryClient } from './api/query-client'
import { attachQueryIdle } from './lib/cez-idle'
import { getActiveHostId, getRouterBasename } from './lib/host-context'
import { NewTaskPanelRouter } from './lib/new-task-panel'
import { ProjectRouteMatcherContext } from './lib/project-route-matcher'
import { AppErrorBoundary } from './components/app-error-boundary'
import { AppShellContainer } from './components/app-shell-container'
import { AppearanceProvider } from './components/appearance-provider'
import { HostBoundary } from './components/host-boundary'
import { LastLocationController } from './components/last-location-controller'
import { ReferenceStatusRegistry } from './components/reference-status'
import { RunNotifications } from './components/run-notifications'
import { ThemeProvider } from './components/theme-provider'
import { Toaster } from './components/ui/toaster'
import { AppRoutes, matchProjectRoute } from './routes'
import { NewTaskPanelForm } from './routes/new-task'

/** Real URLs, no basename: the cockpit is always mounted at the origin root, and the server
 *  serves index.html for every non-/api GET (src/server/static-ui.ts), so a deep link like
 *  `/p/:projectId/tasks/:id/changes` cold-loads and survives a refresh.
 *
 *  The shell is inside BrowserRouter because its nav reads the current location, and inside
 *  QueryClientProvider because its status indicators read `/api/v1/health`. Each chip renders
 *  nothing until its query answers — no placeholder that would read as real data.
 *
 *  GlobalEventsProvider sits here, at the root, because the app gets exactly one `/api/events`
 *  stream: it is mounted for the app's whole life, above every route, so navigating never drops
 *  and reopens it — and it publishes the live usage map to anything below.
 */
export function App() {
  // Lazy initial state rather than a module-level constant: one client per App instance, so a
  // test (or a remount) never inherits another's cache, and StrictMode's double-invoke of the
  // component body still yields exactly one client.
  const [queryClient] = useState(createQueryClient)
  useEffect(() => attachQueryIdle(queryClient), [queryClient])
  const activeHostId = getActiveHostId()
  const routerBasename = getRouterBasename()

  return (
    // Outermost, above every provider: a render error anywhere below leaves a failure surface
    // instead of an unmounted root and a blank page (#416).
    <AppErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          {/* Beside ThemeProvider on purpose: appearance (accent/density) is the ui-state.json
              half of the same boot contract — mirror pre-paints, main-server truth reconciles.
              Sits above HostBoundary so even the host-not-found screen keeps the main server's
              theme and appearance without touching any remote host. */}
          <AppearanceProvider>
            <HostBoundary hostId={activeHostId}>
              <GlobalEventsProvider>
                <HomeRecoveryController />
                <BrowserRouter {...(routerBasename ? { basename: routerBasename } : {})}>
                  {/* At the root for the same reason the event stream is: the sidebar, the task table
                      and an open run header all paint PR/issue chips, often the SAME ones, and each
                      asking for itself was several round trips and a staggered wave of colour. They
                      register what they are painting here instead, and it goes out as one request per
                      project. */}
                  {/* The project switch (rail, ⌘K) and the location memory match remembered pages
                      against the router's own table; they get the matcher here so they do not
                      import the route tree. */}
                  <NewTaskPanelRouter>
                    {/* Above the routes, so one mount watches the run-list cache for the app's whole
                        life and turns attention transitions into browser notifications when the tab is
                        hidden (R6 1.7). Below the router, because a click on one opens the task.
                        Renders nothing. */}
                    <RunNotifications />
                    <ProjectRouteMatcherContext.Provider value={matchProjectRoute}>
                      <LastLocationController />
                      <ReferenceStatusRegistry>
                        <AppShellContainer newTaskForm={NewTaskPanelForm}>
                          <AppRoutes />
                        </AppShellContainer>
                      </ReferenceStatusRegistry>
                    </ProjectRouteMatcherContext.Provider>
                    {/* One toast outlet for the whole app — `toast()` is a module-level call. */}
                    <Toaster />
                  </NewTaskPanelRouter>
                </BrowserRouter>
              </GlobalEventsProvider>
            </HostBoundary>
          </AppearanceProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </AppErrorBoundary>
  )
}
