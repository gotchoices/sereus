/**
 * The whole of `NodeOptions.connectionManager` one cadre node states to Optimystic: the dial
 * DEADLINES derived from the declared link (`link-budget.ts`), plus the admission COUNTS, which
 * no link derives.
 *
 * One function so no build site can state one half and forget the other. Both node kinds call it
 * exactly once — the control node (`cadre-node.ts` → `buildControlNodeOptions`) and every strand
 * node (`strand-instance-manager.ts` → `buildStrandRuntime`) — the way one `resolveRelayServer`
 * answers the relay question for both.
 *
 * WHY the counts are not in `link-budget.ts`. A count is not a deadline: no round trip derives
 * it, and that module is declared the one place a new deadline over the link is written. The
 * answer here also needs the node's resolved reservation-slot count, which the budget module has
 * no business importing.
 */

import type { Libp2pConnectionLimits } from '@optimystic/db-p2p';
import type { ConnectionCounts, NetworkConfig } from './types.js';
import { optimysticDialLimits, type OptimysticDialLimits } from './link-budget.js';
import { relayConnectionFloor, type ResolvedRelayServer } from './relay-server.js';

/** The deadlines and the counts one node states to Optimystic, in the shape `NodeOptions` takes. */
export interface NodeConnectionLimits {
  /** `NodeOptions.connectionManager`: the two dial deadlines, plus whichever counts are stated. */
  connectionManager: OptimysticDialLimits['connectionManager'] & ConnectionCounts;
  /** `NodeOptions.rpcDeadlines`, unchanged from {@link optimysticDialLimits}. */
  rpcDeadlines: OptimysticDialLimits['rpcDeadlines'];
}

/**
 * Resolve what one node built from `network`, running `relayServer`, states to Optimystic.
 *
 * The deadlines come from {@link optimysticDialLimits} unchanged. The counts come from
 * `network.connectionCounts`, except that a node running the relay server takes at least
 * {@link relayConnectionFloor} connections ({@link NetworkConfig.connectionCounts} for why).
 *
 * A count the host left unset on a node that runs no relay server is ABSENT from the result, not
 * present as `undefined`: Optimystic's own default applies to an absent one, and an explicit
 * `undefined` would read to the next person as a stated value. No count is re-validated here —
 * db-p2p's `assertConnectionCount` refuses anything that is not a whole number at or above 1
 * where the node is built, naming the field.
 */
export function resolveNodeConnectionLimits(
  network: NetworkConfig | undefined,
  relayServer: ResolvedRelayServer
): NodeConnectionLimits {
  const { connectionManager, rpcDeadlines } = optimysticDialLimits(network?.linkRoundTripMs);
  const stated = network?.connectionCounts;
  return {
    connectionManager: { ...connectionManager, ...definedCounts(stated), ...resolveMaxConnections(stated, relayServer) },
    rpcDeadlines
  };
}

/** `connectionCounts` without its `undefined`-valued keys, so an unset count stays absent. */
function definedCounts(stated: ConnectionCounts | undefined): Partial<ConnectionCounts> {
  return Object.fromEntries(Object.entries(stated ?? {}).filter(([, count]) => count !== undefined));
}

/**
 * `{ maxConnections }` when this node runs a relay server, or `{}` so whatever
 * {@link definedCounts} produced stands. Spread AFTER it, because the floor overrides a stated
 * count that is below it.
 *
 * A `NaN` survives `Math.max` unchanged and is still refused downstream by db-p2p's
 * `assertConnectionCount`, so nothing here needs to guard against one.
 */
function resolveMaxConnections(
  stated: ConnectionCounts | undefined,
  relayServer: ResolvedRelayServer
): Pick<Libp2pConnectionLimits, 'maxConnections'> | Record<string, never> {
  const floor = relayConnectionFloor(relayServer);
  if (floor === undefined) {
    return {};
  }
  if (stated?.maxConnections !== undefined && stated.maxConnections < floor) {
    // An operator who states a count below the floor is running a node that does not do what
    // their configuration says, and silently replacing their number is not what cadre does
    // elsewhere (`warnIfAnnounceAddrsDiscardRelay` in `cadre-node.ts` warns in the same shape).
    console.warn(
      `network.connectionCounts.maxConnections is ${stated.maxConnections} on a node that grants ` +
      `${floor} relay reservation slots. Holding a slot needs an open connection, so ${floor} is used ` +
      'instead: a relay that grants more slots than it accepts connections refuses the machines it ' +
      'has room for. Raise the count, or lower network.relayServerInit.reservations.maxReservations.'
    );
  }
  return { maxConnections: Math.max(stated?.maxConnections ?? 0, floor) };
}
