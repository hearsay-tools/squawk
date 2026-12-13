import { z } from 'zod';
import type { ActivityProject, ActivitySnapshot } from '@open-mercato/cezar-contract';
import type { ActivityDemand } from './demand.ts';
import { createActivityPublisher, type ActivityPublisherDeps } from './publisher.ts';
import type { LiveTopicPublisher } from '../../plugin/index.ts';
import type { createActivitySources, LoadedProject } from './sources.ts';

/** A change to a project: added to or removed from the registry, or its context built (ready). */
export type ProjectEvent = 'added' | 'removed' | 'ready';

const removedSchema = z.object({ id: z.string() });
const addedSchema = z.object({ project: z.object({ id: z.string() }) });
const readySchema = z.object({ project: z.string() });

/** The project a workspace bus event names (`project-added` carries the registry entry,
 *  `project-removed` its id, `project-ready` the built context's id); undefined for every other
 *  event. */
export function projectEventOf(event: string, data: unknown): { event: ProjectEvent; projectId: string } | undefined {
  if (event === 'project-removed') {
    const parsed = removedSchema.safeParse(data);
    return parsed.success ? { event: 'removed', projectId: parsed.data.id } : undefined;
  }
  if (event === 'project-added') {
    const parsed = addedSchema.safeParse(data);
    return parsed.success ? { event: 'added', projectId: parsed.data.project.id } : undefined;
  }
  if (event === 'project-ready') {
    const parsed = readySchema.safeParse(data);
    return parsed.success ? { event: 'ready', projectId: parsed.data.project } : undefined;
  }
  return undefined;
}

export interface ProjectTopicDeps {
  sources: ReturnType<typeof createActivitySources>;
  demand: ActivityDemand;
  publisher: ActivityPublisherDeps;
  /** The current context of a project id; rejects when the workspace cannot resolve it. It may
   *  build the context, so a store close never calls it. */
  resolve(projectId: string): Promise<LoadedProject>;
  /** The context this process already holds for a project id, without building one. */
  peek(projectId: string): LoadedProject | undefined;
  /** True once the server stopped: the topic resolves nothing more. */
  stopped(): boolean;
  /** The failure the project routes answer for `error`: 404 for a removed project, 409 or 503
   *  for a context that cannot build now (`projectFailure`). */
  failure(error: unknown, projectId: string): Unavailable;
  /** What the project routes answer for a removed project (404). */
  removedError(projectId: string): Unavailable;
  onProjectEvent(listener: (event: ProjectEvent, projectId: string) => void): () => void;
}

type Unavailable = NonNullable<ActivityProject['unavailable']>;

/** A resolved project, or a known project that cannot open now with what its routes answer. */
export type ProjectTopicStart = { project: LoadedProject } | { projectId: string; unavailable: Unavailable };

interface Session {
  publish: (data: unknown) => void;
  /** Stops the publisher bound to the current context; undefined while unbound. */
  stopBound: (() => void) | undefined;
  /** Stops following the bound store's close; undefined while unbound. */
  offClosed: (() => void) | undefined;
  /** Bumped by every registry event, so a re-add that resolves late cannot undo a later removal. */
  generation: number;
  offEvents: () => void;
}

/** A publisher bound to one project context, and that context. */
interface Binding {
  project: LoadedProject;
  publisher: LiveTopicPublisher;
}

/**
 * The publisher of `activity:project:<id>`. It binds an activity publisher to the project's
 * current context. When the registry removes the project, it stops that publisher (its timers,
 * store listeners and demand) and sends subscribers one frame with the project unavailable (404).
 * While unbound it resolves the id again when the registry adds it, when its context gets built
 * (`project-ready`), and once for each new subscriber. A success binds a publisher to the new
 * context and sends its snapshot; a failure sends the project unavailable with the status the
 * project routes answer (`projectFailure`), once for each change of that status or error.
 *
 * A binding lives only while its store is open (`isClosed`, `store.closed`): a store that closes
 * before the topic starts, while it reads, or while it is bound ends the binding at once, and the
 * topic resolves the id again. An open replacement binds; a project that is gone sends the 404.
 */
export function createProjectTopicPublisher(start: ProjectTopicStart, deps: ProjectTopicDeps): LiveTopicPublisher {
  const projectId = 'project' in start ? start.project.id : start.projectId;
  const initial = 'project' in start ? start.project : undefined;
  let bound: Binding | undefined = initial && !initial.store.isClosed ? bindTo(initial) : undefined;
  let name = projectId;
  let session: Session | undefined;
  /** Why the project is unbound; undefined while bound. A project whose context cannot build at
   *  the first subscribe starts here and binds on the same events as a re-add. */
  let unavailable: Unavailable | undefined = 'project' in start ? (bound ? undefined : deps.removedError(projectId)) : start.unavailable;

  function bindTo(project: LoadedProject): Binding {
    return {
      project,
      publisher: createActivityPublisher({
        sources: async () => [await deps.sources.project(project)],
        watch: () => deps.demand.watch(project.id),
      }, deps.publisher),
    };
  }
  /** Keep the last known name for the removal frame: the registry no longer has it then. */
  const remember = (data: unknown): unknown => {
    name = (data as ActivitySnapshot).projects[0]?.name ?? name;
    return data;
  };
  const unavailableSnapshot = (reason: Unavailable): ActivitySnapshot => ({
    generatedAt: new Date((deps.publisher.now ?? Date.now)()).toISOString(),
    projects: [{ projectId, name, loaded: true, unavailable: reason, inReview: 0, tasks: [], requests: [], closed: [] }],
  });
  /** Stop the session's binding: its publisher (timers, store listeners, demand) and close watch. */
  const stopBinding = (current: Session): void => {
    current.offClosed?.();
    current.offClosed = undefined;
    current.stopBound?.();
    current.stopBound = undefined;
  };
  /** Start `binding` for the session: its frames, and the close of its store. */
  const activate = (current: Session, binding: Binding): void => {
    current.stopBound = binding.publisher.start((data) => { if (session === current && bound === binding) current.publish(remember(data)); });
    current.offClosed = binding.project.store.lifecycle.subscribe({
      'store.closed': () => { if (session === current && bound === binding) onClosed(current); },
    });
  };
  /** Unbind for `reason`, and tell subscribers when the reason changed. */
  const unbind = (current: Session, reason: Unavailable): void => {
    stopBinding(current);
    bound = undefined;
    const changed = unavailable?.status !== reason.status || unavailable.error !== reason.error;
    unavailable = reason;
    if (changed) current.publish(unavailableSnapshot(reason));
  };

  const onRemoved = (current: Session): void => {
    current.generation++;
    unbind(current, deps.removedError(projectId));
  };
  /**
   * The bound store closed: release the binding now. A close never builds a context: an open
   * replacement this process already holds binds, otherwise the project reads as removed until the
   * registry adds it or builds its context (`added`, `ready`). During server stop it only releases.
   * Repeated close events find no binding and do nothing.
   */
  const onClosed = (current: Session): void => {
    stopBinding(current);
    bound = undefined;
    current.generation++;
    if (deps.stopped()) {
      unavailable = deps.removedError(projectId);
      return;
    }
    const replacement = deps.peek(projectId);
    if (replacement && !replacement.store.isClosed) void bindProject(current, replacement, () => session === current).catch(() => undefined);
    else unbind(current, deps.removedError(projectId));
  };
  /** Bind the session to `project` and send its snapshot, unless superseded meanwhile. */
  const bindProject = async (current: Session, project: LoadedProject, live: () => boolean): Promise<void> => {
    stopBinding(current);
    const next = bindTo(project);
    bound = next;
    unavailable = undefined;
    activate(current, next);
    const snapshot = await next.publisher.snapshot();
    // A removal while the first snapshot was read has sent its frame: this snapshot is stale.
    if (live() && bound === next) current.publish(remember(snapshot));
  };
  /** Resolve the id again; every await re-checks that no later event or binding superseded it. */
  const rebind = async (current: Session): Promise<void> => {
    // A stopped server builds no context: shutdown is terminal for the topic.
    if (deps.stopped()) return;
    const generation = ++current.generation;
    const live = () => session === current && current.generation === generation;
    let project: LoadedProject;
    try {
      project = await deps.resolve(projectId);
    } catch (error) {
      // A context that cannot build now: say why, and keep a working binding if one exists.
      if (live() && !bound) unbind(current, deps.failure(error, projectId));
      return;
    }
    if (!live()) return;
    // The context resolved to a store that is closed by now: the project is gone again.
    if (project.store.isClosed) {
      unbind(current, deps.removedError(projectId));
      return;
    }
    await bindProject(current, project, live);
  };

  return {
    /** A new subscriber's frame. A removal, re-add or store close while it is read makes it
     *  stale: read the binding that is current then instead. */
    async snapshot() {
      if (bound?.project.store.isClosed) {
        if (session) stopBinding(session);
        bound = undefined;
        unavailable = deps.removedError(projectId);
      }
      if (!bound && session) await rebind(session).catch(() => undefined);
      for (;;) {
        const binding = bound;
        if (!binding) return unavailableSnapshot(unavailable ?? deps.removedError(projectId));
        const snapshot = await binding.publisher.snapshot();
        if (bound === binding) return remember(snapshot);
      }
    },
    start(publish) {
      const current: Session = { publish, stopBound: undefined, offClosed: undefined, generation: 0, offEvents: () => undefined };
      session = current;
      // A store that closed between this publisher's creation and its start binds nothing: the
      // subscriber's snapshot resolves the id again.
      if (bound?.project.store.isClosed) {
        bound = undefined;
        unavailable = deps.removedError(projectId);
      }
      if (bound) activate(current, bound);
      current.offEvents = deps.onProjectEvent((event, id) => {
        if (session !== current || id !== projectId) return;
        if (event === 'removed') onRemoved(current);
        // `ready` builds a context for an id that may now resolve; a bound topic has its context.
        else if (event === 'added' || !bound) void rebind(current).catch(() => undefined);
      });
      return () => {
        if (session === current) session = undefined;
        current.offEvents();
        stopBinding(current);
      };
    },
  };
}
