description: When someone is removed from a shared space, machines that have not heard yet will still accept their messages, and later nobody can say for certain which messages were sent while they belonged. Give each version of the member list a number that messages can refer to.
architecture: docs/strands/membership.md
files: schemas/strand.qsql (`Member`, `MemberPeer`, `Manager`, `Revocation`), schemas/control.qsql, docs/strands/membership.md, docs/strands/keys.md, docs/design/control-consistency.md, docs/schema-guide.md
difficulty: hard
tradeoffs: For small groups of people who know each other, today's behaviour is probably good enough, and this adds a step to every membership change. It becomes necessary only when app rows are accepted without agreement.
----

# Membership is judged at a numbered version of the member list

## The problem

Many rules in `schemas/strand.qsql` require that a row does **not** exist: this member has no `Revocation`, this invitation has no `CancelledInvite`. A machine can only judge that from what it has received. So "was this author a member?" can get two answers on two machines, and the answer can change when a removal arrives.

Today the agreement round on each write keeps the window small. Rows accepted without that round, which is what `strand-chat-messages-use-set-storage` would introduce, would leave it wide open. The storage layer will refuse such rules on those tables, so an app that wants "only members may post" needs another way to say it.

## The idea

Each change to the member list produces the next numbered **epoch**, agreed by the group as membership changes are now. The epoch names the whole list, for instance by digest. A row's author signs the epoch they were writing under.

The rule on a row then becomes "the author is in epoch 12", which needs a row to exist and can never be undone. "The author has not been removed" is no longer asked of each row.

## What that leaves open

A removed member can still sign rows naming the old epoch. This is the hard part, and the design must answer it. Options to weigh:

- **Accept rows of an old epoch only if received before the next one began**, by whom, and how others learn that.
- **Close each epoch**: the change to epoch 13 also lists, or counts, the epoch 12 rows that stand. Others are late.
- **Require a countersignature** by a remaining member for rows that arrive late.
- **Leave it to the app**, and show such rows as "sent by a former member".

The right answer may differ for a chat and a ballot, so the app may have to state it. This is a product decision as well as a technical one. If planning finds no safe default, take the choice to `blocked/` with a recommendation.

## Requirements

- A member who has not heard of the newest epoch can still write, and their rows are judged sensibly.
- Two managers changing membership at once give one next epoch.
- Adding and removing machines (`MemberPeer`) does not force a new epoch per machine unless it must. Weigh signing with the member key against signing with a machine key.
- `docs/design/control-consistency.md` proposes a similar split for the control database. Agree on one mechanism.
- Say what this does for rotating the strand's keys on removal (`docs/strands/keys.md`), which also needs a numbered membership.
- Open strands have no member list, so this does not apply to them (`feat-open-strand-witness-policy`).
