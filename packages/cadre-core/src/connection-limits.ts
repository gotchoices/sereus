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

import { DEFAULT_MAX_CONNECTIONS, type Libp2pConnectionLimits } from '@optimystic/db-p2p';
import type { ConnectionCounts, NetworkConfig } from './types.js';
import { definedEntries } from './defined-entries.js';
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
 * A count the host left unset is ABSENT from the result, not present as `undefined`: Optimystic's
 * own default applies to an absent one, and an explicit `undefined` would read to the next person
 * as a stated value. That is also how a relay-running node whose slot count is BELOW that default
 * is left at the default rather than lowered to its slots ({@link resolveMaxConnections}). No
 * count is re-validated here — db-p2p's `assertConnectionCount` refuses anything that is not a
 * whole number at or above 1 where the node is built, naming the field.
 */
export function resolveNodeConnectionLimits(
  network: NetworkConfig | undefined,
  relayServer: ResolvedRelayServer
): NodeConnectionLimits {
  const { connectionManager, rpcDeadlines } = optimysticDialLimits(network?.linkRoundTripMs);
  const stated = network?.connectionCounts;
  return {
    connectionManager: { ...connectionManager, ...definedEntries(stated), ...resolveMaxConnections(stated, relayServer) },
    rpcDeadlines
  };
}

/**
 * `{ maxConnections }` when this node's relay server needs a higher count than the node would
 * otherwise run at, or `{}` so whatever the stated counts gave stands. Spread AFTER them, because
 * the floor overrides a stated count below it.
 *
 * The floor is weighed against the count the node would really run at — a stated one, or
 * {@link DEFAULT_MAX_CONNECTIONS} when the host stated none — and not against zero: a SMALL
 * reservation store must not pull a node UNDER the default it would have had with no relay server
 * at all. An embedder who shrinks `maxReservations` to 8 — which `docs/network/relay.md` →
 * "Limits and accepted tradeoffs" contemplates, and which the warning below suggests — would
 * otherwise silently get 8 connections instead of 16.
 *
 * Written as `!(floor > baseline)` rather than `floor <= baseline` so that a stated `NaN` takes
 * this branch and survives into the result, where db-p2p's `assertConnectionCount` refuses it
 * naming the field; a `>` test against a `NaN` baseline would otherwise replace it with the floor.
 */
function resolveMaxConnections(
  stated: ConnectionCounts | undefined,
  relayServer: ResolvedRelayServer
): Pick<Libp2pConnectionLimits, 'maxConnections'> | Record<string, never> {
  const floor = relayConnectionFloor(relayServer);
  if (floor === undefined) {
    return {};
  }
  if (!(floor > (stated?.maxConnections ?? DEFAULT_MAX_CONNECTIONS))) {
    return {};
  }
  if (stated?.maxConnections !== undefined) {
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
  return { maxConnections: floor };
}
