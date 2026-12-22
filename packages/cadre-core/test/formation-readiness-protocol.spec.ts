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
import type { FormationReadinessGap, FormationReadyResponse } from '../src/types.js';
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

/** The same strand, open: it issues no membership invitation, so nothing else is needed. */
const BOUND_OPEN_STRAND: ResolvedHostStrand = {
  kind: 'bound',
  strandId: 'strand-1',
  strandType: 'o',
  strandStampId: 'stamp-1',
  memberPrivateKey: null
};

/** A live, unmetered invitation bound to `strand-1`. */
function liveInvite(overrides: Partial<FormationInviteFacts> = {}): FormationInviteFacts {
  return { sAppId: 'app', expiresAtMs: null, totalUses: null, strandId: 'strand-1', validationUrl: null, ...overrides };
}

/** The same, demanding an outside approval: every redemption of it obtains one before issuing. */
function approvalInvite(overrides: Partial<FormationInviteFacts> = {}): FormationInviteFacts {
  return liveInvite({ validationUrl: 'https://approver.example/formation', ...overrides });
}

/**
 * Reads for one machine: whatever `invite` says (null for "no row here"), the host strand
 * `host` resolves to, and a closed strand's key and runtime.
 */
function reads(options: {
  invite: FormationInviteFacts | null;
  usesRecorded?: number | null;
  controlGenesis?: boolean;
  host?: ResolvedHostStrand;
  approvalKey?: boolean;
  membershipKey?: boolean;
  runtime?: HostStrandRuntimeKind;
}): FormationReadinessReads {
  return {
    readToken: async (token): Promise<FormationTokenRead> =>
      ({ token, invite: options.invite, usesRecorded: options.usesRecorded ?? null }),
    holdsControlGenesis: async () => options.controlGenesis ?? true,
    resolveStrand: async () => options.host ?? BOUND_CLOSED_STRAND,
    holdsApprovalKey: async () => options.approvalKey ?? true,
    holdsMembershipKey: async () => options.membershipKey ?? true,
    hostStrandRuntime: () => options.runtime ?? 'live'
  };
}

/**
 * A control node whose every `dialProtocol` lands on a {@link FormationReadinessService}
 * answering from `machineReads` over an in-memory stream pair, the way
 * `strand-addr-protocol.spec.ts` drives its exchange.
 */
function probeNode(
  selfId: string,
  machineReads: FormationReadinessReads,
  answer = (token: string): Promise<FormationReadyResponse> => decideFormationReadiness(machineReads, token, Date.now())
): Libp2p {
  return {
    peerId: { toString: () => selfId },
    dialProtocol: async () => {
      const service = new FormationReadinessService({ answer });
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

  it('reads a reply naming a gap it does not know as no answer, from a machine it did reach', async () => {
    const [self, machine] = await Promise.all([freshPeerId(), freshPeerId()]);
    const node = probeNode(self, reads({ invite: liveInvite() }), async () => ({ status: 'gaps', gaps: ['a-later-gap' as FormationReadinessGap] }));

    expect(await askFormationReadiness(node, { peerId: machine }, 'invite-x')).toEqual({ outcome: 'unavailable', gaps: [] });
  });
});

describe('decideFormationReadiness', () => {
  it('names the one step a redemption would fail on, in a redemption\'s order', async () => {
    // The gap table in docs/strands/formation.md → "Whether a named machine can answer yet".
    // Each row is a step the real pre-checks reach, and the walk stops at the first thing
    // missing, so a machine without the strand's row is never reported against its runtime.
    // The two gaps of a closed strand are the exception: a redemption meets both at once.
    //
    // The approval gap is asked of EVERY binding, the unbound row included: both write paths
    // obtain the approval before any issuance, and a machine with no enrolled key refuses
    // `approval-invalid`, which is FINAL — so a walk calling it answerable would let an inviting
    // app close and the guest then be turned away for good.
    const cases: Array<[string, Parameters<typeof reads>[0], FormationReadyResponse]> = [
      ['no invitation row here', { invite: null }, { status: 'gaps', gaps: ['invitation-record'] }],
      ['an unbound invitation', { invite: liveInvite({ strandId: null }), host: { kind: 'unbound' } },
        { status: 'answerable', gaps: [] }],
      ['a spent invitation, on a machine without the control database\'s starting blocks',
        { invite: liveInvite({ totalUses: 1 }), usesRecorded: 1, controlGenesis: false }, { status: 'spent', gaps: [] }],
      ['a machine without those blocks, nor the strand row', { invite: liveInvite(), controlGenesis: false, host: { kind: 'missing', strandId: 'strand-1' } },
        { status: 'gaps', gaps: ['control-database'] }],
      ['a bound invitation whose strand row is elsewhere', { invite: liveInvite(), host: { kind: 'missing', strandId: 'strand-1' } },
        { status: 'gaps', gaps: ['strand-record'] }],
      ['an invitation needing an approval with no key here', { invite: approvalInvite(), approvalKey: false, membershipKey: false, runtime: 'absent' },
        { status: 'gaps', gaps: ['approval-key'] }],
      ['an UNBOUND invitation needing an approval with no key here', { invite: approvalInvite({ strandId: null }), host: { kind: 'unbound' }, approvalKey: false },
        { status: 'gaps', gaps: ['approval-key'] }],
      ['an invitation needing an approval with a key here', { invite: approvalInvite() },
        { status: 'answerable', gaps: [] }],
      ['an open host strand', { invite: liveInvite(), host: BOUND_OPEN_STRAND },
        { status: 'answerable', gaps: [] }],
      ['a closed host strand with no membership key here', { invite: liveInvite(), membershipKey: false },
        { status: 'gaps', gaps: ['membership-key'] }],
      ['a closed host strand that is not running here', { invite: liveInvite(), runtime: 'absent' },
        { status: 'gaps', gaps: ['strand-runtime'] }],
      ['a closed host strand whose database is still building', { invite: liveInvite(), runtime: 'building' },
        { status: 'gaps', gaps: ['strand-database'] }],
      ['a hibernating closed host strand', { invite: liveInvite(), runtime: 'waking' },
        { status: 'answerable', gaps: [] }],
      ['a closed host strand missing both the key and the runtime', { invite: liveInvite(), membershipKey: false, runtime: 'absent' },
        { status: 'gaps', gaps: ['membership-key', 'strand-runtime'] }],
      ['a closed host strand with everything here', { invite: liveInvite() }, { status: 'answerable', gaps: [] }]
    ];

    for (const [what, options, expected] of cases) {
      expect(await decideFormationReadiness(reads(options), 'invite-x', Date.now()), what).toEqual(expected);
    }
  });
});
