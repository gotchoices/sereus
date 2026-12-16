description: The notifier works, but a few parts of it do more work than they need to, can send a person the same notice twice, or can start a second setup while the first is still running; this collects those small fixes.
architecture: docs/cadre/notifier.md#limits-and-accepted-tradeoffs
files: packages/cadre-client/src/notifier-model.ts (`createNotifierModel`: the presence ticker, `status`), packages/cadre-client/src/sereus/notifier-backend.ts (`handle`, `seen`, `test`), packages/cadre-client/src/sereus/client.ts (where the model and backend are built), packages/cadre-notifier/src/node/index.ts (`evaluate`, the protocol handler), docs/cadre/notifier.md
tradeoffs: Each item costs a little traffic or, rarely, one extra notice, and none loses a notice or leaks anything, so a maintainer may reasonably leave them until a person notices the cost.
----

# Notifier follow-ups

## Background, for a reader with no context

A party's always-on machines (cadrons) tell a person, through a notification service the person
chose, that something new arrived (`docs/cadre/notifier.md`). The app's side is cadre-client's
notifier model and its backend over the party's `notifier` extension; the cadron's side is the
package `@serfab/cadre-notifier/node`. A review of the first release fixed its security and
lifecycle defects; these smaller items were left.

## The items

1. **The model has no `dispose()`.** `createNotifierModel` and the extension backend keep a
   presence ticker and a presence retry timer, and `CadreClient` has no stop, so neither is ever
   torn down. The ticker's `seen()` also opens the extension every 2 minutes while the app is in
   front, even on a device that never turned notices on. Done: a `dispose()` on the model and
   backend (and on the client, if it gains a stop), and no extension open from `seen()` until this
   device has registered.
2. **A retried "turn notices on" starts a second install.** The backend gives up waiting after 90 s
   (`INSTALL_MS`) but the install keeps running; a person who taps again starts another. Done: reuse
   the in-flight install promise until it settles.
3. **A test sends one notice per connected cadron.** `test` asks every connected cadron at once, so
   a party with three cadrons gets three test notices. Done: ask one at a time and stop at the first
   that sends.
4. **A `Seen` write every 2 minutes per present device.** Each is a queued control write that
   replicates to every machine of the party. Done: write on entering and leaving only, and let the
   cadrons treat a `Present` mark as current until a newer one (the message path already covers a
   device that could not write in time); check the stale-presence recheck still covers a phone
   killed in the app.
5. **One machine can send the same notice twice.** The debounce (2 s) is shorter than the grace
   delay (8 s), so a second arrival burst can start a second evaluation of the same device before
   the first has recorded `Sent`. Done: an in-memory set of sends under way, keyed by device and
   app, that a second evaluation skips.
