# Spec review status

Working checklist for the three cadre-client specs on branch `cadre-client-additions`. Delete this
file before the branch merges: work status does not belong in docs.

Order: shared folder, then cadre formation, then member backup.

## [shared-folder.md](shared-folder.md)

Revised once from the first review (trust is the person's grant; no shared secret; cadrons and AI
keys in the folder).

- [ ] **Trust model.** Folder access is the only boundary: no signatures, no encryption between
  apps. Confirm nothing in the folder needs to be verified per writer.
- [ ] **Permission.** Ask once; revoke from inside the app ("Stop using"); uninstall and moving the
  folder also end it. Android and iOS have no system screen for it. Confirm in-app revoke is enough.
- [ ] **Remembered choices.** Kept per app in node-local storage, offered again only when an entry
  changes. Confirm the granularity (per entry, per kind?).
- [ ] **Layout.** One subfolder per kind, one writer per file, `seq` instead of rename-over. Confirm
  subfolders are fine on every provider (SAF, iCloud, Chromium).
- [ ] **Merge.** Several apps describe one cadre: newest field wins, cadrons a union, removal as an
  entry. Is that enough, or does a cadre entry need one owner?
- [ ] **Cadrons for all apps.** The answer offered is "join the person's cadre" (a cadron serves one
  cadre). A separate cadre needs its own hosted node. Confirm this matches the intent.
- [ ] **Standing invitation.** An owner app may leave a multi-use, days-long machine invitation in
  the folder so apps join with no owner app open. Never an owner grant. Default on or opt-in?
  (Open question 1.)
- [ ] **AI keys in the clear.** Accepted under the trust model. Decide whether they should also go
  through the cadre (open question 2) and who owns the entry format (open question 3).
- [ ] **Later kinds.** Namespaced subfolders, unknown kinds ignored. Any kinds known now to add
  (relays? notifier settings? cadron names and preferences?).
- [ ] **Join by file.** Still needed alongside the standing invitation and links?
- [ ] **Platforms.** Android via expo-file-system SAF; iOS native module; web desktop Chromium only.
  Verify the API claims on devices before building.
- [ ] **Privacy.** An app may read without writing an `apps` entry. Enough for sensitive apps?
- [ ] **Android at all** (open question 4).

## [cadre-formation.md](cadre-formation.md)

- [ ] **Flow table.** Every way a machine joins a cadre is listed, and what is left out (strand
  formation, client-node role, phone receiving a seed) is right to leave out.
- [ ] **Credential text.** One field takes any credential; the finder inside links and messages uses
  `URL`, nothing hand-rolled.
- [ ] **First launch.** `firstLaunch` as a function; now also fed by the folder's `cadres` entries.
  Reconcile wording with shared-folder.md.
- [ ] **Cadre invitations.** The client rewrites the bundle's member list with the cadron
  preferences (a `WORKAROUND`). Default to targeted? (Open question 1.)
- [ ] **Standing invitation** from shared-folder.md: does `cadreInvites` need a renew/withdraw
  helper for it?
- [ ] **Join.** Checks before anything stops, the progress table, the error table, `next` steps.
- [ ] **Owner grants.** `expiresInMs: null` only with `backup: true`.
- [ ] **Owner keys.** `owners.exportKey` replaces `cadre.exportOwnerKey` (removed, no back compat).
- [ ] **Membership states** in `status()`.
- [ ] **Host shape.** One `owners` member rather than nine; new members optional.
- [ ] **Error kinds** and their reasons.
- [ ] **Renting** worth wrapping now? (Open question 3.)

## [member-backup.md](member-backup.md)

Written by another agent; edited only to cite cadre-formation.md for the shared host members, the
error kinds and the owner-key export.

- [ ] **Scope.** Same member only with a surviving machine; otherwise a new member. Still the
  decision?
- [ ] **Folder.** Should a backup be offered to the Sereus folder (automatic refresh needs somewhere
  to keep the file)? It holds an owner grant, so it would be readable by every app in the folder.
- [ ] **Payload.** Layer B (strands) kept for a future cadre-core path; Layer C (device identity)
  opt-in.
- [ ] **Freshness codes** and which are urgent.
- [ ] **Restore** maps onto `join` from cadre-formation.md; confirm nothing restore-specific is lost.
- [ ] **Open questions** 1–3.
