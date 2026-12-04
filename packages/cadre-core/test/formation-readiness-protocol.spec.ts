import { describe, it, expect } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { UnsupportedProtocolError, type Libp2p } from '@libp2p/interface';
import {
  FormationReadinessService,
  askFormationReadiness,
  decideFormationReadiness,
  formationReadinessReport,
  type FormationReadinessReads,
  type HostStrandRuntimeKind
} from '../src/formation-readiness-protocol.js';
import type { FormationInviteFacts, FormationTokenRead } from '../src/formation-token.js';
import type { ResolvedHostStrand } from '../src/strand-solicitation.js';
import { duplexPair } from './wake-stream-helpers.js';

/** A valid Ed25519 libp2p peer id string (so `peerIdFromString` round-trips). */
async function freshPeerId(): Promise<string> {
  return peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString();
}

const BOUND_CLOSED_STRAND: ResolvedHostStrand = {
  kind: 'bound',
  strandId: 'strand-1',
  strandType: 'c',
  strandStampId: 'stamp-1',
  memberPrivateKey: 'key'
};

/** A live, unmetered invitation bound to `strand-1`. */
function liveInvite(overrides: Partial<FormationInviteFacts> = {}): FormationInviteFacts {
  return { sAppId: 'app', expiresAtMs: null, totalUses: null, strandId: 'strand-1', validationUrl: null, ...overrides };
}

/**
 * Reads for one machine: whatever `invite` says (null for "no row here"), the host strand
 * `host` resolves to, and a closed strand's key and runtime.
 */
function reads(options: {
  invite: FormationInviteFacts | null;
  usesRecorded?: number | null;
  host?: ResolvedHostStrand;
  membershipKey?: boolean;
  runtime?: HostStrandRuntimeKind;
}): FormationReadinessReads {
  return {
    readToken: async (token): Promise<FormationTokenRead> =>
      ({ token, invite: options.invite, usesRecorded: options.usesRecorded ?? null }),
    resolveStrand: async () => options.host ?? BOUND_CLOSED_STRAND,
    holdsMembershipKey: async () => options.membershipKey ?? true,
    hostStrandRuntime: () => options.runtime ?? 'live'
  };
}

/**
 * A control node whose every `dialProtocol` lands on a {@link FormationReadinessService}
 * answering from `machineReads` over an in-memory stream pair, the way
 * `strand-addr-protocol.spec.ts` drives its exchange.
 */
function probeNode(selfId: string, machineReads: FormationReadinessReads): Libp2p {
  return {
    peerId: { toString: () => selfId },
    dialProtocol: async () => {
      const service = new FormationReadinessService({
        answer: (token) => decideFormationReadiness(machineReads, token, Date.now())
      });
      const { clientStream, serverStream } = duplexPair();
      void (service as unknown as { handleStream(s: unknown, p: string): Promise<void> })
        .handleStream(serverStream, selfId);
      return clientStream;
    }
  } as unknown as Libp2p;
}

describe('formationReadinessReport', () => {
  it('reports not answerable for a party whose invitation names no other machine', () => {
    // A party of one: the honest answer is "none", not "ready". The app's remedy is to stay
    // online, so reporting this machine's own readiness as the party's would be the one lie
    // that matters here.
    expect(formationReadinessReport([])).toEqual({ answerable: false, machines: [] });

    const self = { peerId: 'me', self: true, outcome: 'answerable' as const, gaps: [] };
    expect(formationReadinessReport([self]).answerable).toBe(false);
  });
});

describe('askFormationReadiness', () => {
  it('reports an unreachable machine as unreachable with no gaps, and never throws', async () => {
    // Distinct from reachable-but-not-answerable: the two mean different things to a person
    // deciding whether to close the app. Both ways there is no usable reply land here — a dial
    // that fails, and a machine that serves no handler for the protocol (an older build, a
    // dedicated relay), whose refused negotiation must read as unreachable rather than throw.
    const [self, machine] = await Promise.all([freshPeerId(), freshPeerId()]);
    const failures = [new Error('dial failed'), new UnsupportedProtocolError('Protocol selection failed')];

    for (const failure of failures) {
      const node = {
        peerId: { toString: () => self },
        dialProtocol: async () => { throw failure; }
      } as unknown as Libp2p;

      expect(await askFormationReadiness(node, { peerId: machine }, 'invite-x'))
        .toEqual({ outcome: 'unreachable', gaps: [] });
    }
  });

  it('reports the invitation-record gap for a token with no row on the machine asked', async () => {
    // An invitation whose row has not replicated to that machine (or was never published):
    // the machine is reachable and says exactly which step it is on.
    const [self, machine] = await Promise.all([freshPeerId(), freshPeerId()]);
    const node = probeNode(self, reads({ invite: null }));

    expect(await askFormationReadiness(node, { peerId: machine }, 'invite-x'))
      .toEqual({ outcome: 'gaps', gaps: ['invitation-record'] });
  });

  it('reports a spent invitation as its own answer, not as a readiness gap', async () => {
    // The record is here and the invitation has no uses left. Folding that into the record gap
    // would leave an app showing "waiting for replication" for an invitation that will never
    // be redeemable again.
    const [self, machine] = await Promise.all([freshPeerId(), freshPeerId()]);
    const node = probeNode(self, reads({ invite: liveInvite({ totalUses: 1 }), usesRecorded: 1 }));

    expect(await askFormationReadiness(node, { peerId: machine }, 'invite-x'))
      .toEqual({ outcome: 'spent', gaps: [] });
  });
});
