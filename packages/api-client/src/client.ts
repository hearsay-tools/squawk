import { hc } from 'hono/client'
import type { Hono } from 'hono'
import type { ClientRequest, ClientRequestOptions, ClientResponse } from 'hono/client'
import type { ExtractSchema, Schema } from 'hono/types'
import type { SuccessStatusCode } from 'hono/utils/http-status'

/**
 * Typed HTTP client for /api/v1. Supply the service AppType as a type argument; this package has
 * no runtime service dependency. Example: createSquawkClient<AppType>({ baseUrl }).
 */
export interface SquawkClientOptions {
  /**
   * Where the service lives — `https://cezar.example.com`, or a path prefix behind a proxy.
   *
   * Defaults to `''` (same origin), which is the cockpit's own case: the service serves the
   * bundle and owns `/api/*` under the same authority, so a root-relative request is correct
   * and needs no configuration.
   */
  baseUrl?: string
  /**
   * Bearer token, attached as `Authorization: Bearer <token>` when set.
   *
   * Unset is the normal local case: a loopback cockpit has no auth to satisfy. It is the
   * opt-in remote-access mode that issues tokens.
   */
  token?: string
  /** Extra headers merged into every request (after the auth header, so they can override). */
  headers?: Record<string, string>
  /** Custom fetch — for tests (dispatch straight into a Hono app) or a wrapped transport. */
  fetch?: ClientRequestOptions['fetch']
}

/** The next path segment after `At`, for each route path in `P`. */
type NextSegment<P extends string, At extends string> = P extends `${At}/${infer Rest}`
  ? Rest extends `${infer Segment}/${string}` ? Segment : Rest
  : never

type RoutesUnder<P extends string, At extends string> = P extends `${At}/${string}` ? P : never

type RouteAt<S, Path extends string> = Path extends keyof S
  ? S[Path] extends Schema[string] ? ClientRequest<string, Path, S[Path]> : never
  : unknown

/** `S` as nested path segments. `P` is the route paths below `At`. */
type RouteTree<S, P extends string, At extends string = ''> = {
  [Segment in NextSegment<P, At> as Segment extends '' ? 'index' : Segment]:
    & RouteAt<S, `${At}/${Segment}`>
    & ([RoutesUnder<P, `${At}/${Segment}`>] extends [never]
      ? unknown
      : RouteTree<S, RoutesUnder<P, `${At}/${Segment}`>, `${At}/${Segment}`>)
}

/**
 * The type `hc<T>` returns, built one path segment at a time. Hono's own type makes one object
 * per route and compares them all to merge them, which took most of the typecheck's CPU time.
 */
export type SquawkClient<T> = RouteTree<ExtractSchema<T>, keyof ExtractSchema<T> & string>

/**
 * Build a typed client for a Squawk service.
 *
 * `T` is the service's `AppType`. It is left unconstrained so that a JS consumer, or a
 * consumer that does not want the server package installed, still gets a working (untyped)
 * client instead of a type error.
 */
export function createSquawkClient<
  // The three `any`s are Hono's own constraint on `hc` (Env, Schema, BasePath) — narrowing
  // them here would reject perfectly good app types. `Hono` as the default is the untyped
  // fallback: `createSquawkClient()` with no type argument still returns a working client.
  T extends Hono<any, any, any> = Hono,
>(options: SquawkClientOptions = {}): SquawkClient<T> {
  const { baseUrl = '', token, headers, fetch } = options
  const client: unknown = hc(baseUrl, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    ...(fetch ? { fetch } : {}),
  })
  return client as SquawkClient<T>
}

/**
 * Select every successful 2xx JSON response branch, including 201, while excluding error and
 * non-JSON branches.
 */
export type Ok<R> = R extends ClientResponse<infer T, infer S, 'json'>
  ? S extends SuccessStatusCode
    ? T
    : never
  : never

/**
 * Like Ok<R>, with a branded error type when no successful JSON branch exists. Mixed-format
 * routes keep their successful JSON branch.
 */
export type OkJson<R> = [Ok<R>] extends [never]
  ? { readonly __error: 'this route has no JSON response; read it as text instead' }
  : Ok<R>
