# Spec review status

Working checklist for the three cadre-client specs on branch `cadre-client-additions`. Delete this
file before the branch merges: work status does not belong in docs.

Order: shared folder, then cadre formation, then member backup. Approach: document as well as we
can, implement, test, and revise the design where testing shows a problem.

## Consumer guide ([adopting.md](adopting.md))

The goal: an app's agent, told "make your Sereus network page use everything cadre-client offers",
builds a reasonable UI within the app's own stories from adopting.md alone.

- [x] Sections for the built features that had none: notices, other apps on this phone, the
  background runner; a table of sections with when an app needs each; "Not covered yet" points at
  the three specs.
- [x] Each spec has a "What the adopter guide gains" section for its implementation.
- [ ] Review the new sections against the reference apps' screens.
- [ ] Examples for notices and app links (none yet).
- [x] Moved to `docs/adopting.md` (still published); the README is install, entry points, a quick
  start and links.

## Terminology: cadron

A **cadron** is a headless machine (cadre-cli, cadre-host, cadre-provider); **device** is an app's
node; **machine** is either. The glossary and the docs are updated.

- [ ] **Code renames at implementation**, shipped with the next cadre-client release (apps see them
  then):
  - drop the `Cadron` alias of `CadreMachine`;
  - `CadronDetail`, `CadronAddress`, `CadronConnection`, `CadronIdentity`, `CadronAdmission` become
    `Machine…`;
  - `cadronPresence` and `CadronPresence` become `machinePresence` and `MachinePresence`;
  - the examples' `CadronList` and `cadrons-*` files become `MachineList` and `machines-*`;
  - keep `CadronPreferences`, `no-cadron`, `already-a-cadron`, `CadronCandidate`, `knownCadrons`,
    `InvitationCadronText` and the other names about headless machines or the machines an
    invitation names. Check each remaining `cadron` identifier the same way.
  - update `docs/cadre/cadre-client.md` and adopting.md where they name the renamed calls.

## [shared-folder.md](shared-folder.md)

Revised twice: trust is the person's grant (no shared secret); a Sereus app is any app on the stack,
from any publisher; facts (`apps`, `cadres`) are kept current automatically; settings (`ai`,
`notifier`, `relays`, `cadron-names`) are local until the person publishes them, then imported or
reloaded on request.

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
- [x] **Every app's key becomes a cadre owner key.** Recording a strand in the cadre needs one;
  hosting does not. The credential an app joins with is an owner grant; cadrons redeem it, nobody
  needs to be open. Cadre owner, strand manager and hosting are kept apart (cadre-formation.md).
- [x] **Let other apps join.** In an owner app, for a time the person chooses (15 min, 1 h, 1 day),
  open or password-sealed; every app launched in that time joins. No renewal, no standing
  credential. An app that finds none asks the owner app by link (answered with an owner grant) or
  tells the person what to do.
- [x] **AI settings stay on the device**, never in the cadre or a strand; published by the person,
  imported or reloaded on request.
- [x] **Kinds now:** `ai`, `notifier`, `relays`, `cadron-names`, `hosting`. Rule: any configuration that
  is hard to enter.
- [ ] **Hosting account.** An API key is shared as is; an OAuth sign-in is not shareable (bound to the
  client id, single-use refresh), so each app signs in itself. Pull request to cadre-provider:
  customer-minted API keys in `oauth` mode. cadre-host has no remote API yet.
- [ ] **Published settings.** Import is a copy; a changed entry is offered again; a reinstalled app
  finds its own entries by app id. Confirm.
- [x] **Formats:** cadre-client and its docs are the standard; apps use the package.
- [x] **Join by file** dropped: the hosting invitation covers it without opening an owner app.
- [x] **Where the folder is.** Default name `org.sereus` everywhere; default places
  `Documents/org.sereus` (Android, web, desktop) and `On My iPhone/org.sereus` (iOS). Android creates it
  and opens the picker there; iOS and web guide the person with fixed words. Judged by its marker,
  so an expert's other folder works for all their apps.
- [ ] **Platforms.** Android via expo-file-system SAF plus a MediaStore insert; iOS native module or a
  library; web desktop Chromium only. First implementation step: the throwaway two-app probe.
  Verify the API claims on devices before building.
- [ ] **Privacy.** An app may read without writing an `apps` entry. Enough for sensitive apps?
- [ ] **Android at all** (open question 1).

## [cadre-formation.md](cadre-formation.md)

- [ ] **Flow table.** Every way a machine joins a cadre is listed, and what is left out (strand
  formation, client-node role, phone receiving a seed) is right to leave out.
- [ ] **Credential text.** One field takes any credential; the finder inside links and messages uses
  `URL`, nothing hand-rolled.
- [ ] **First launch.** `firstLaunch` as a function; now also fed by the folder's `cadres` entries.
  Reconcile wording with shared-folder.md.
- [ ] **Cadre invitations.** The client rewrites the bundle's member list with the cadron
  preferences (a `WORKAROUND`). Default to targeted? (Open question 1.)
- [x] **Owners, managers and hosting.** Three layers, named apart; a strand move copies
  participation records, not data. Full-owner app keys accepted as a limit; a narrower key is
  proposed to sereus as issue #106, and the client adapts to today's single owner level.
- [ ] **Owner, not machine.** Revised: cadre invitations are for cadrons and servers; apps join
  with owner grants; a machine-only join reports `needs-ownership`; a join request is answered with
  a single-use owner grant (by link or QR), which settles `decide-app-link-join-carries-ownership`.
  Check the rest of the spec against this.
- [ ] **A grant in a link names no device:** an app impersonating the reply scheme would become an
  owner. Accept, given the person's confirmation and the peer code?
- [ ] **Join.** Checks before anything stops, the progress table, the error table, `next` steps.
- [ ] **Owner grants.** `expiresInMs: null` only with `backup: true`.
- [ ] **Owner keys.** `owners.exportKey` replaces `cadre.exportOwnerKey` (removed, no back compat).
- [ ] **Membership states** in `status()`.
- [ ] **Host shape.** One `owners` member rather than nine; new members optional.
- [ ] **Error kinds** and their reasons.
- [ ] **Renting** worth wrapping now? (Open question 3.)

## [member-backup.md](member-backup.md)

Rewritten around backup modes: every mode cadre-core makes possible is supported, none forbidden.

- [x] **Modes.** Backup owner key (default), strand layer (default), backup grant, device identity,
  preferences. The daily owner key is never the backup key.
- [x] **Folder.** Not the Sereus folder by default; stored wherever the person directs, with a
  warning if that is the Sereus folder.
- [x] **Credential text.** cadre-client's `inspectCredential` recognises the backup prefix; no
  cadre-core change.
- [ ] **Restore through a surviving machine** by backup key: composed from `importOwnerKey`, a
  joined start, `signCadreInvite` and `joinCadre`. Confirm `signCadreInvite` on an empty store.
- [ ] **Restore into a new cadre** from the strand layer: behind a warning, `not-supported` until an
  integration test passes.
- [x] **cadre-core.** No confirmation requests upstream: V1–V3 are our integration tests. P1
  (`joinCadre` with an owner key) and P2 (replace membership keys on demand) are small pull
  requests, written when the path that needs them is built.
- [ ] **Freshness codes** and which are urgent.
- [ ] **Open questions** 1–2.
