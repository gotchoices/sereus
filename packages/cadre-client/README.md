# @serfab/cadre-client

Cadre management for a Sereus app, without UI: the **machines** of the person's cadre (their
devices and their **cadrons**, the headless nodes), adding and removing them, relays, reachability, which cadrons an invitation names, notices,
apps on one phone joining one cadre, and the background lifecycle. Every operation returns a result
instead of throwing; each piece of screen state is a store any UI framework binds to.

## Install

```sh
yarn add @serfab/cadre-client @serfab/cadre-core
```

`@serfab/cadre-core` is a peer dependency: the app brings its own, one copy. Taking the package from
a sereus clone before a release:
[the adopter guide, "1. Install"](https://github.com/gotchoices/sereus/blob/master/packages/cadre-client/docs/adopting.md#1-install).

## Entry points

- **`@serfab/cadre-client`**: types, results, stores, node-code text and address judgement. Loads no
  cadre-core code, so a screen or a mock imports it freely.
- **`@serfab/cadre-client/sereus`**: `createCadreClient(host)` over a running node, and
  `edgeNodeHost(edge, options)` for cadre-core's edge node.
- **`@serfab/cadre-client/app-link`**: two Sereus apps on one phone handing a join request and its
  answer to each other by link, and recommending an app.
- **`@serfab/cadre-client/lifecycle`**: `createBackgroundRunner`, hibernating the node in the
  background and resuming it on return.
- **`@serfab/cadre-client/shared-folder`**: the Sereus folder, where Sereus apps on one device find
  each other, the person's cadre and published settings. Loads no stack code; platform adapters are
  not built yet ([design](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-shared-folder.md)).

## Quick start

```ts
import { createCadreClient, edgeNodeHost } from '@serfab/cadre-client/sereus';
import { cadreStore } from '@serfab/cadre-client';

const client = createCadreClient(edgeNodeHost(phone, { ownerKeyStore, preferences }));
const machines = cadreStore(client);           // bind it: $machines, useSyncExternalStore, an Observable
await client.cadre.inspectNodeCode(scanned);   // show the preview; claim only after the person approves
await client.cadre.claimNode(scanned);
```

## Documentation

- **[Adopter guide](https://github.com/gotchoices/sereus/blob/master/packages/cadre-client/docs/adopting.md):**
  building an app's Sereus network page, section by section: what to show, which call, which store,
  the rules, the errors, a checklist.
- **[Examples](https://github.com/gotchoices/sereus/blob/master/packages/cadre-client/examples/README.md):**
  screens to copy, in React Native, Svelte and NativeScript.
- **[The cadre client](https://github.com/gotchoices/sereus/blob/master/docs/cadre/cadre-client.md):**
  the model behind it.
- **Planned, not built:**
  [cadre formation](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-formation.md)
  (every way a machine joins a cadre),
  [member backup](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-member-backup.md),
  [the Sereus folder](https://github.com/gotchoices/sereus/blob/master/docs/design/cadre-client-shared-folder.md)
  (apps on one device sharing what the person set up once).

## Rules the package keeps

- Imports only `@serfab/cadre-core`, `@multiformats/multiaddr` and its own files; the stack-free
  entry point imports no cadre-core (`test/standalone.spec.ts`).
- No UI, no platform module, no host globals beyond timers and `console` (`src/globals.d.ts`).
- English only in `message`; everything a UI shows comes from a code.
