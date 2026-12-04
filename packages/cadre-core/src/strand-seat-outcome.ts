/**
 * A party's seat in one closed strand, as the membership reconciliation loop decides it: the two
 * outcomes, the reasons a seat cannot be obtained, and the error a writable wait rejects with.
 *
 * Its own module so the three users share one definition — `strand-membership-reconciler.ts`
 * decides, `strand-instance-manager.ts` records the decision on the instance and answers its
 * writable waiters from it, and `cadre-node.ts` turns it into an event — without either of the
 * two large files growing (`debt-cadre-node-single-file-size`, which carries both by name). It
 * imports nothing, so `types.ts` can name {@link StrandSeat} on `StrandInstance` without a cycle.
 *
 * Why an unobtainable seat is reported rather than waited out: the loop reaches these states
 * when the party is a member under its current key or it is not, and no further pass of that
 * loop changes the answer (see "Redeeming under the pending key" and "Stops, and re-arming" in
 * `strand-membership-reconciler.ts`). So the strand's database is handed to the app — reads
 * work — and the app is told the writes will be refused, instead of being told the join
 * succeeded and finding out at its first write
 * (docs/strands/first-sync.md → "What the app sees").
 */

/**
 * Whether this party holds a `Strand.Member` row in the strand, as the membership loop last
 * decided: `'seated'` when one under the party's current or pending key is visible locally,
 * `'unobtainable'` when no pass of that loop can seat one without somebody else acting.
 */
export type StrandSeatOutcome = 'seated' | 'unobtainable';

/**
 * Why no pass of the membership loop can seat this party — one value per dead end the loop
 * reaches, because each has a different remedy ({@link seatUnobtainableRemedy}). The loop goes
 * on running for the ones somebody else can clear (`'not-admitted'`, `'needs-another-party'`,
 * `'party-key-unreadable'`), so the seat can still turn `'seated'` on a later pass.
 */
export type StrandSeatUnobtainableReason =
  /** No member row under the party's key and nothing staged to redeem — nobody has admitted it. */
  | 'not-admitted'
  /** The staged invitation was expired, cancelled, or consumed by somebody else. */
  | 'invitation-dead'
  /** The redemption was reported half-committed: the invitation is spent and the seat did not land. */
  | 'invitation-half-committed'
  /** The strand is sealed and refuses every further admission. */
  | 'strand-sealed'
  /** A key replacement is pending, neither key is seated, and nothing is staged to redeem. */
  | 'needs-another-party'
  /** A key replacement is pending whose new key this machine cannot read, so it can sign nothing for it. */
  | 'party-key-unreadable'
  /** This party's stored membership key for the strand does not decode. A local fault. */
  | 'party-key-undecodable'
  /** This machine is in the strand's deny set and the loop stopped rather than fight it. */
  | 'party-removed'
  /** The loop stopped for a reason none of the above names; its log says which. */
  | 'loop-stopped';

/**
 * The party's seat in one strand. A union rather than a pair of fields so that a seated strand
 * cannot carry a reason and an unobtainable one cannot lack it; `reason?: undefined` on the
 * seated arm is what lets a reader compare `seat.reason` without narrowing first.
 */
export type StrandSeat =
  | { readonly outcome: 'seated'; readonly reason?: undefined }
  | { readonly outcome: 'unobtainable'; readonly reason: StrandSeatUnobtainableReason };

/** What somebody has to do for this party to gain a seat — the sentence the error carries. */
export function seatUnobtainableRemedy(reason: StrandSeatUnobtainableReason): string {
  switch (reason) {
    case 'not-admitted':
      return 'nobody has admitted this party to the strand and this machine holds no invitation to redeem, '
        + 'so ask a member of the strand for one';
    case 'invitation-dead':
      return 'the invitation this machine held was expired, cancelled, or already spent by somebody else, '
        + 'so ask the inviter for a fresh one';
    case 'invitation-half-committed':
      return 'the redemption was only partly saved, which spends the invitation without seating this party, '
        + 'so ask the inviter for a fresh one';
    case 'strand-sealed':
      return 'the strand is sealed and refuses every further admission, so nobody can be admitted and '
        + 'there is nothing to retry';
    case 'needs-another-party':
      return 'this party is moving to a new membership key in the strand and neither key is seated, '
        + 'so the strand\'s host has to invite this party again';
    case 'party-key-unreadable':
      return 'this party is moving to a new membership key that this machine cannot read, '
        + 'so another machine of this party has to finish the move';
    case 'party-key-undecodable':
      return 'this party\'s stored membership key for the strand does not decode, so nothing can be '
        + 'signed here and the key store needs attention';
    case 'party-removed':
      return 'this party was removed from the strand and its machines are refused, so a remaining '
        + 'manager has to admit this party\'s membership key directly (addMemberByManager)';
    case 'loop-stopped':
      return 'the membership loop stopped for a reason it cannot name here, and its log says which';
  }
}

/**
 * Thrown by `CadreNode.addStrand` / `whenStrandWritable` when the membership loop has decided
 * this party has no seat in a closed strand: the strand stays launched and READABLE, and every
 * write to it is refused by the remaining members, because this machine holds no
 * `Strand.Member` row for its party.
 *
 * NOT retryable by repeating the call, which is where it differs from the
 * `StrandAwaitingFirstSyncError` the same two calls can also throw: that one means the wait
 * budget ran out while progress was still being made, and calling again continues it. This one
 * means the loop has run out of things it can do by itself, so calling again returns the same
 * answer until somebody acts on {@link seatUnobtainableRemedy}. For the reasons the loop keeps
 * running (see {@link StrandSeatUnobtainableReason}) that remedy landing makes the strand
 * writable and fires `strand:writable`, so an app waits on the event rather than polling.
 */
export class StrandSeatUnobtainableError extends Error {
  readonly strandId: string;
  readonly reason: StrandSeatUnobtainableReason;

  constructor(strandId: string, reason: StrandSeatUnobtainableReason) {
    super(
      `Strand ${strandId}: this party has no seat in it (${reason}) — ${seatUnobtainableRemedy(reason)}. `
      + 'The strand stays launched and readable, but every write to it is refused until this party is '
      + 'seated. Calling again changes nothing; listen for the \'strand:writable\' event, which fires '
      + 'if the seat is obtained.'
    );
    this.name = 'StrandSeatUnobtainableError';
    this.strandId = strandId;
    this.reason = reason;
  }
}
