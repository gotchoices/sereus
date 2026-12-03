import { describe, it, expect } from 'vitest';
import { NODE_ROLE_PRESETS, resolveHostUnclaimedStrands, resolveNodeRoles, type NodeRoles } from '../src/node-roles.js';
import type { NodeClass } from '../src/node-class.js';

/**
 * **What this protects: the one mapping from a node class to what the node does.**
 *
 * Every consumer — the FRET tier, Ring Zulu, the relay-server default, the published
 * `CadrePeer.Profile`, the storage-replica default and the cohort-topic host profile — reads the
 * resolved roles and nothing else, so this resolution is the only branching behind all of them.
 * Two properties have to hold: a role left unset takes its preset's value, and a role that is
 * misnamed or set outside its own set throws instead of resolving to the preset (a config typo
 * must not quietly leave a node doing the opposite of what was asked for).
 *
 * The wiring from here into each build site is pinned beside that site
 * (`cadre-node-control-node-options.spec.ts`, `strand-instance-manager-*.spec.ts`,
 * `relay-server.spec.ts`, `strand-reactivity.spec.ts`), not here.
 */
describe('resolveNodeRoles', () => {
  it.each<[NodeClass, NodeRoles]>([
    ['device', { alwaysOn: false, overlayTier: 'edge', reactivity: 'forwarder', strandCohortMember: true, blobHold: 'on-demand' }],
    ['server', { alwaysOn: true, overlayTier: 'core', reactivity: 'forwarder', strandCohortMember: true, blobHold: 'eager' }]
  ])('%s with no overrides is its preset', (nodeClass, expected) => {
    expect(resolveNodeRoles(nodeClass)).toEqual(expected);
    expect(resolveNodeRoles(nodeClass, {})).toEqual(expected);
  });

  it.each<[string, NodeClass, Partial<NodeRoles>, Partial<NodeRoles>]>([
    ['a device told it is always on', 'device', { alwaysOn: true }, { alwaysOn: true, overlayTier: 'edge' }],
    ['a server told it is not', 'server', { alwaysOn: false }, { alwaysOn: false, overlayTier: 'core' }],
    ['a server held at the edge tier', 'server', { overlayTier: 'edge' }, { overlayTier: 'edge', alwaysOn: true }],
    ['a device raised to the core tier', 'device', { overlayTier: 'core' }, { overlayTier: 'core', alwaysOn: false }],
    ['a phone that only receives notifications', 'device', { reactivity: 'subscriber' }, { reactivity: 'subscriber' }],
    ['strand cohort membership stated explicitly', 'device', { strandCohortMember: true }, { strandCohortMember: true }],
    ['a device told to hold blobs eagerly', 'device', { blobHold: 'eager' }, { blobHold: 'eager' }],
    ['a role present as undefined keeps the preset', 'server', { overlayTier: undefined }, { overlayTier: 'core' }]
  ])('%s', (_label, nodeClass, overrides, expected) => {
    expect(resolveNodeRoles(nodeClass, overrides)).toEqual({ ...NODE_ROLE_PRESETS[nodeClass], ...expected });
  });

  // Values a JavaScript embedder can hand in untyped, from a config file or an environment
  // variable; cast through `unknown` because TypeScript would refuse them at the call. One row
  // per REJECTION, not per role: every string role shares `checkedOneOf` and every boolean role
  // shares `checkedBoolean`, so a second role through the same checker proves nothing.
  it.each<[string, Partial<NodeRoles>]>([
    ['a string role outside its set', { overlayTier: 'fast' } as unknown as Partial<NodeRoles>],
    ['a string role that is not a string', { overlayTier: null } as unknown as Partial<NodeRoles>],
    ['a boolean role as the string \'true\'', { alwaysOn: 'true' } as unknown as Partial<NodeRoles>]
  ])('%s throws', (_label, overrides) => {
    expect(() => resolveNodeRoles('device', overrides)).toThrow(/^Invalid roles\./);
  });

  // A key typo is the likelier half of the same failure the rows above cover: TypeScript catches
  // it in an object literal, nothing catches it in a config file.
  it('a misnamed role throws rather than resolving to the preset', () => {
    expect(() => resolveNodeRoles('device', { alwaysON: true } as unknown as Partial<NodeRoles>))
      .toThrow(/^Unknown roles 'alwaysON'/);
  });

  it('an unknown node class throws rather than resolving to nothing', () => {
    expect(() => resolveNodeRoles('drone' as unknown as NodeClass)).toThrow(/Unknown nodeClass/);
  });
});

/**
 * The storage-replica default and its one refusal. A replica stores and serves a strand, so a
 * node that holds no strand blocks defaults to hosting none whatever `alwaysOn` says, and only an
 * EXPLICIT `true` beside that role is a contradiction worth throwing on.
 */
describe('resolveHostUnclaimedStrands', () => {
  it.each<[string, boolean | undefined, NodeClass, Partial<NodeRoles>, boolean]>([
    ['unset on a server', undefined, 'server', {}, true],
    ['unset on a device', undefined, 'device', {}, false],
    ['unset on a server that holds no strand blocks', undefined, 'server', { strandCohortMember: false }, false],
    ['explicit false on a server', false, 'server', {}, false],
    ['explicit true on a device', true, 'device', {}, true],
    ['explicit false on a node that holds no strand blocks', false, 'server', { strandCohortMember: false }, false]
  ])('%s', (_label, explicit, nodeClass, overrides, expected) => {
    expect(resolveHostUnclaimedStrands(explicit, resolveNodeRoles(nodeClass, overrides))).toBe(expected);
  });

  it('refuses an explicit true on a node that holds no strand blocks, naming both settings', () => {
    expect(() => resolveHostUnclaimedStrands(true, resolveNodeRoles('server', { strandCohortMember: false })))
      .toThrow(/hostUnclaimedStrands.*strandCohortMember/);
  });
});
