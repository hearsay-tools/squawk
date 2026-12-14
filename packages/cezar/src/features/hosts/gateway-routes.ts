/**
 * Plugin HTTP handler registration for the main-server host gateway
 * (`ALL /api/v1/hosts/:hostId/api/v1/*`, hearsay-tools/squawk#4540).
 */
import type { HttpHandlerRouteDefinition, HttpRouteContext } from '@hearsay-tools/squawk/plugin';
import {
  handleHostGatewayRequest,
  type HostGatewayOptions,
  type HostGatewaySupervisor,
} from './gateway.ts';
import { getHostSupervisorManager } from './supervisor.ts';

export const HOST_GATEWAY_ROUTE_ID = 'hosts-gateway';
export const HOST_GATEWAY_PATH = '/api/v1/hosts/:hostId/api/v1/*';

export interface HostGatewayRouteOptions extends HostGatewayOptions {
  /** Optional supervisor seam override for tests (injects a stand-in without SSH). */
  supervisor?: HostGatewaySupervisor | undefined;
}

export function createHostGatewayHttpRoute(
  options: HostGatewayRouteOptions = {},
): HttpHandlerRouteDefinition {
  return {
    id: HOST_GATEWAY_ROUTE_ID,
    method: 'ALL',
    path: HOST_GATEWAY_PATH,
    managesBodyLimit: true,
    skipCompression: true,
    handle: (request: Request, context: HttpRouteContext) => {
      const supervisor = options.supervisor
        ?? (context.server ? getHostSupervisorManager(context.server) : undefined);
      return handleHostGatewayRequest(request, { home: context.home, supervisor }, options);
    },
  };
}

export const hostGatewayHttpRoute: HttpHandlerRouteDefinition = createHostGatewayHttpRoute();
