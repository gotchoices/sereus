import debug from 'debug';
import { fromString as uint8ArrayFromString } from 'uint8arrays';
import type { Libp2p } from '@libp2p/interface';
import type {
  OpenInvitation,
  FormStrandResult,
  StrandFormationDisclosure,
  StrandMembershipInvite
} from './types.js';
import {
  FormationApprovalError,
  type FormationApprovalFailure
} from './formation-approval.js';
// control-database does not import this manager, so this import introduces no cycle.
import {
  ControlDatabaseNotInitializedError,
  FormationAbortedError,
  InvitationExhaustedError,
  MissingHostStrandError
} from './control-database.js';
import { describeThrown } from './describe-thrown.js';
// The two table-driven write-failure classifiers the member-dialed redemption protocols use;
// generic over the code type, so formation is their third user rather than a third copy.
import {
  constraintRefusal,
  writeFailureRefusal,
  type ConstraintRefusalRow,
  type RefusalCause
} from './member-redemption.js';
import { secretTag } from './secret-tag.js';
import { PreSplitStrandIdentityError } from './strand-membership-writer.js';
import { mintPlaceholderStrandId } from './strand-id.js';
import { canonicalJson } from './canonical-json.js';
import type {
  AuthorizedFormationUsage,
  BoundHostStrand,
  DisclosureValidator,
  FormationUsageParams,
  FormationUsageRecorder,
  ResolvedHostStrand,
  StrandProvisioner,
  FormationResponseValidator
} from './strand-solicitation.js';
import { classifyTokenRead, type FormationTokenCheck, type FormationTokenRead } from './formation-token.js';
import { FORMATION_REJECTION_RETRYABLE, type FormationRejectionCode } from './strand-formation-rejection.js';
import type { StrandAddrAudience } from './strand-addr-audience.js';
import type { FormationHoldRequest } from './formation-hold.js';
import {
  FormationListener,
  INVALID_CONSENT_REASON,
  INVALID_TOKEN_REASON,
  dialFormationByMachine,
  isValidResponderCreatesResult,
  isWellFormedMembershipInvite,
  type FormationContactMessage,
  type FormationProvisionResult,
  type FormationRejection,
  type FormationResultMessage,
  type ResponderProvisionOutcome
} from './strand-formation-protocol.js';
import { formationDeadlines } from './strand-formation-deadlines.js';

const log = debug('sereus:cadre:formation-manager');

/**
 * Largest serialized disclosure a responder will accept (8 KiB). The disclosure is
 * attacker-influenced text destined for a replicated table (`FormationUsage.Disclosure`)
 * and for the approval hook's signed digest — the cap bounds both, and is enforced BEFORE
 * any database read or hook contact so an oversized blob costs nothing downstream.
 */
const MAX_DISCLOSURE_BYTES = 8 * 1024;

/**
 * How long a formation-issued strand membership invitation stays redeemable (7 days).
 * The responder's {@link StrandFormationManagerOptions.issueMembershipInvite} hook stamps
 * `now + this` as the `Strand.Invite.Expiration`. Long enough for a slow joiner to bring
 * its strand node up and redeem; short enough that a lost formation result does not leave
 * a live bearer credential in the strand forever. An expired invitation rolls the
 * redemption back cleanly (the schema's `NotExpired` gate) — the joiner's recovery is a
 * fresh formation, which issues a fresh invitation.
 */
export const MEMBERSHIP_INVITE_TTL_MS = 7 * 24 * 3600_000;

/**
 * Rejection reason for a bound CLOSED-strand redemption whose responder could not issue the
 * joiner's membership invitation AND did not say which step stopped it: an issuer that threw
 * something other than {@link MembershipInviteUnavailableError}, which is any embedder's own
 * hook plus any fault `CadreNode`'s issuer does not classify. An issuer that does name the
 * step is answered with that step's own code and reason
 * ({@link MEMBERSHIP_INVITE_FAILURE_REASONS}) instead.
 *
 * Retryable on purpose, and rejected BEFORE the consent row is recorded, so the formation
 * token stays unspent: approving without an invitation would admit a joiner that looks joined
 * but can never become a member, and a responder not running the strand cannot serve the
 * joiner's sync anyway. The one permanent failure, a pre-split host strand, gets
 * {@link HOST_STRAND_MUST_BE_RECREATED_REASON} instead.
 */
export const MEMBERSHIP_INVITE_UNAVAILABLE_REASON = 'Strand membership invitation unavailable, retry';

/**
 * Rejection reason for a bound CLOSED-strand redemption whose host strand was founded
 * before the per-party identity split: the responder's founder launch refused it
 * (`PreSplitStrandIdentityError`), so no invitation can ever be issued into it. Not
 * retryable — the host must recreate the strand and issue a fresh invitation. Like
 * {@link MEMBERSHIP_INVITE_UNAVAILABLE_REASON}, rejected before consent is recorded, so
 * the formation token stays unspent.
 */
export const HOST_STRAND_MUST_BE_RECREATED_REASON = 'Host strand must be recreated';

/**
 * Which step of the inviting party's own readiness chain — claimed, party key replicated,
 * `Strand` row replicated, launched, invitation issued — stopped a bound CLOSED-strand
 * redemption from getting its membership invitation. Each value IS the
 * `FormationRejectionCode` the joiner is told, so an issuer's throw site and the code an app
 * branches on are one greppable string.
 */
export type MembershipInviteFailure = Extract<
  FormationRejectionCode,
  'host-strand-not-running' | 'host-party-key-missing' | 'host-strand-invite-refused'
>;

/**
 * The reason a joiner is told for each {@link MembershipInviteFailure}: the step that is
 * incomplete and what resolves it. All three are retryable
 * (`FORMATION_REJECTION_RETRYABLE`) and deliberately so — each resolves without the joiner
 * doing anything differently, two of them by the inviter's own control replication reaching
 * the answering machine and one by the host strand's cohort settling — so what these codes
 * add over the single {@link MEMBERSHIP_INVITE_UNAVAILABLE_REASON} is the name of the step,
 * not a shorter retry.
 */
const MEMBERSHIP_INVITE_FAILURE_REASONS: Readonly<Record<MembershipInviteFailure, string>> = {
  'host-strand-not-running': 'Host strand is not running on this machine of the inviting party, retry',
  'host-party-key-missing': 'Host strand membership key has not reached this machine of the inviting party, retry',
  'host-strand-invite-refused': 'Host strand refused the membership invitation write, retry'
};

/**
 * The membership-invite issuer could not issue, and names which step of its own party's
 * readiness chain is incomplete ({@link MembershipInviteFailure}). Declared here, beside the
 * seam's contract, so the manager and every issuer share one definition instead of the
 * manager matching on an issuer's message text.
 *
 * `CadreNode`'s issuer throws this; an embedder's own
 * {@link StrandFormationManagerOptions.issueMembershipInvite} need not, and whatever it
 * throws still gets the clean retryable {@link MEMBERSHIP_INVITE_UNAVAILABLE_REASON}.
 */
export class MembershipInviteUnavailableError extends Error {
  constructor(readonly failure: MembershipInviteFailure, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MembershipInviteUnavailableError';
  }
}

/**
 * The rejection a would-be joiner is told for each approval-failure category
 * (see {@link FormationApprovalFailure}). Distinct per category on purpose: mapping any
 * of these onto the generic `'conflict'` would tell a joiner to retry what retrying can
 * never fix (e.g. a non-enrolled validation key). The three inviter-setup faults share
 * one code; the reason text still names which one for the operator.
 */
const APPROVAL_REJECTIONS: Record<FormationApprovalFailure, FormationRejection> = {
  refused: { approved: false, code: 'approval-refused', reason: 'Formation approval refused' },
  unavailable: { approved: false, code: 'approval-unavailable', reason: 'Formation approval unavailable, retry' },
  malformed: { approved: false, code: 'approval-invalid', reason: 'Formation approval invalid' },
  unenrolled: { approved: false, code: 'approval-invalid', reason: 'Formation approval key is not enrolled' },
  misconfigured: { approved: false, code: 'approval-invalid', reason: 'Formation approval misconfigured' }
};

/**
 * The reason a joiner is told for `'host-strand-unknown'`, shared by every state that produces
 * it: the host strand's row absent when the session resolved it (`ResolvedHostStrand` `missing`),
 * the row or its stamp gone by the time consent is written (the schema's `StrandExists` CHECK),
 * and a recorder that read the stamp itself and found none ({@link MissingHostStrandError}).
 * One wording because a joiner cannot act on the difference — all three resolve by the row
 * reaching this machine, which is why the code is held and retried.
 */
const HOST_STRAND_UNKNOWN_REASON = 'Host strand not yet available on this responder';

/**
 * The reason a joiner is told for `'consent-already-recorded'`. It names the recovery, because
 * this is the one refusal in the write-failure set that no machine of the inviting party can
 * accept with the same contact: the recorded nonce converges to all of them.
 */
const CONSENT_ALREADY_RECORDED_REASON = 'This consent is already recorded; redeem the invitation again to mint a fresh one';

/**
 * The reason a joiner is told when the control database on this machine is closed or was never
 * initialized. `'internal'` is retryable, which is right: another machine of the party, or this
 * one after a restart, can answer.
 */
const CONTROL_DATABASE_UNAVAILABLE_REASON = 'This machine cannot record consent right now, retry';

/**
 * How the control schema's refusals of a formation write map onto rejection codes, read off the
 * failure's cause chain by `constraintRefusal`. Covers both writes: the bound path's single
 * `FormationUsage` insert (`ControlDatabase.recordFormationUsage`) and the unbound path's
 * `Strand` + `FormationUsage` pair (`redeemInvitation`).
 *
 * `Authorized` is answered `'token-unknown'` because the CHECK cannot tell an expired
 * invitation from a removed one, and both mean "stop asking THIS machine": the code is
 * retryable, so the joiner moves on, and a machine that still holds an expired row answers
 * `'token-spent'`. This session's own `readToken` already found the row valid, so reaching the
 * CHECK means it changed underneath.
 *
 * Deliberately not named, and left to `writeFailureRefusal`'s `'internal'`: the unbound path's
 * `Strand.AuthorizedInsert` refusal and a `Strand` id or stamp collision. Neither names a state
 * a joiner could act on differently, and production publishes no unbound invitations at all
 * (the accepted-tradeoff note on {@link StrandFormationManager.provisionUnbound}).
 */
const FORMATION_CONSTRAINT_CODES: ReadonlyArray<ConstraintRefusalRow<FormationRejectionCode>> = [
  [/UNIQUE constraint failed: FormationUsage\.UsageStampId\b/, 'consent-already-recorded', CONSENT_ALREADY_RECORDED_REASON],
  [/CHECK constraint failed: StrandExists\b/, 'host-strand-unknown', HOST_STRAND_UNKNOWN_REASON],
  [/CHECK constraint failed: Authorized\b/, 'token-unknown', 'This invitation is no longer open on this machine'],
  [/CHECK constraint failed: PeerConsented\b/, 'consent-invalid', INVALID_CONSENT_REASON],
];

/**
 * Responder-side seam that issues a bound joiner's membership invitation — see
 * {@link StrandFormationManagerOptions.issueMembershipInvite} for the contract. `host` is the
 * host strand as the session resolved it, so the issuer reads no `Strand` row of its own.
 * `signal` is the responder's provisioning budget: the issuer stops waiting (and throws) once
 * it aborts.
 */
export type MembershipInviteIssuer = (host: BoundHostStrand, signal?: AbortSignal) => Promise<StrandMembershipInvite | null>;

/**
 * Configuration for StrandFormationManager
 */
export interface StrandFormationManagerConfig {
  /**
   * This machine's declared link round trip (`NetworkConfig.linkRoundTripMs`), from which
   * every formation deadline is derived (`formationDeadlines` in
   * `strand-formation-deadlines.ts`). `CadreNode` fills it from its network config; the
   * fields below override single rungs of that ladder.
   */
  linkRoundTripMs?: number;
  /** Whole-session budget, both roles, in milliseconds. */
  sessionTimeoutMs?: number;
  /** The responder's contact-frame read, in milliseconds. */
  stepTimeoutMs?: number;
  /** The initiator's dial-connect (open the connection, negotiate the protocol), in milliseconds. */
  dialTimeoutMs?: number;
  /**
   * Provisioning budget in milliseconds for the RESPONDER's `provisionStrand` hook call.
   * The initiator's `await-response` wait is derived automatically from this value plus the
   * travel margin of the derived ladder (`responseTravelMarginMs`) — never set directly — so
   * the ordering documented there (approval hook < responder provisioning < initiator
   * await-response < session) cannot collapse when this is configured.
   */
  provisionTimeoutMs?: number;
  /** Maximum concurrent sessions */
  maxConcurrentSessions?: number;
  /** Enable debug logging */
  enableDebugLogging?: boolean;
  /** Protocol ID override */
  protocolId?: string;
}

/**
 * A node's own cadre addresses, sent on every formation. A function is read at each
 * formation, for a node whose addresses change after the manager is built — a
 * `CadreNode` installs its responder before a relay reservation gives it any.
 */
export type CadrePeerAddrsSource = string[] | (() => string[]);

/**
 * Options for creating a StrandFormationManager
 */
export interface StrandFormationManagerOptions {
  /** Validates disclosures from initiators (responder side) */
  disclosureValidator?: DisclosureValidator;
  /** Records and validates token usage (responder side) */
  formationUsageRecorder?: FormationUsageRecorder;
  /** Provisions strands after validation (responder side) */
  strandProvisioner?: StrandProvisioner;
  /** Validates the responder's result (initiator side); defaults to a structural check */
  formationResponseValidator?: FormationResponseValidator;
  /** This party's ID for identification */
  partyId: string;
  /** This party's cadre peer addresses */
  cadrePeerAddrs?: CadrePeerAddrsSource;
  /**
   * This node's live STRAND-network multiaddrs for a strand it is running (responder
   * side), narrowed to what the asking `audience` may be told. Wired by `CadreNode` to its
   * own per-strand address lookup; the manager has no route to the strand runtime itself.
   *
   * A hook, not a `config` knob, so it sits with the other responder-side seams
   * (`strandProvisioner`, `formationUsageRecorder`) rather than among the timeouts. Left
   * unwired — every mock/transport test — the responder simply discloses no strand
   * addresses and cross-party joiners fall back to an empty seed.
   */
  resolveStrandAddrs?: (strandId: string, audience: StrandAddrAudience) => string[];
  /**
   * Hold a redemption whose records have not all replicated to this machine yet, instead of
   * letting it be refused as early (`formation-hold.ts`; the hook's contract is
   * `FormationListenerOptions.holdForRecordArrival`).
   *
   * A responder-side hook like {@link resolveStrandAddrs}, and forwarded only when wired: the
   * hold answers from the NODE's own control reads rather than from this manager's recorder, so
   * `CadreNode` supplies it and an embedder replacing the responder may simply omit it and get
   * today's immediate refusals.
   */
  holdForRecordArrival?: (request: FormationHoldRequest) => Promise<void>;
  /**
   * Issue a single-use `Strand.Invite` against the live host strand a BOUND redemption
   * resolved to (responder side) — the seam that gets the JOINER its own membership.
   * Like {@link resolveStrandAddrs}, the formation layer cannot reach the strand
   * runtime itself, so `CadreNode` wires this to its own running-instance +
   * `StrandPartyKey` lookup.
   *
   * Contract: return the issued invitation for a CLOSED host strand; return `null`
   * for an open one (no members, nothing to invite into), told apart by the resolved
   * host's `strandType`; THROW when a closed strand's invitation cannot be issued — the
   * manager then rejects the whole redemption BEFORE recording consent, so the formation
   * token stays unspent and the joiner can retry. Throw a
   * {@link MembershipInviteUnavailableError} to tell the joiner WHICH step is incomplete
   * (runtime not live, no party key, strand DB write rejected); anything else is answered
   * with the unnamed {@link MEMBERSHIP_INVITE_UNAVAILABLE_REASON}. Throw a
   * `PreSplitStrandIdentityError` for a host strand that can never issue one; that maps
   * to the non-retryable {@link HOST_STRAND_MUST_BE_RECREATED_REASON}.
   *
   * A hibernating host runtime is not a reason to throw: the issuer wakes it first,
   * bounded by `signal` (the responder's provisioning budget), and throws only when the
   * wake does not finish in time or fails.
   *
   * Left unwired — mock/transport tests — the bound path approves with no invitation,
   * mirroring the unwired {@link resolveStrandAddrs} posture. Production
   * (`CadreNode.initializeStrandSolicitation`) always wires it.
   */
  issueMembershipInvite?: MembershipInviteIssuer;
  /** Configuration options */
  config?: StrandFormationManagerConfig;
}

/**
 * StrandFormationManager drives the native cadre-core formation transport
 * (`strand-formation-protocol.ts`) from cadre-core's strand-solicitation interfaces.
 *
 * Responder side: a {@link FormationListener} wires the inbound protocol to
 * {@link FormationUsageRecorder} (token), {@link DisclosureValidator} (identity),
 * and {@link StrandProvisioner} (provisioning), disclosing this party's real
 * identity + cadre only after validation.
 *
 * Initiator side: {@link formStrand} dials the responder carrying the real
 * disclosure/token/cadre, then validates the responder's result via the
 * {@link FormationResponseValidator} (or a built-in structural check).
 */
export class StrandFormationManager {
  private readonly disclosureValidator?: DisclosureValidator;
  private readonly formationUsageRecorder?: FormationUsageRecorder;
  private readonly strandProvisioner?: StrandProvisioner;
  private readonly formationResponseValidator?: FormationResponseValidator;
  private readonly partyId: string;
  private readonly cadrePeerAddrs: CadrePeerAddrsSource;
  private readonly resolveStrandAddrs?: (strandId: string, audience: StrandAddrAudience) => string[];
  private readonly holdForRecordArrival?: (request: FormationHoldRequest) => Promise<void>;
  private readonly issueMembershipInvite?: MembershipInviteIssuer;
  private readonly config: StrandFormationManagerConfig;
  private readonly listener: FormationListener;
  private readonly registeredNodes = new Set<Libp2p>();
  private dialerSessions = 0;

  constructor(options: StrandFormationManagerOptions) {
    this.disclosureValidator = options.disclosureValidator;
    this.formationUsageRecorder = options.formationUsageRecorder;
    this.strandProvisioner = options.strandProvisioner;
    this.formationResponseValidator = options.formationResponseValidator;
    this.partyId = options.partyId;
    this.cadrePeerAddrs = options.cadrePeerAddrs ?? [];
    this.resolveStrandAddrs = options.resolveStrandAddrs;
    this.holdForRecordArrival = options.holdForRecordArrival;
    this.issueMembershipInvite = options.issueMembershipInvite;
    this.config = options.config ?? {};

    this.listener = new FormationListener({
      validateToken: (token) => this.validateToken(token),
      validateDisclosure: (token, disclosure) => this.validateDisclosure(token, disclosure),
      provisionStrand: (contact, signal, read) =>
        this.provisionAsResponder(contact, signal, read),
      getResponderIdentity: () => ({ partyId: this.partyId, cadrePeerAddrs: this.currentCadrePeerAddrs() }),
      // Forwarded only when wired, so `FormationListenerOptions.resolveStrandAddrs`
      // stays genuinely absent (and the listener short-circuits) for an unwired manager.
      ...(this.resolveStrandAddrs && { resolveStrandAddrs: this.resolveStrandAddrs }),
      // Same reason, so an unwired manager holds nothing rather than holding with no reads.
      ...(this.holdForRecordArrival && { holdForRecordArrival: this.holdForRecordArrival }),
      linkRoundTripMs: this.config.linkRoundTripMs,
      sessionTimeoutMs: this.config.sessionTimeoutMs,
      stepTimeoutMs: this.config.stepTimeoutMs,
      provisionTimeoutMs: this.config.provisionTimeoutMs,
      maxConcurrentSessions: this.config.maxConcurrentSessions
    });

    log('StrandFormationManager created for party: %s', this.partyId);
  }

  private currentCadrePeerAddrs(): string[] {
    return typeof this.cadrePeerAddrs === 'function' ? this.cadrePeerAddrs() : this.cadrePeerAddrs;
  }

  /**
   * Register this manager as a protocol handler on a libp2p node.
   * Call this on the control network node to handle incoming formation requests.
   */
  async registerResponder(node: Libp2p, protocolId?: string): Promise<void> {
    if (this.registeredNodes.has(node)) {
      log('Node already registered');
      return;
    }
    await this.listener.register(node, protocolId ?? this.config.protocolId);
    this.registeredNodes.add(node);
    log('Registered as responder on node');
  }

  /**
   * Unregister the protocol handler from a libp2p node.
   */
  async unregisterResponder(node: Libp2p, protocolId?: string): Promise<void> {
    if (!this.registeredNodes.has(node)) {
      return;
    }
    await this.listener.unregister(node, protocolId ?? this.config.protocolId);
    this.registeredNodes.delete(node);
    log('Unregistered from node');
  }

  /**
   * Form a strand with a responder via an open invitation (initiator side).
   *
   * Builds a contact message carrying the real token + disclosure + this party's
   * real cadre addresses + the joiner's consent (minted and signed by the
   * solicitation layer — this manager only places it on the contact), dials the
   * inviting party's machines the invitation names, one at a time, over the native
   * protocol ({@link dialFormationByMachine}), and validates the responder's result
   * before returning. Every machine gets the same contact, so at most one of them can
   * record this redemption.
   */
  async formStrand(
    invitation: OpenInvitation,
    disclosure: StrandFormationDisclosure,
    consent: { peerKey: string; usageStampId: string; peerSignature: string },
    node: Libp2p
  ): Promise<FormStrandResult> {
    log('Forming strand with invitation token tag=%s', secretTag(invitation.token));

    const contact: FormationContactMessage = {
      token: invitation.token,
      partyId: disclosure.partyId ?? this.partyId,
      peerKey: consent.peerKey,
      usageStampId: consent.usageStampId,
      peerSignature: consent.peerSignature,
      disclosure,
      cadrePeerAddrs: this.currentCadrePeerAddrs()
    };

    this.dialerSessions++;
    try {
      const dialed = await dialFormationByMachine(node, {
        contact,
        responderAddrs: invitation.bootstrap,
        validateResponse: (response) => this.validateResponse(invitation, disclosure, response),
        linkRoundTripMs: this.config.linkRoundTripMs,
        sessionTimeoutMs: this.config.sessionTimeoutMs,
        dialTimeoutMs: this.config.dialTimeoutMs,
        provisionTimeoutMs: this.initiatorProvisionTimeoutMs(),
        protocolId: this.config.protocolId
      });

      const provision = dialed.provision;
      log('Strand formed: %s (%d cross-party strand addr(s))', provision.strand.strandId, dialed.strandAddrs.length);

      return {
        memberKey: contact.partyId,
        invitePrivateKey: '',
        strandId: provision.strand.strandId,
        // The host strand's membership key, delivered through the protocol (provision-then-record).
        // Undefined for an open strand. Kept separate from invitePrivateKey (the initiator's
        // generated signing key), which is set by the StrandSolicitationService layer.
        memberPrivateKey: provision.memberPrivateKey,
        // Carried only when well-formed. The DEFAULT response validator already rejects
        // a malformed one; this re-check keeps a custom validator that skips the shape
        // check from feeding a hostile responder's object into the joiner's invite cache.
        membershipInvite: this.membershipInviteFrom(provision),
        // Possibly empty — the responder may hold no live strand node yet.
        strandAddrs: dialed.strandAddrs
      };
    } finally {
      this.dialerSessions--;
    }
  }

  /**
   * Get the number of active sessions
   */
  getActiveSessionCounts(): { listeners: number; dialers: number } {
    return { listeners: this.listener.activeCount, dialers: this.dialerSessions };
  }

  /**
   * The provision result's membership invitation, iff well-formed — a malformed one
   * (possible only past a custom {@link FormationResponseValidator} that skipped the
   * structural check) is dropped with a log rather than cached: it could never redeem
   * anyway, and carrying an unbounded hostile object outlives the session.
   */
  private membershipInviteFrom(provision: FormationProvisionResult): StrandMembershipInvite | undefined {
    if (provision.membershipInvite === undefined) {
      return undefined;
    }
    if (!isWellFormedMembershipInvite(provision.membershipInvite)) {
      log('formStrand: dropping malformed membershipInvite from responder for strand %s', provision.strand.strandId);
      return undefined;
    }
    return { inviteKey: provision.membershipInvite.inviteKey, invitePrivateKey: provision.membershipInvite.invitePrivateKey };
  }

  /**
   * Derive the initiator's await-response budget from the configured RESPONDER budget —
   * never the same number (see `StrandFormationManagerConfig.provisionTimeoutMs`): the
   * configured value plus the travel margin the ladder derives at this machine's link.
   * Mirrors `resolveProvisionTimeoutMs`'s own "`0`/negative means unset" rule so an unset
   * config still lets both sides fall back to their own derived defaults; must NOT
   * reproduce the derived default here, or the per-role clamping downstream is defeated.
   * A value too large for the session is clamped per role, and the responder's ceiling holds
   * the margin back, so the ordering survives there too.
   */
  private initiatorProvisionTimeoutMs(): number | undefined {
    const host = this.config.provisionTimeoutMs;
    return host && host > 0
      ? host + formationDeadlines(this.config.linkRoundTripMs).responseTravelMarginMs
      : undefined;
  }

  // ── Responder-side hooks ─────────────────────────────────────────────────────

  /**
   * The session's one read of its token ({@link FormationUsageRecorder.readToken}), classified
   * by {@link classifyTokenRead}: an expired or used-up invitation is `'token-spent'` (final);
   * one with no row here is `'token-unknown'` (retryable — the row may not have replicated to
   * this machine yet). A valid check carries the read on to {@link provisionAsResponder}.
   */
  private async validateToken(token: string): Promise<FormationTokenCheck> {
    if (!this.formationUsageRecorder) {
      // No recorder configured — accept all tokens.
      return { valid: true };
    }
    const check = classifyTokenRead(await this.formationUsageRecorder.readToken(token), Date.now());
    if (!check.valid) {
      log('Token refused (%s): tag=%s', check.code, secretTag(token));
    }
    return check;
  }

  private async validateDisclosure(token: string, disclosure: StrandFormationDisclosure): Promise<boolean> {
    if (!this.disclosureValidator) {
      // No validator configured — accept all disclosures.
      return true;
    }
    return this.disclosureValidator.validateDisclosure(token, disclosure);
  }

  /**
   * Responder-side provisioning. Routes on how the invite resolves
   * ({@link ResolvedHostStrand}), and can REJECT post-validation by returning a
   * {@link ResponderProvisionOutcome} with `approved: false` — `runSession` turns that
   * into a clean, non-disclosing reply instead of a dropped result frame.
   *
   * Every step acts on `read`, the token as {@link validateToken} read it for this session,
   * and on the host strand as resolved from it; none reads the invite or the `Strand` row again.
   *
   * - **bound** (host strand present): provision-then-record, in three steps —
   *   (1) authorize ({@link authorizeBoundUsage}: the outside approval when the invite
   *   demands one, and a seat re-check after it), so a refused join writes nothing into the host
   *   strand; (2) issue the joiner's single-use strand membership invitation via the wired
   *   `issueMembershipInvite` seam ({@link issueBoundMembershipInvite}; a closed strand whose
   *   invitation cannot be issued rejects retryably HERE, before any consent row spends the
   *   token); (3) write the single `FormationUsage` consent row against the pre-existing
   *   strand (record-only) and return it + its membership key + the invitation (all
   *   read-gating secrets disclosed only here, behind the token + disclosure validation
   *   `runSession` already enforced).
   * - **missing** (invite names a host strand absent on this responder, e.g. unconverged):
   *   reject cleanly + retryably with `'host-strand-unknown'`, writing NO usage row —
   *   recording usage here would fail the deferred `StrandExists` CHECK at commit and drop
   *   the frame.
   * - **unbound** (no binding): the responder-provisions fallback — see {@link provisionUnbound}.
   *
   * Defense-in-depth: known provisioning/redeem failures are caught and mapped to a logged
   * protocol rejection rather than a thrown insert + a silently-closed stream. The mapping is
   * per-failure, NOT blanket retry-suggesting: an exhausted invitation
   * ({@link InvitationExhaustedError}, raised by `ControlDatabase` when the count of recorded
   * uses has reached the invite's seat budget — which is how the loser of a same-node race
   * surfaces, the local write queue having serialized the two writes) is reported as
   * `'token-spent'`, because retrying it can never succeed. Two CONCURRENT redemptions never
   * contend for a shared row key — each writes under the nonce its own joiner minted — but the
   * SAME contact presented twice does collide on it, which `dialFormationByMachine` produces
   * whenever a machine records the row and then fails to deliver its reply; that is a named
   * code of its own ({@link FORMATION_CONSTRAINT_CODES}), not a conflict. Everything else is
   * enumerated at {@link refuseProvisioning}, which also writes the operator's record of the
   * refusal. The LOG-before-reject keeps this a deliberate
   * internal-error→protocol-rejection conversion (AGENTS.md: don't eat exceptions silently),
   * not control-flow-by-exception.
   */
  private async provisionAsResponder(
    contact: FormationContactMessage,
    signal: AbortSignal | undefined,
    read: FormationTokenRead | undefined
  ): Promise<ResponderProvisionOutcome> {
    const token = contact.token;
    // CANONICALLY serialized — both sides derive the identical string: this is the exact
    // text the joiner signed (consent), the approver signs (vouch), and the recorder writes
    // to `FormationUsage.Disclosure` — a re-serialization anywhere below would break the
    // signature-over-stored-bytes invariant.
    const disclosureText = canonicalJson(contact.disclosure);
    if (uint8ArrayFromString(disclosureText, 'utf8').byteLength > MAX_DISCLOSURE_BYTES) {
      log('Disclosure over %d bytes; rejecting token tag=%s', MAX_DISCLOSURE_BYTES, secretTag(token));
      return { approved: false, code: 'disclosure-too-large', reason: 'Disclosure too large' };
    }

    const recorder = this.formationUsageRecorder;
    const resolved: ResolvedHostStrand = recorder?.resolveStrand
      ? await recorder.resolveStrand(this.requireRead(token, read))
      : { kind: 'unbound' };

    try {
      switch (resolved.kind) {
        case 'bound': {
          // recorder and read are guaranteed here: only resolveStrand can yield 'bound', and it
          // ran with the read.
          const authorized = await this.authorizeBoundUsage(recorder!, {
            token,
            peerKey: contact.peerKey,
            peerSignature: contact.peerSignature,
            usageStampId: contact.usageStampId,
            strandId: resolved.strandId,
            disclosure: disclosureText,
            signal
          }, read!, resolved);
          // Issued only once authorized (a refused join writes nothing into the strand) and
          // BEFORE consent is recorded (an issue failure leaves the token unspent, retryable).
          // The remaining window — invite issued, then record() fails or aborts (a write that
          // exhausted its retries, an abort, the same-node seat race noted at
          // `ControlFormationUsageRecorder.assertSeatFree`, or the host strand's row removed
          // since `resolveStrand` read it, which the `StrandExists` CHECK refuses at commit) —
          // orphans a live `Strand.Invite` no joiner ever received; bounded deliberately by its
          // expiry ({@link MEMBERSHIP_INVITE_TTL_MS}) rather than compensated, since nothing
          // here can atomically un-issue a strand-DB row.
          const issued = await this.issueBoundMembershipInvite(token, resolved, signal);
          if (!issued.ok) {
            return issued.rejection;
          }
          await authorized.record();
          return this.approve({
            strand: { strandId: resolved.strandId, createdBy: 'responder' },
            memberPrivateKey: resolved.memberPrivateKey ?? undefined,
            // Omitted (not sent undefined-valued) so rejection-parity and open-strand
            // assertions stay plain `toBeUndefined()` on the parsed frame.
            ...(issued.invite ? { membershipInvite: issued.invite } : {}),
            dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
          });
        }
        case 'missing': {
          log('Host strand %s not yet available on this responder; rejecting token tag=%s', resolved.strandId, secretTag(token));
          return { approved: false, code: 'host-strand-unknown', reason: HOST_STRAND_UNKNOWN_REASON };
        }
        case 'unbound':
          return await this.provisionUnbound(contact, disclosureText, signal, read);
      }
    } catch (err) {
      if (err instanceof FormationAbortedError) {
        // The listener's timeout path owns the reply for an abandoned provisioning; classifying
        // it as a write failure below would answer a refusal the listener did not ask for.
        throw err;
      }
      if (err instanceof FormationApprovalError) {
        log('approval failed (%s) for token tag=%s: %o', err.failure, secretTag(token), err);
        return APPROVAL_REJECTIONS[err.failure];
      }
      if (err instanceof InvitationExhaustedError) {
        // Shares `INVALID_TOKEN_REASON` and `'token-spent'` with the up-front `validateToken`
        // rejection so the loser of the race that exposed the spent invite sees exactly what a
        // non-racing latecomer sees. How many uses were recorded against the total is for the
        // operator, in this log line, not for the joiner.
        log(
          'invitation exhausted for token tag=%s: %d of %d use(s) already recorded',
          secretTag(err.token),
          err.usesRecorded,
          err.totalUses
        );
        return { approved: false, code: 'token-spent', reason: INVALID_TOKEN_REASON };
      }
      return this.refuseProvisioning(token, resolved, err);
    }
  }

  /**
   * Name the cause of a provisioning failure none of the classes above claimed, and record it
   * where an operator can read it.
   *
   * What reaches here, enumerated rather than guessed — everything inside the `try`, since
   * `resolveStrand` and `requireRead` run above it and a throw there is `runSession`'s
   * `'internal'`:
   *
   * - the control database closed or never initialized
   *   ({@link ControlDatabaseNotInitializedError}) — reachable because `CadreNode.stop()`
   *   closes the database before it stops the control node, so this handler is still serving
   *   on a node whose database is gone. It throws BEFORE the write lock, so `lockedWithRetry`
   *   never sees it and the `control:write-abandoned` event never carries it either.
   * - {@link MissingHostStrandError}, from a recorder with no `authorizeUsage` (the bound path
   *   hands the stamp over, so this is the `recordUsage` fallback).
   * - one of the control schema's own named refusals ({@link FORMATION_CONSTRAINT_CODES}),
   *   including this redemption's nonce already being recorded here.
   * - a transient cluster failure whose retries ran out inside
   *   `ControlDatabase.lockedWithRetry` — `'conflict'`, the one state the old blanket
   *   `'conflict'` described correctly.
   * - an embedder's own usage recorder or disclosure validator throwing anything at all.
   *
   * `CadreNode.warnIfAnnounceAddrsDiscardRelay`'s note states the bar for writing to the
   * console from inside this library: the operator reading the log is who can fix the
   * condition, and the embedder's code could not act on an event instead. Both halves hold
   * here, and the second has no alternative at all: no event can carry this, because the
   * manager is a standalone library object with no event surface and an embedder may have
   * replaced the whole responder. Nothing else records that a join was turned away (`debug` needs a
   * `DEBUG=` a deployed node does not set), which is the defect gotchoices/sereus#75 reported.
   *
   * NOTE: one line per refused session, and a joiner holding a live multi-use invitation can
   * repeat one refusal at will — a replayed contact is `'consent-already-recorded'` every
   * time. Each repeat costs that joiner a whole session, the outside approval included, so the
   * rate is bounded by the approval hook rather than by anything here. If this line is ever
   * seen dominating a node's log, say it once per invitation tag instead of once per session.
   */
  private refuseProvisioning(token: string, resolved: ResolvedHostStrand, err: unknown): FormationRejection {
    const cause = this.provisioningRefusal(err);
    const strandId = resolved.kind === 'unbound' ? null : resolved.strandId;
    log('provisionAsResponder failed for token tag=%s: %o', secretTag(token), err);
    console.warn(
      `[sereus] refused a formation join on invitation tag=${secretTag(token)}`
      + `${strandId === null ? '' : ` for host strand ${strandId}`}`
      + ` with ${cause.code}: ${describeThrown(err)}. The joiner was told it `
      + `${FORMATION_REJECTION_RETRYABLE[cause.code] ? 'may retry' : 'cannot retry'}.`
    );
    return { approved: false, ...cause };
  }

  /** Which code and reason {@link refuseProvisioning}'s enumeration gives `err`. */
  private provisioningRefusal(err: unknown): RefusalCause<FormationRejectionCode> {
    if (err instanceof ControlDatabaseNotInitializedError) {
      return { code: 'internal', reason: CONTROL_DATABASE_UNAVAILABLE_REASON };
    }
    if (err instanceof MissingHostStrandError) {
      return { code: 'host-strand-unknown', reason: HOST_STRAND_UNKNOWN_REASON };
    }
    return constraintRefusal(err, FORMATION_CONSTRAINT_CODES) ?? writeFailureRefusal(err);
  }

  /**
   * The session's token read. {@link validateToken} takes one whenever a recorder is wired and
   * the listener hands it over, so a missing one is a wiring fault: refused rather than letting
   * the redemption fall through to a path that records no usage.
   */
  private requireRead(token: string, read: FormationTokenRead | undefined): FormationTokenRead {
    if (!read) {
      throw new Error(`Formation for token tag=${secretTag(token)} reached provisioning without the session's token read`);
    }
    return read;
  }

  /**
   * Authorize a BOUND redemption without writing it, through the recorder's optional
   * {@link FormationUsageRecorder.authorizeUsage}. A recorder without it has nothing to ask up
   * front, so its handle defers everything to `recordUsage`.
   */
  private async authorizeBoundUsage(
    recorder: FormationUsageRecorder,
    params: FormationUsageParams,
    read: FormationTokenRead,
    host: BoundHostStrand
  ): Promise<AuthorizedFormationUsage> {
    if (recorder.authorizeUsage) {
      return await recorder.authorizeUsage(params, read, host);
    }
    return { record: () => recorder.recordUsage(params) };
  }

  /**
   * Issue the joiner's membership invitation for a BOUND redemption via the wired
   * {@link StrandFormationManagerOptions.issueMembershipInvite} seam. Runs after the
   * redemption is authorized ({@link authorizeBoundUsage}) and before consent is recorded.
   *
   * - Hook unwired (mock/transport tests): approve with no invitation, the same posture
   *   as an unwired `resolveStrandAddrs`.
   * - Hook returns an invitation (closed host strand): carry it on the approval.
   * - Hook returns `null` (open host strand): approve with no invitation.
   * - Hook throws {@link MembershipInviteUnavailableError} (runtime not live — including a
   *   hibernating one whose wake outran `signal` — no party key, strand-DB write rejected):
   *   report `ok: false` with that step's own code and reason
   *   ({@link MEMBERSHIP_INVITE_FAILURE_REASONS}), so the joining app can say what the
   *   inviting side is still waiting on. The caller rejects BEFORE any consent row is
   *   written, so the formation token stays unspent.
   * - Hook throws anything else (an embedder's own issuer): same, with the unnamed
   *   {@link MEMBERSHIP_INVITE_UNAVAILABLE_REASON}.
   * - Hook throws `PreSplitStrandIdentityError` (the host strand was founded before the
   *   per-party identity split and can never issue one): same, but with the
   *   non-retryable {@link HOST_STRAND_MUST_BE_RECREATED_REASON}.
   *
   * The LOG-before-reject keeps both a deliberate internal-error→protocol-rejection
   * conversion, same as the catch-all in {@link provisionAsResponder}.
   */
  private async issueBoundMembershipInvite(
    token: string,
    host: BoundHostStrand,
    signal?: AbortSignal
  ): Promise<{ ok: true; invite?: StrandMembershipInvite } | { ok: false; rejection: FormationRejection }> {
    if (!this.issueMembershipInvite) {
      return { ok: true };
    }
    const strandId = host.strandId;
    try {
      const invite = await this.issueMembershipInvite(host, signal);
      return { ok: true, invite: invite ?? undefined };
    } catch (err) {
      if (err instanceof PreSplitStrandIdentityError) {
        log('host strand %s is pre-split (token tag=%s); rejecting — it must be recreated: %o', strandId, secretTag(token), err);
        return {
          ok: false,
          rejection: { approved: false, code: 'host-strand-must-be-recreated', reason: HOST_STRAND_MUST_BE_RECREATED_REASON }
        };
      }
      if (err instanceof MembershipInviteUnavailableError) {
        log('membership-invite issue for strand %s failed (%s, token tag=%s); rejecting retryably: %o',
          strandId, err.failure, secretTag(token), err);
        return {
          ok: false,
          rejection: { approved: false, code: err.failure, reason: MEMBERSHIP_INVITE_FAILURE_REASONS[err.failure] }
        };
      }
      // An issuer that named no step — an embedder's own hook, or a fault `CadreNode`'s issuer
      // does not classify. Answered retryably all the same, so naming the step stays optional.
      log('membership-invite issue for strand %s failed, step unnamed (token tag=%s); rejecting retryably: %o',
        strandId, secretTag(token), err);
      return {
        ok: false,
        rejection: { approved: false, code: 'host-strand-unavailable', reason: MEMBERSHIP_INVITE_UNAVAILABLE_REASON }
      };
    }
  }

  /**
   * Responder-provisions fallback (invite binds no host strand). Precedence:
   *
   * 1. `recorder.provisionAndRecord` present (a real DB recorder) → atomic create-strand +
   *    record-consent, so the unbound redemption is single-use just like the bound path.
   *    Returns the new strand (+ key, null for an open responder-provisioned strand).
   * 2. else `strandProvisioner` present → the mock/transport-test contract: provision a bare
   *    strand, NO inline usage write (those callers record usage explicitly via
   *    `recordFormationComplete`, or assert transport invariants only). Threads the invite's
   *    REAL `sAppId` from the session's read (empty when there is none).
   * 3. else → a structural placeholder (no recorder + no provisioner ⇒ no single-use semantics
   *    exist to enforce).
   *
   * NOTE: accepted tradeoff — the plan chose (a) "record usage on the fallback" over (b)
   * "remove the fallback", so arm 2 (`strandProvisioner`, no recorder) is kept. (a) closes the
   * single-use hole with a targeted atomic create+record and leaves the `StrandProvisioner`
   * mock-transport tests untouched; (b) would delete the provisioner surface and churn ~6 unit
   * + ~6 integration sites for ZERO production benefit (production — `cadre-web.ts` /
   * `cadre-phone.ts` — always publishes strand-BOUND invites and treats the
   * responder-provisions placeholder as failure). Revisit if production starts publishing
   * unbound invites, or the mock-transport tests go away.
   */
  private async provisionUnbound(
    contact: FormationContactMessage,
    disclosureText: string,
    signal: AbortSignal | undefined,
    read: FormationTokenRead | undefined
  ): Promise<ResponderProvisionOutcome> {
    const token = contact.token;
    const recorder = this.formationUsageRecorder;
    const sAppId = read?.invite?.sAppId ?? '';
    if (recorder?.provisionAndRecord) {
      const provisioned = await recorder.provisionAndRecord({
        token,
        peerKey: contact.peerKey,
        peerSignature: contact.peerSignature,
        usageStampId: contact.usageStampId,
        sAppId,
        disclosure: disclosureText,
        signal
      }, this.requireRead(token, read));
      return this.approve({
        strand: { strandId: provisioned.strandId, createdBy: 'responder' },
        memberPrivateKey: provisioned.memberPrivateKey ?? undefined,
        dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
      });
    }

    if (this.strandProvisioner) {
      const result = await this.strandProvisioner.provisionStrand(sAppId, contact.partyId, this.partyId);
      return this.approve({
        strand: { strandId: result.strandId, createdBy: 'responder' },
        dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
      });
    }

    // No recorder + no provisioner — a structural placeholder the initiator can still validate.
    const strandId = mintPlaceholderStrandId();
    return this.approve({
      strand: { strandId, createdBy: 'responder' },
      dbConnectionInfo: { endpoint: 'local', credentialsRef: '' }
    });
  }

  /** Wrap a provision result as an approving {@link ResponderProvisionOutcome}. */
  private approve(result: FormationProvisionResult): ResponderProvisionOutcome {
    return { approved: true, result };
  }

  // ── Initiator-side result validation ─────────────────────────────────────────

  private async validateResponse(
    invitation: OpenInvitation,
    disclosure: StrandFormationDisclosure,
    response: FormationResultMessage
  ): Promise<boolean> {
    if (this.formationResponseValidator) {
      return this.formationResponseValidator.validateResponse({ invitation, disclosure, response });
    }
    return isValidResponderCreatesResult(response);
  }
}

/**
 * Create a StrandFormationManager with the given options
 */
export function createStrandFormationManager(
  options: StrandFormationManagerOptions
): StrandFormationManager {
  return new StrandFormationManager(options);
}
