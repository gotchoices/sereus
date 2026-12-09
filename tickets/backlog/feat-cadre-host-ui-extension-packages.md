description: Give the local management page of a self-hosted Sereus machine a place to see and change which extra packages its nodes load, instead of the admin editing a file or calling the management interface by hand.
architecture: docs/hosting/cadre-host.md
files: packages/cadre-host/src/server/routes/settings.ts (the `extensions` write already accepted), packages/cadre-host/src/server/routes/hosted-nodes.ts (the per-node route already there), packages/cadre-host/ui/ (the Settings page and the node list)
tradeoffs: The management API already accepts both writes and the README documents the file, so an admin can do everything without the page; and a form that takes a module name and a free-form options object is a poor fit for a UI whose other settings are toggles and lists of addresses.
----

# A page for the extension packages a host runs

`cadre-host-enables-extension-packages` added the two places an admin says which packages a hosted node loads — an `extensions` list in `host.config.json` (writable through `PUT /api/settings`) and a per-node override (`PUT /api/hosted-nodes/:id/extensions`). It shipped no page for either, for the same reason the push credentials shipped none at first: the input is not a toggle.

## What is wanted

- On the Settings page, beside the update and claim-address settings: the host-wide list, each entry showing the module and whether it is loading on the nodes that use it, with a way to add, edit and remove one.
- On the node list or a node's detail view: which packages that node is loading, whether each is `active`, `idle` or `failed`, and the reason — the child already reports it on its own `/status`, which the host polls. The `idle` reason is the useful one: it is what tells an admin that the cadre has not installed the extension, so the package is loaded and doing nothing by design.
- A per-node override that is visibly an override, since it replaces the host-wide list rather than adding to it.

## Why it would be wanted

An admin who enables a package has two questions a file cannot answer: is it loading, and is it doing anything. The second is not a host question at all — it depends on the cadre having installed the extension — and the page is the only place those two facts sit next to each other.

## Out of scope

Anything that installs an extension for a cadre. The host never signs that record (`docs/cadre/extensions.md`), and a page that looked as though it could would be the worst possible place to blur it.

See `backlog/later/cadre-host-push-credentials-ui-entry` for the same shape of ticket on the push settings; they probably want the same treatment and could be done together.
