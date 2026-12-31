import type { PrivateKey } from '@libp2p/interface';
import type { ConnectionCounts, NodeClass, NodeRoles, LatencyHint, PortReach, StrandFilter, PushCredentials, StrandReactivityConfig } from '@serfab/cadre-core';

/**
 * One extension package this machine's operator loaded: a module the node imports at start and
 * runs against the host interface in `@serfab/cadre-core`'s `node-extension.ts`, but only while
 * the party's own `CadreControl.Extension` row makes that extension live
 * (docs/cadre/extensions.md → "Packages an operator loads on a machine").
 */
export interface ExtensionConfig {
  /**
   * What to import: a package name (`@example/sereus-notifier`), or a path to the module's entry
   * file. A relative or absolute path resolves against the config file's own directory; a package
   * name is left to Node, which resolves it from cadre-cli's own location, so it must be installed
   * where this node's cadre-cli can see it. See `extensions/load-extensions.ts`.
   */
  module: string;
  /**
   * The settings this package owns. Checked here only for being a mapping: a package that exports
   * `checkOptions` has its settings checked against it once the module is imported, and one that
   * does not gets them through unchecked, which is its author's choice.
   */
  options?: Record<string, unknown>;
  /**
   * The strands this package may claim and run SQL on: `true` for every app's, or the app ids
   * (`SAppConfig.id`) whose strands it may. Absent, it reaches none
   * (docs/cadre/extensions.md → "Strand access").
   */
  strandAccess?: true | string[];
  /**
   * The other apps' extensions this package may open, as this machine: `true` for every
   * extension, or their ids. Absent, it opens none (docs/cadre/extensions.md → "Extension access").
   */
  extensionAccess?: true | string[];
}

/** The forms the `strandFilter` key may take in a config file. */
export type StrandFilterConfig =
  | 'all'
  | 'none'
  | { sAppId: string }
  | { strandId: string };

/**
 * The validated, complete node configuration: what a config file plus its environment
 * overrides amount to once `validateConfig` has accepted them. Every key here is checked at
 * start — an unknown, retired or ill-typed key fails start naming the key and its source.
 *
 * The field tables in `schema.ts` are typed against this interface, so a key added here
 * without a checker is a compile error rather than a silently accepted setting.
 */
export interface CliConfig {
  /**
   * Node identity. `keyFile` is the only accepted key — the loader rejects anything else in this
   * block (including the retired `protobufKeyFile` / `privateKeyHex`) rather than resolving to no
   * identity and silently generating a fresh keypair.
   */
  identity?: {
    /**
     * Path to the node's private key file: a **libp2p protobuf-encoded private key**
     * (`privateKeyToProtobuf` output, raw binary — no hex or base64 layer). This is the one
     * on-disk identity format in the repo; both writers emit exactly it — `cadre enroll create`
     * as `<name>.key`, and cadre-host as each managed node's `identity.key`. A file in any other shape
     * fails to load rather than being guessed at.
     */
    keyFile?: string;
  };

  /** Control network configuration */
  controlNetwork: {
    /** UUID of the party/control network */
    partyId: string;
    /** Multiaddrs of bootstrap nodes */
    bootstrapNodes: string[];
  };

  /** What kind of machine this node runs on: a device or a server */
  nodeClass: NodeClass;

  /**
   * Per-role overrides of what {@link nodeClass} means — each of the five decisions the class
   * would otherwise settle, settable one at a time. Absent, or present and empty, leaves every
   * role at the class's preset. See `CadreNodeConfig.roles` in `@serfab/cadre-core` for what each
   * role does, and `docs/cadre/node.md` → "Node classes" for the presets.
   */
  roles?: Partial<NodeRoles>;

  /** Strand filter configuration */
  strandFilter?: StrandFilterConfig;

  /**
   * Optimystic change notifications on this node's strand nodes, so an app on another machine
   * is told a strand table changed instead of polling. Off when absent. `enabled` is required;
   * `strandIds` narrows it to those strands (absent or empty: every strand this node runs). See
   * `CadreNodeConfig.strandReactivity` in `@serfab/cadre-core` for what enabling costs and exposes.
   */
  strandReactivity?: StrandReactivityConfig;

  /** Storage configuration (required for a server node) */
  storage?: {
    type: 'memory' | 'file';
    path?: string;
    /**
     * How many bytes of this machine each network this node serves may use, passed to every node
     * the process builds as `StorageConfig.allotmentBytes`. It bounds one network's share, not the
     * machine: see `CadreNodeConfig.storage.allotmentBytes` in `@serfab/cadre-core`. Left out on a
     * `file` store, the node measures against the free space the filesystem reports instead. A
     * `memory` store may not have one at all — nothing measures it, so the validator refuses the
     * key rather than letting the node drop it (`storageCrossFields` in `schema.ts`).
     */
    allotmentBytes?: number;
  };

  /** Network configuration */
  network?: {
    /**
     * Addresses this machine's nodes bind. Only TCP, WebSocket (`/ws`, `/wss`) and
     * circuit-relay addresses can be bound from a config file — a config file cannot
     * express a libp2p transport factory, so anything else (`/quic-v1`, `/webtransport`)
     * fails startup naming the address and the package it would need. A `/ws` entry
     * brings its own transport. WebRTC has a setting of its own (`webrtc` below) and a
     * `/webrtc` entry here is refused. See `NetworkConfig.listenAddrs` in
     * `@serfab/cadre-core`.
     */
    listenAddrs?: string[];
    /**
     * Addresses to advertise INSTEAD OF `listenAddrs`, for a node reachable at a
     * different address than it binds. A non-empty value replaces everything the
     * node advertises — including the `/p2p-circuit` address a `relayAddrs`
     * reservation earns it, which the node warns about at start. Prefer
     * `appendAnnounceAddrs` unless you mean to discard the rest. A malformed entry
     * fails startup. See `NetworkConfig.announceAddrs` in `@serfab/cadre-core`.
     */
    announceAddrs?: string[];
    /**
     * Addresses to advertise IN ADDITION TO `listenAddrs` — the usual way to make a
     * node reachable at a public address without losing its other advertised ones.
     * Ignored while `announceAddrs` is non-empty. See
     * `NetworkConfig.appendAnnounceAddrs` in `@serfab/cadre-core`.
     */
    appendAnnounceAddrs?: string[];
    /**
     * The hosts this machine is reachable at from outside, as host-only multiaddr prefixes
     * naming NO port — `/dns4/server.example.com`, `/ip4/198.18.7.4`. Each of this
     * machine's nodes adds them to what it advertises, carrying the port it bound itself,
     * so this is the setting that makes a per-strand node dialable from another party
     * (`announceAddrs` and `appendAnnounceAddrs` name a port, which is the control node's,
     * so only the control node takes them).
     *
     * A machine whose own interface holds a public address needs no setting — a node
     * publishes that itself. Set this for a DNS name, or for a machine reached at an
     * address none of its interfaces holds (one-to-one NAT, as on EC2). An entry naming a
     * port, or one that does not parse, fails startup. See `NetworkConfig.publicHosts` in
     * `@serfab/cadre-core`.
     */
    publicHosts?: string[];
    /**
     * Which of the ports this machine bound the hosts in `publicHosts` actually reach, and
     * under which number from outside: key = the port bound here, value = the port a peer
     * dials. The two differ whenever a router entry or a container publishes an inside port
     * under another number.
     *
     * A value may instead be `{ port?, tls? }`, whose `tls` lists the TLS proxies in front of
     * that port, each a DNS name and a TCP port (`/dns4/node.example/tcp/443`). The node
     * announces each as a `wss://` address, whether or not `publicHosts` names anything: a page
     * served over HTTPS may not open a plain `ws://` connection.
     *
     * **Absent and empty mean different things**, unlike `publicHosts` where empty means
     * unset. Absent is no restriction — every bound port advertised at its own number, which
     * is what a node with no manager gets. Present but empty means the declared hosts reach
     * NO port, so no declared-host address is advertised at all. A present map restricts, so
     * one written to add a proxy must also list every other port to be announced.
     *
     * A malformed entry fails startup, naming it. Set it where a router or a container
     * forwards on a different outside number, or where a TLS proxy answers; a manager that
     * learns the mapping while the node runs replaces it through `PUT /public-reach` on the
     * health port instead. See `NetworkConfig.publicPorts` in `@serfab/cadre-core`.
     */
    publicPorts?: Record<number, number | PortReach>;
    /**
     * The one WebSocket port every per-strand node of this machine publishes on, with the
     * strand's node named in the web-address path.
     *
     * Absent, each strand node binds a WebSocket port of its own and a manager needs one router
     * entry per strand. Set it — with a single router forward, UPnP mapping or published port for
     * that number — and every strand this machine serves is reachable through it, however many
     * come and go.
     *
     * It needs exactly one plain WebSocket entry in `listenAddrs` (`/ip4/0.0.0.0/tcp/4002/ws`):
     * the shared port replaces that entry's port for the strand nodes, so the interface stays the
     * one written here. The per-strand TCP port is unaffected — the operating system picks it and
     * the node remembers it. A port outside 1..65535, a port `listenAddrs` already names, no
     * WebSocket entry, more than one, or a `/wss` entry only, all fail startup. See
     * `NetworkConfig.strandWsPort` in `@serfab/cadre-core`.
     */
    strandWsPort?: number;
    relayAddrs?: string[];
    /**
     * Offer a WebRTC address as well, so that a peer reaching this machine through a relay
     * can move the connection onto a direct path. Off when absent.
     *
     * It needs a relay: WebRTC's connection setup is signalled over the relayed connection,
     * so with no `relayAddrs` entry there is no signalling path and the node logs once at
     * start and carries on unchanged. On a machine with a public or forwarded address it buys
     * nothing — peers already reach it directly. On one behind NAT that can only be reached
     * through a relay, it takes the forwarded bytes off the relay wherever a direct path
     * exists.
     *
     * Turning it on loads `@libp2p/webrtc`, whose Node build needs a `node-datachannel`
     * native binary for the platform; the start fails naming the module when there is none.
     * The cadre-cli README lists the platforms that have one. Leaving it off loads nothing.
     *
     * The flag is the ONLY way to ask for it: a hand-written `/webrtc` entry in
     * `listenAddrs` is rejected, since it would be a second surface for the same thing
     * without the transport or the ICE servers that make it work.
     */
    webrtc?: boolean;
    /**
     * STUN servers for `webrtc` above, as a comma-separated list of `stun:` URLs, replacing
     * the ones derived from `relayAddrs`. Each Sereus relay answers STUN on port 3478, so
     * the derived set is right for a relay running the shipped container; set this for a
     * relay that answers STUN elsewhere, or to use a STUN server that is not a relay. See
     * `NetworkConfig.stunUrls` in `@serfab/cadre-core`.
     */
    stunUrls?: string;
    /**
     * Enable circuit relay server - allows this node to relay connections for other peers.
     * Defaults to true for server nodes, false for a device.
     */
    enableRelay?: boolean;
    /**
     * Cap on concurrent circuit-relay reservations this node's relay server grants to
     * peers it cannot (yet) recognize as authorized members. Default 8; 0 refuses every
     * unauthorized reservation. Only meaningful while `enableRelay` is on. See
     * `NetworkConfig.unauthorizedRelayReservationCap` in `@serfab/cadre-core`.
     */
    unauthorizedRelayReservationCap?: number;
    /**
     * How long ONE peer of a block's replication group gets to answer ONE read-path request,
     * in milliseconds, for this machine's control node and every strand node it runs. Unset
     * takes two link round trips at `linkRoundTripMs` below — 7000 ms at its default, sized
     * for two parties that reach each other only through a relay; a deployment that is all
     * LAN can lower it so a departed peer stops holding up a read for that long. A value that
     * is not a finite number above zero fails startup where the node is built. See
     * `NetworkConfig.cohortQueryTimeoutMs` in `@serfab/cadre-core`.
     */
    cohortQueryTimeoutMs?: number;
    /**
     * The round trip this machine assumes between itself and another machine, in milliseconds.
     * Unset takes cadre's own 3500 ms, which covers the slowest link sereus supports: two
     * machines reaching each other through a relay at a 3-second round trip. It is not a timeout:
     * cadre's own dial and relay-reservation deadlines, and libp2p's dial and inbound-upgrade
     * limits, are derived from it, each by the number of exchanges that operation was measured to
     * cost, so a deployment on a slower link raises this one number instead of a list of
     * timeouts. Every machine of a party should declare the same value — this machine is the
     * listener for the others, and a faster declaration here cuts their connections off. A value
     * that is not a finite number above zero fails startup where the node is built. See
     * `NetworkConfig.linkRoundTripMs` in `@serfab/cadre-core`.
     */
    linkRoundTripMs?: number;
    /**
     * How many other machines this one stays connected to, and how fast inbound connections may
     * arrive, for this machine's control node and every strand node it runs. Each of the three
     * counts is independent and each is unset unless written; a count left out takes Optimystic's
     * own default, which for `maxConnections` is 16 — low enough that a deployment where machines
     * talk to more than sixteen others has to raise it. A value that is not a whole number above
     * zero fails startup naming the key. See `NetworkConfig.connectionCounts` in
     * `@serfab/cadre-core` for what each count bounds, what libp2p does once one is reached, and
     * why a node running the relay server holds at least as many connections as it grants
     * reservation slots.
     */
    connectionCounts?: ConnectionCounts;
  };

  /** Hibernation settings */
  hibernation?: {
    enabled: boolean;
    defaultLatencyHint?: LatencyHint;
  };

  /** Strand watcher backstop in ms (default 300000): the longest it goes without re-reading when no change is heard. */
  strandWatchInterval?: number;

  /** Node-local state directory (bootstrap-peer store, trusted-owner anchor). */
  nodeState?: {
    /**
     * Directory for this node's durable node-local stores. Defaults to the
     * directory containing the config file itself — every launcher already
     * writes a per-node config into that node's own working directory, so
     * that default is node-specific by construction.
     */
    dir?: string;
  };

  /**
   * Platform push-delivery credentials (FCM and/or APNs). Provisioned per node by
   * an orchestrator — `cadre-host` writes this block into `cadre.json`, and
   * `cadre-provider` injects it via the `CADRE_PUSH` env var (JSON). Absent ⇒ the
   * node constructs no push fan-out (control-network push-wake only). `privateKey`
   * fields are secrets and are never logged. See `@serfab/cadre-core`'s
   * `PushCredentials`.
   */
  push?: PushCredentials;

  /**
   * The owner key this server holds, when the user deliberately made it an owner
   * (`docs/cadre/owner-keys.md` → What an owner key is): `cadre start --owner` signs with it, and
   * the one-shot commands sign their owner writes with it. Never the node identity.
   */
  owner?: {
    /**
     * Path to the owner key file, in the identity file's format (a libp2p protobuf-encoded
     * Ed25519 private key). Defaults to `<nodeState.dir>/owner.key`; must not be
     * `identity.keyFile`. Relative paths resolve against the working directory, as
     * `identity.keyFile` does.
     */
    keyFile?: string;
  };

  /**
   * Waiting to be claimed, with the secret kept in a file rather than the environment — what
   * `cadre init` writes. `CADRE_CLAIM_SECRET` is the environment form; a start that sets both is
   * refused. Read by `cadre start` and `cadre code`; never passed to the node as written.
   */
  claim?: {
    /** File holding the base64url claim secret (32 random bytes). Relative paths resolve against the working directory, as `identity.keyFile` does. */
    secretFile?: string;
  };

  /**
   * Extension packages to load at start, in the order written (`extensions/load-extensions.ts`).
   * Each is imported before the node is built, and a package named here that cannot be loaded
   * fails the start rather than being reported and skipped.
   *
   * Absent or empty means no packages, which is every deployment that has not asked for one:
   * nothing is imported, the node builds no extension host, and `/status` reports an empty list.
   * Unlike `network.publicPorts`, where absent and empty say opposite things, absent and empty say
   * the same thing here — a list of packages has no "restrict to none" meaning to express — so no
   * cross-field rule covers the empty list.
   *
   * Configuration only, read fresh on every start as `roles` and `strandFilter` are: nothing is
   * persisted with the start. There is deliberately no `CADRE_*` variable for it; the cadre-cli
   * README's "Extension packages" says why.
   */
  extensions?: ExtensionConfig[];
}

/**
 * Every plain-object level made optional, recursively. Arrays are kept whole: a partial
 * list is still a list of complete entries.
 */
export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/**
 * What a config file may contain on its own, before environment overrides fill it in.
 * Required keys (`controlNetwork`, `nodeClass`, ...) are checked on the merged tree, not the
 * file, because real deployments supply them through `CADRE_*` variables — so a writer that
 * produces a partial file types its output against this.
 */
export type CliConfigFile = DeepPartial<CliConfig>;

/**
 * Resolved configuration after loading, applying environment overrides, validating, and
 * loading the identity key. The node-facing blocks (`controlNetwork`, `storage`, `network`,
 * `hibernation`, `push`, ...) are {@link CliConfig}'s own; only the keys that resolve into
 * something else are replaced.
 */
export interface ResolvedConfig extends Omit<CliConfig, 'identity' | 'nodeState' | 'strandFilter' | 'claim' | 'owner'> {
  privateKey?: PrivateKey;
  /**
   * The config file these values came from, as an absolute path. Carried because one setting
   * resolves a path of its own against the file's directory rather than against the working
   * directory: `extensions[].module` (`extensions/load-extensions.ts`). Not {@link nodeStateDir},
   * which is only the file's directory by DEFAULT and can be pointed anywhere.
   */
  configFile: string;
  /**
   * Directory for this node's durable node-local stores (the bootstrap-peer
   * store and the trusted-owner anchor). Always set — resolved from
   * `nodeState.dir` / `CADRE_NODE_STATE_DIR` when given, else defaults to the
   * directory containing the config file. Independent of the node's identity
   * key file (`identity.keyFile`), which may live anywhere.
   */
  nodeStateDir: string;
  strandFilter: StrandFilter;
  /** `claim.secretFile`, resolved to an absolute path. Kept apart from the node-facing keys: `CadreNodeConfig.claim` means something else. */
  claimSecretFile?: string;
  /**
   * `owner.keyFile`, resolved to an absolute path, else `<nodeStateDir>/owner.key`. Always set;
   * the file itself may not exist (this machine holds no owner key). Read only by the commands
   * that sign owner writes (`owner-key-file.ts`).
   */
  ownerKeyFile: string;
}
