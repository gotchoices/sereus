description: Let a person type a private reminder next to an invitation they created — "this one is for Bob" — visible on their own phones and laptop and never to the person they invited.
architecture: docs/platforms/reference-apps.md
files: packages/reference-app-rn/, packages/reference-app-web/, packages/reference-app-ns/, docs/platforms/reference-apps.md, docs/cadre/extensions.md
tradeoffs: It is reference-app polish rather than library capability, and the mechanism it would use is already proven by an integration test, so a maintainer may prefer to leave it to the apps that actually ship to users.
----

# A private note on an invitation, in the reference apps

Asked for in gotchoices/sereus#24. A person who creates several invitations cannot tell them apart afterwards: the list shows tokens and expiry dates. They want to write their own label on one — "for Bob" — see it on their other devices, and be sure the person they invited never sees it.

The mechanism exists once the control database extension chain lands (`edge-node-extensions`): an app installs its own extension with one table keyed by the invitation token, holding a free-text note. The note replicates to the party's own machines and nowhere else, and the app's one node is the only writer of each row, which is the arrangement `docs/cadre/extensions.md` recommends.

What is wanted is the user-facing half, which that chain deliberately left out:

- a note field on each invitation the app created, in whichever of the three reference apps shows an invitation list;
- the note shown beside the invitation wherever the app lists them, and gone when the invitation is withdrawn;
- the note surviving a reinstall-and-rejoin on another of the person's devices, which is the point of putting it in an extension rather than in local storage.

Out of scope: a note on an invitation the person *received*, and any sharing of a note with another party.
