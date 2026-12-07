/**
 * The `transports` option for a cadre-built libp2p node, control and strand alike.
 *
 * cadre-core owns this list wherever it has one, because every list it hands over is widened to
 * admit a path-bearing WebSocket address (`http-path-transport.ts` → {@link withHttpPathDialing})
 * and a node built from the stock list cannot dial one — it fails with `NoValidAddressesError`,
 * which on a published strand address is silent unreachability.
 *
 * On top of that widening, a STRAND node on a machine that configured `network.strandWsPort` gets
 * its WebSocket listener redirected onto the machine's one shared server, so every strand it runs
 * is published on one port (`strand-shared-ws-port.ts`).
 *
 * And a node whose bare `/p2p-circuit` search entries cadre generated for
 * configured relays gets two more wrappers: {@link withoutRelayDiscovery}, so libp2p's relay
 * discovery cannot hand those slots to some other relay-capable peer before the per-relay
 * supervisors fill them (see `relay-reservation.ts`, "WHY LIBP2P'S RELAY DISCOVERY IS SWITCHED
 * OFF"), and {@link withReservationCompletionBudget}, so the reservation each supervisor drives is
 * bounded by the declared link rather than by libp2p's flat default.
 *
 * The wrappers need a list to wrap, and cadre-core cannot build one of its own. React Native and
 * browser embedders always supply one (`network.transports`); a Node host supplies the default
 * list through `network.defaultTransports` instead, since db-p2p builds its default internally and
 * it names `@libp2p/tcp`, which this module's graph must not reach (`node-default-transports.ts`).
 * A node that supplies NEITHER keeps db-p2p's own list, unwidened — see
 * {@link resolveTransportList} for why cadre-core cannot substitute a list there, and
 * `tickets/blocked/decide-cadre-node-with-no-transport-list` for the decision that would
 * close it.
 */

import debug from 'debug';
import type { Libp2pTransports } from '@optimystic/db-p2p';
import { withHttpPathDialing } from './http-path-transport.js';
import { withReservationCompletionBudget, withoutRelayDiscovery } from './relay-reservation.js';
import { relayReservationBudgetMs } from './link-budget.js';
import type { ListenTransportOptions } from './relay-addrs.js';
import type { StrandWsListener } from './strand-shared-ws-port.js';
import type { NetworkConfig } from './types.js';

const log = debug('sereus:cadre:node-transports');

/**
 * The `transports` option to spread into a node's `createLibp2pNode` options.
 *
 * Composition order is {@link withReservationCompletionBudget} over {@link withoutRelayDiscovery}
 * over `StrandWsListener.wrap` over {@link withHttpPathDialing}, innermost last. The order carries
 * no meaning — each wrapper writes different fields of the built transport — but it is fixed so
 * there is one shape to read. The path widening is applied to whichever list arm won, once, before
 * the others compose onto it; the shared-port wrap applies only to a strand node whose machine
 * configured one, and the relay wrappers only to a supervised node, since with no cadre-generated
 * `/p2p-circuit` entry there is no slot for discovery to take and no supervisor driving a
 * reservation.
 *
 * @param listenTransports what the node's resolved listen entries imply (`resolveTransportOptions`
 *   in `relay-addrs.ts`), handed to `network.defaultTransports`.
 * @param relaySlotsSupervised whether cadre generated this node's bare `/p2p-circuit` entries for
 *   configured relays and runs a supervisor over them — `network.relayAddrs` on the control node,
 *   a non-empty relay list from `strandNodeAddrs` on a strand node.
 * @param strandWsListener the machine's shared WebSocket listener, passed ONLY from
 *   `strand-instance-manager.ts`: the shared port is the strands', so the control node's list is
 *   never redirected onto it. Its `wrap` points this node's WebSocket listener at the shared
 *   server (`strand-shared-ws-port.ts`).
 */
export function nodeTransportsOption(
  network: NetworkConfig | undefined,
  listenTransports: ListenTransportOptions,
  relaySlotsSupervised: boolean,
  strandWsListener?: StrandWsListener
): { transports?: Libp2pTransports } {
  const resolved = resolveTransportList(network, listenTransports);
  if (resolved === undefined) {
    // No list to wrap, so no shared port either. `resolveStrandWsPort` refuses a
    // `network.strandWsPort` on a node with no transport list for exactly this reason: skipping
    // the wrap while still publishing a path-bearing address is the silent unreachability the
    // mechanism exists to avoid. So a listener cannot reach here with a port configured.
    return {};
  }
  const transports = strandWsListener
    ? strandWsListener.wrap(withHttpPathDialing(resolved))
    : withHttpPathDialing(resolved);
  if (!relaySlotsSupervised) {
    return { transports };
  }
  const reservationBudgetMs = relayReservationBudgetMs(network?.linkRoundTripMs);
  return { transports: withReservationCompletionBudget(withoutRelayDiscovery(transports), reservationBudgetMs) };
}

/**
 * The list this node is built from, in precedence order, or `undefined` to leave `transports` off
 * and let `@optimystic/db-p2p` build its own default list.
 *
 * 1. **`network.transports`** — the embedder's list (React Native, the browser, the integration
 *    harness, every cadre-core spec that passes one). An embedder supplying factories owns
 *    transport policy, so its list wins wherever it is set.
 * 2. **`network.defaultTransports(listenTransports)`** — the injected Node list
 *    (`@serfab/cadre-core/node-default-transports`, which cadre-cli always passes). It mirrors
 *    db-p2p's own default list and is the only thing in this repository that can supply
 *    `@libp2p/tcp` and `@libp2p/webrtc`; it reads the same switches the listen entries derived.
 *    Taken for EVERY node that passes the field, not just the two kinds that used to need it (a
 *    supervised node, and a `/webrtc` listen entry db-p2p's own list cannot carry), because the
 *    `/http-path` widening is worth the same to all of them and the list is the same list db-p2p
 *    would have built.
 * 3. **Neither** — `transports` is left off and db-p2p builds the list, which cadre-core then
 *    cannot widen. Such a node cannot dial a path-bearing strand address (`NoValidAddressesError`
 *    on every address of a machine serving its strands on one port).
 *
 * WHY ARM 3 IS NOT A LIST OF CADRE'S OWN. cadre-core's main module graph must not reach
 * `@libp2p/tcp`, so any list built here is WebSocket and circuit-relay only — and substituting one
 * takes TCP AWAY from a node that was dialing over it. What a node dials is not knowable when it
 * is built: its listen set says nothing about it (`relay-reservation.spec.ts` stands up a node
 * listening on a bare `/p2p-circuit` that dials a relay at a plain `/ip4/…/tcp/…` address, and
 * `cadre-node-relay-optional.spec.ts` does the same with an empty listen set), and bootstrap peers
 * and relay addrs arrive as strings long after. So the choice here is between leaving db-p2p's
 * list alone and REFUSING to build such a node at all; the second is a user-facing API change
 * with a measured cost, which is why it is a decision and not this function's to make
 * (`tickets/blocked/decide-cadre-node-with-no-transport-list`).
 */
function resolveTransportList(
  network: NetworkConfig | undefined,
  listenTransports: ListenTransportOptions
): Libp2pTransports | undefined {
  if (network?.transports) {
    return network.transports;
  }
  const injected = network?.defaultTransports?.(listenTransports);
  if (injected === undefined) {
    log('No transport list was supplied (network.transports or network.defaultTransports), so ' +
      '@optimystic/db-p2p builds its own and this node can dial no /http-path WebSocket address ' +
      '— no machine serving several strands on one port is reachable from it.');
  }
  return injected;
}
