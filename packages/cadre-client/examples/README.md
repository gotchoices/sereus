# cadre-client examples

Screens to copy and adapt, one folder per UI framework. They are not built, tested or published;
each shows how to bind the client's stores and call its operations, with inline English strings
and plain styles an app replaces with its own.

| | React Native | Svelte 5 | NativeScript |
|---|---|---|---|
| The person's machines with a status dot, a name (else the host name) and what to match them by (host, short id) | [`MachineList.tsx`](react-native/MachineList.tsx) | [`MachineList.svelte`](svelte/MachineList.svelte) | [`machines-view-model.ts`](nativescript/machines-view-model.ts) + [`machines-page.xml`](nativescript/machines-page.xml) |
| Starring a machine (preferred in invitations) | ✔ | ✔ | ✔ |
| Addresses per invitation | ✔ | ✔ | |
| Renaming, removal (with its plan), adding one by its code (named after its host) | ✔ | | |
| Beside a minted invitation: ready to hand out, the machines it names (each address a checkbox, the ones it could name unchecked), the QR code full screen | [`InvitationPanel.tsx`](react-native/InvitationPanel.tsx) | [`InvitationPanel.svelte`](svelte/InvitationPanel.svelte) | |
| The Sereus folder's guide screen: the platform's steps, the steps kept above the iOS picker, what a pick ended in, "Stop using the Sereus folder" | [`SereusFolderGuide.tsx`](react-native/SereusFolderGuide.tsx) | planned | planned |
| Offering settings other apps published (reload this app's own first), remembering the answer | [`SettingOffers.tsx`](react-native/SettingOffers.tsx) | planned | planned |
| "Join my cadre": the join request to show, one field for any code with what it is, the join's progress with cancel, the steps it leaves | [`JoinScreen.tsx`](react-native/JoinScreen.tsx) | planned | planned |
| Owner keys with fingerprints, a grant for a second device with its warning and countdown, outstanding grants, removing a key behind its plan | [`OwnerKeys.tsx`](react-native/OwnerKeys.tsx) | planned | planned |
| The Sereus folder: "Let other apps join" (for how long, a password, Stop) and "Join this cadre" on first launch, asking for the password when sealed | [`FolderJoin.tsx`](react-native/FolderJoin.tsx) | planned | planned |
| Notices: pick a service, fill in what it asks, hand its secret to the service's app, test, save, what is registered | [`NoticeSettings.tsx`](react-native/NoticeSettings.tsx) | planned | planned |
| Two apps on one phone: ask the app that holds the cadre (with its answer taken on a cold start), and answer a request with the person's confirmation | [`AppLinks.tsx`](react-native/AppLinks.tsx) | — (no app links on the web) | planned |
| Binding a store | [`useStore.ts`](react-native/useStore.ts) (`useSyncExternalStore`) | `$store` (the store contract) | `subscribe` into an `Observable` |

What is the same in every framework is in [`shared/`](shared/): the words for joining, owner keys and joining through the folder
([`join-words.ts`](shared/join-words.ts)), for notices ([`notice-words.ts`](shared/notice-words.ts)), and the Sereus folder's words
([`sereus-folder-words.ts`](shared/sereus-folder-words.ts)), keyed by operating system rather than
framework, since a NativeScript app on iOS shows the same picker as a React Native one. A Svelte or
NativeScript screen for the folder imports them, takes its access from its platform
([The Sereus folder](../docs/adopting.md#7-the-sereus-folder), "Platform setup"), and differs from
the React Native one only in markup.

Each takes a `client`, `createCadreClient(...)` from `@serfab/cadre-client/sereus`. Wiring that
client into an app, and minting invitations through it, is in [the adopter guide](../docs/adopting.md).

Dependencies the examples assume, beyond the package: React Native and `react-native-qrcode-svg`;
Svelte 5 and `qrcode`; `@nativescript/core`.
