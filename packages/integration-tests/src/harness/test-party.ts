/**
 * TestParty factory for integration tests.
 *
 * Creates parties with owner nodes and optional drone nodes,
 * all using real libp2p networking and real ControlDatabase.
 */

import debug from 'debug';
import { createLibp2pNode, memoryNodeStorage } from '@optimystic/db-p2p';
import { ControlDatabase, CONTROL_CLUSTER_POLICY, CONTROL_REPLICATION_BREADTH, NODE_ROLE_PRESETS } from '@serfab/cadre-core';
import type { NodeClass } from '@serfab/cadre-core';
import type { Libp2p } from '@libp2p/interface';
import type { IRepo } from '@optimystic/db-core';
import { allocatePort, releasePorts } from './port-allocator.js';
import { createTestOwnerKey } from './owner-key.js';
import type { TestParty, TestCadreNode, CreatePartyOptions } from './types.js';

const log = debug('sereus:integration:party');

/**
 * Extended Libp2p node with coordinatedRepo attached by createLibp2pNode.
 */
interface Libp2pNodeWithRepo extends Libp2p {
  coordinatedRepo: IRepo;
}

/**
 * Create a test cadre node with real libp2p networking
 */
async function createTestNode(
  networkName: string,
  bootstrapNodes: string[],
  nodeClass: NodeClass
): Promise<TestCadreNode> {
  const port = await allocatePort();

  log('Creating node on port %d for network %s', port, networkName);

  const node = await createLibp2pNode({
    port,
    bootstrapNodes,
    networkName,
    storage: memoryNodeStorage(),
    // The class's own `overlayTier` role, not a second copy of the mapping: a bare harness node
    // must take the tier `CadreNode` would have given it (`cadre-core/src/node-roles.ts`).
    fretProfile: NODE_ROLE_PRESETS[nodeClass].overlayTier,
    // These are CONTROL-network nodes (networkName `control-<partyId>`), so they must
    // match what CadreNode configures for its control node: a narrower cohort here
    // would leave a party member dependent on read repair, which cannot converge at a
    // two-member cohort.
    clusterSize: CONTROL_REPLICATION_BREADTH,
    // The same policy object production runs — see CONTROL_CLUSTER_POLICY for why it is
    // shared rather than copied. `basic-connectivity.integration.ts` asserts the threshold
    // a live harness node resolves from it.
    // NOTE: the owner's FRET ring reaches all party members within a few seconds of
    // party creation (measured: sub-second for a three-node party, ~5s worst
    // observed), so a write issued right after `createTestParty` resolves
    // can still see a self-only cohort — it races the ring, not a permanent gap.
    // Such a write commits on the writer's own vote under `allowClusterDownsize`.
    // Scenarios that need a real multi-peer cohort must wait for it with
    // `waitForControlCohort` (`harness/control-cohort.ts`).
    clusterPolicy: CONTROL_CLUSTER_POLICY,
    arachnode: { enableRingZulu: true }
  }) as Libp2pNodeWithRepo;

  const multiaddrs = node.getMultiaddrs().map(ma => ma.toString());
  const peerId = node.peerId.toString();

  // If we requested an ephemeral port (0), infer the actual bound TCP port from the listen multiaddrs.
  // This is best-effort: if we can't find it, we keep the requested port.
  const inferredPort = multiaddrs
    .map(addr => addr.match(/\/tcp\/([0-9]+)/)?.[1])
    .find(Boolean);
  const actualPort = inferredPort ? Number(inferredPort) : port;

  log('Node created: %s listening on %j', peerId, multiaddrs);

  return {
    libp2p: node,
    peerId,
    port: actualPort,
    multiaddrs,
    nodeClass,
    coordinatedRepo: node.coordinatedRepo
  };
}

/**
 * Create a test party with owner node and optional drones
 */
export async function createTestParty(options: CreatePartyOptions): Promise<TestParty> {
  const { name, droneCount = 0, droneNodeClass = 'server' } = options;
  
  // Generate unique party ID
  const partyId = `party-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const networkName = `control-${partyId}`;
  
  log('Creating test party: %s (id: %s)', name, partyId);
  
  const ownerKey = createTestOwnerKey();
  log('Generated owner key: %s', ownerKey.publicKey);

  // Create owner node first (no bootstrap - it IS the bootstrap)
  const ownerNode = await createTestNode(networkName, [], 'device');
  
  // Get bootstrap addresses from owner node
  const bootstrapAddrs = ownerNode.multiaddrs;
  
  // Create drone nodes if requested
  // NOTE: drones bootstrap only to the owner (bootstrapAddrs). Each learns its siblings'
  // addresses from the signed address records in FRET's neighbour snapshots and dials
  // them, so every member's cohort converges to the whole party.
  const droneNodes: TestCadreNode[] = [];
  for (let i = 0; i < droneCount; i++) {
    log('Creating drone node %d/%d for party %s', i + 1, droneCount, name);
    const drone = await createTestNode(networkName, bootstrapAddrs, droneNodeClass);
    droneNodes.push(drone);
  }
  
  log('Party %s created with %d total nodes', name, 1 + droneNodes.length);

  // Create and initialize the ControlDatabase for this party
  const controlDatabase = new ControlDatabase({
    partyId,
    libp2pNode: ownerNode.libp2p,
    coordinatedRepo: ownerNode.coordinatedRepo
  });
  await controlDatabase.initialize();
  log('ControlDatabase initialized for party %s', name);

  // Genesis, as a founding node runs it: every control table's empty collection, then the owner key.
  await controlDatabase.ensureOwnerKey(ownerKey.publicKey);
  log('Owner key inserted for party %s', name);

  return {
    partyId,
    name,
    ownerKey,
    ownerNode,
    droneNodes,
    bootstrapAddrs,
    controlDatabase
  };
}

/**
 * Shut down a test party and release resources
 */
export async function shutdownTestParty(party: TestParty): Promise<void> {
  log('Shutting down party: %s', party.name);

  // Close the ControlDatabase first
  try {
    await party.controlDatabase.close();
    log('ControlDatabase closed for party %s', party.name);
  } catch (err) {
    log('Error closing ControlDatabase for %s: %s', party.name, (err as Error).message);
  }

  const allNodes = [party.ownerNode, ...party.droneNodes];
  const ports: number[] = [];

  for (const node of allNodes) {
    try {
      await node.libp2p.stop();
      ports.push(node.port);
    } catch (err) {
      log('Error stopping node %s: %s', node.peerId, (err as Error).message);
    }
  }

  releasePorts(ports);
  log('Party %s shutdown complete', party.name);
}

