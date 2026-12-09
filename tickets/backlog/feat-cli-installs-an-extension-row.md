description: A cadre whose only machine is a headless server cannot turn on a private table set at all, because the record that switches one on can only be signed from a person's app.
architecture: docs/cadre/extensions.md
files: packages/cadre-cli/src/commands/validation-key.ts (the one-shot owner-signed command to model on), packages/cadre-cli/src/commands/owner-key-file.ts, packages/cadre-cli/src/commands/subcommand.ts, packages/cadre-core/src/extension-manager.ts (`installExtension`, `uninstallExtension`, `listExtensions`)
tradeoffs: Letting a server install one makes the record that represents a party's consent signable by whoever can log in to that server, which is exactly the separation the design was built on; a maintainer may prefer the gap stay open so that every cadre has a person's device in it.
----

# A cadre with no phone cannot install an extension

An extension — a party's own private set of tables — acts on a machine only while the party's control database holds a live, owner-signed `Extension` row for it. The design settled that the row comes from the person's app and never from a host, so that an operator's choice to run some code is never mistaken for the party's choice to let that code hold its data.

That leaves a hole. A cadre can be founded entirely from the command line (`cadre start --owner` on a fresh party, with the owner key in a file on that machine), and such a cadre has no app anywhere. Nothing can sign the row, so no extension can ever be installed, so an operator who loads a package on that machine sees it sit idle forever with no way forward.

## What the operator sees today

The package is listed in the machine's config, the machine starts, and `/status` reports the package `idle` with "the party has not installed this extension". There is no command that changes that, and the message does not say so.

## What is wanted

A one-shot owner-signed command group on cadre-cli, in the shape the existing owner-signing commands already have (`cadre validation-key`, `cadre enroll`): list what the party has installed, install an extension named by a module the machine has loaded, and remove one. Each signs with the owner key the config names, like every other one-shot owner write, and refuses on a machine that holds none.

The install must keep the safeguards that already apply: it refuses while this machine cannot reach one of the party's own machines and the party has others, because two machines that create the same empty tables while apart cannot be healed.

## What has to be decided when this is planned

- **Whether this should exist at all.** The alternative is to say that a cadre needs a person's device, and to make the status message say so plainly instead. That is a smaller change and it keeps the separation intact. Weigh it first; if it wins, this ticket becomes a one-line message fix.
- **Where the definition comes from.** The command needs the extension's id, version and schema text, which live in the package. Reading them from a loaded module is the obvious answer and ties the command to the `extensions` config list; accepting them as arguments would let an operator install a row no package on the machine can open.
- **What it means for a cadre that later adds a phone.** The row is the party's either way, so the app finds the extension already installed. That is fine, but the app has no way to know which machine installed it or why.
