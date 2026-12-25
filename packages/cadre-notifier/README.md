# @serfab/cadre-notifier

Notices that something arrived, for the people of a Sereus cadre: a person's always-on machines (cadrons) tell their devices, through a notification service the person chose ([ntfy](https://ntfy.sh), or any https web address that takes a JSON POST), that there is something new. A notice carries the app's name, a fixed line and a link that opens the app, never who wrote, what, or where.

The model is in [Notifiers](https://github.com/gotchoices/sereus/blob/master/docs/cadre/notifier.md).

## Two entry points

- **`@serfab/cadre-notifier`**: what a device and a cadron share. It loads nothing of the stack:
  - the services and their settings (one Apprise-style string per registration, such as `ntfys://ntfy.sh/<topic>`);
  - the notice and how it is sent;
  - the extension's tables;
  - the protocol between a device and its cadrons.
- **`@serfab/cadre-notifier/node`**: the package a cadron loads. It watches for arrivals on the cadre's strands, decides who to tell, and sends. It also answers devices saying they came to the app or left it, and asking for a test notice.

Apps don't use this package directly: cadre-client's notifier model re-exports the shared part and adds the device's side. Pass `notice` and `notifierSAppId` to `createCadreClient`.

## On a cadron

- **cadre-host** depends on this package and loads it on every node it runs, unless `host.config.json` names an `extensions` list of its own (`[]` turns it off).
- **cadre-cli** on its own loads it when named in the node's configuration:

  ```yaml
  extensions:
    - module: "@serfab/cadre-notifier/node"
      options: { slotMs: 4000, debounceMs: 2000 }   # optional
  ```

  `slotMs` is how long each cadron waits for the one ranked above it before sending itself. Keep it at the default on a real party: under 2 s, one cadron's attempt may not reach another in time, and both send (the package warns of it at start).

It does nothing for a cadre until one of its owner devices turns notices on, which installs the `notifier` extension. It needs outbound HTTPS to the notification services, and sends only to https addresses on public hosts ([Where a notice may go](https://github.com/gotchoices/sereus/blob/master/docs/cadre/notifier.md#where-a-notice-may-go)).

The package logs its decisions under `DEBUG=sereus:cadre:node-extension-host` (who was told, who was skipped and why) and its failures as warnings.

## Testing this package

`yarn test` runs the notifier on two cadrons over their own databases, with replication between them that a test can pause, and seeded runs of visits and arrivals with a cadron stopping or starting again ([`test/two-cadrons.spec.ts`](https://github.com/gotchoices/sereus/blob/master/packages/cadre-notifier/test/two-cadrons.spec.ts)). The runs take real time, so three seeds run by default: `NOTIFIER_SIM_SEEDS=<n>` runs seeds 1 to n, and `NOTIFIER_SIM_SEED=<n>` replays one.
