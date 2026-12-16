// @ts-check
// Flat ESLint config for the Sereus monorepo (eslint 10 / typescript-eslint 8).
//
// Goal: machine-enforce the style rules in AGENTS.md. The repo previously had no
// eslint config at all, so this started as a *gate*, not a cleanup pass: rules the
// codebase already satisfied (or that auto-fixed cleanly) shipped as `error`, while
// rules with a large pre-existing backlog shipped as `warn` and were burned down
// separately. That cleanup epic is now complete — the mechanical backlog (unused-
// vars, preserve-caught-error, no-empty, no-useless-assignment, no-control-regex,
// prefer-const, consistent-type-imports), `no-explicit-any`, and the svelte rules
// (no-at-html-tags, prefer-svelte-reactivity) are all enforced as `error`. There is
// no remaining `warn` backlog; every rule below is a hard gate. See the review
// handoff for the rationale and the AGENTS.md rules NOT enforceable here.
//
// AGENTS.md rule coverage (see tickets/review handoff for the full table):
//   - "avoid `any`"                  -> @typescript-eslint/no-explicit-any   (error)
//   - "`void` unused promises"       -> @typescript-eslint/no-floating-promises (error, type-aware, src only)
//   - "`_` prefix unused args"       -> @typescript-eslint/no-unused-vars    (error)
//   - "braces around case w/ locals" -> no-case-declarations                 (error, built-in)
//   - "ES modules"                   -> sourceType:module + no-require-imports (error)
//   - "no inline import()"           -> consistent-type-imports (error, partial; runtime inline import NOT enforceable)
//   - "don't eat exceptions"         -> no-empty allowEmptyCatch:false       (error, partial)
//   - "think cross-platform"         -> no-restricted-syntax PHONE_RUNTIME_GUARD (error, package src)
//   - "lowercase SQL reserved words" -> NOT machine-enforceable (SQL in template literals) — human review only
//   - "tabs for code"                -> deferred to .editorconfig, not enforced here (avoid formatter war)

import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import globals from 'globals';
import svelte from 'eslint-plugin-svelte';

// ---- `no-restricted-syntax` selector sets ----
// A flat-config entry that sets `no-restricted-syntax` REPLACES the rule's options for every
// file it matches — entries do not merge — so each scope below spells out its full list, built
// from these shared pieces. Adding a selector set means adding it to every scope that should
// keep it, and to any exemption entry that switches the rule off for a file that should not
// lose it.

// `CadreControl.CadrePeer` writes must go through ControlDatabase. Literal SQL only: a
// statement assembled from variables slips through, as does an unqualified
// `insert into CadrePeer` (every control statement in the tree names the schema). Deliberate —
// this targets the copy-paste mistake, not a determined bypass.
const CADRE_PEER_WRITE_MESSAGE = 'Write CadreControl.CadrePeer through ControlDatabase.insertCadrePeer / reauthorizeCadrePeer / deleteCadrePeer — they wrap mutateCadrePeer, which refreshes the party-membership snapshot the control-traffic gate reads. Direct SQL skips that refresh.';
const CADRE_PEER_WRITE_SQL = 'insert\\s+into\\s+CadreControl\\.CadrePeer|update\\s+CadreControl\\.CadrePeer|delete\\s+from\\s+CadreControl\\.CadrePeer';
const CADRE_PEER_WRITE_GUARD = [
	{
		// Plain-string SQL (the form the specs use).
		selector: `Literal[value=/${CADRE_PEER_WRITE_SQL}/i]`,
		message: CADRE_PEER_WRITE_MESSAGE,
	},
	{
		// Backtick SQL (the form the sources use).
		selector: `TemplateElement[value.raw=/${CADRE_PEER_WRITE_SQL}/i]`,
		message: CADRE_PEER_WRITE_MESSAGE,
	},
];

// Web APIs the phone runtimes lack. Both phone apps (Hermes under React Native, V8 under
// NativeScript) run our first-party source, and the polyfills in cadre-rn/polyfills/hermes.js
// and reference-app-ns/src/polyfills/ exist for the dependencies (libp2p and friends)
// that call these. Our own code should not add to that dependence: a polyfill is a fallback
// for code we do not control, and it cannot see when a caller is finished with what it made —
// `AbortSignal.any` in particular leaves listeners on its inputs if none of them ever aborts.
// The replacements are plain constructs every runtime has.
//
// `AbortSignal.prototype.throwIfAborted()` is deliberately not banned: libp2p and its
// dependencies require it regardless, both phone apps polyfill it, and banning it here would
// move that requirement into this file without removing it. Optimystic's config draws the
// same line.
//
// Mirrors ../optimystic/eslint.config.js, which closed this class in its own packages.
//
// NOTE: the messages below name two in-repo examples by path — `withDeadline` in
// packages/cadre-core/src/control-stream.ts and `startBudget` in
// packages/cadre-core/src/formation-approval.ts. Nothing imports either from here, so a
// rename or a move leaves the advice pointing at nothing without failing anything; re-check
// these two when either file is refactored.
const PHONE_RUNTIME_GUARD = [
	{
		selector: "CallExpression[callee.object.name='AbortSignal'][callee.property.name='timeout']",
		message: 'AbortSignal.timeout is missing or unreliable on Hermes/React Native and NativeScript. Inside cadre-core, run the work under withDeadline (src/control-stream.ts), which already wires a timer to an AbortController. Elsewhere, use an explicit AbortController plus a timer, cleared on every exit path — see startBudget in packages/cadre-core/src/formation-approval.ts.',
	},
	{
		selector: "CallExpression[callee.object.name='AbortSignal'][callee.property.name='any']",
		message: 'AbortSignal.any is missing on Hermes/React Native and NativeScript, and the polyfill cannot release the listeners it attaches to inputs that never abort. Combine signals with an explicit relay whose removeEventListener runs in a finally — see startBudget in packages/cadre-core/src/formation-approval.ts.',
	},
	{
		selector: "CallExpression[callee.object.name='Promise'][callee.property.name='withResolvers']",
		message: 'Promise.withResolvers is ES2024 and Hermes/React Native does not provide it. Build the { promise, resolve, reject } triple by hand instead.',
	},
	{
		selector: "NewExpression[callee.name='DOMException']",
		message: 'DOMException construction is not guaranteed under Hermes/React Native or NativeScript. Throw a plain Error with its `name` set instead.',
	},
];

// `Math.random` in first-party source. It is not a CSPRNG — the language specification does not
// require its output to be unpredictable — and a value drawn from it that admits its holder by
// possession is guessable by anyone who has seen others from the same process. The formation
// invitation token was minted this way until
// `bug-formation-invitation-token-is-predictable-and-written-to-logs`. Plenty of other uses are
// fine (retry jitter, a demo id), so this makes the author classify each one rather than
// banning the call: keep the number and disable the line with the reason.
//
// Scope is every first-party source tree PHONE_RUNTIME_SCOPE covers — package `src` and the
// phone apps' routes — EXCEPT `packages/integration-tests` (MATH_RANDOM_EXEMPT), which ships
// nothing and whose dozen uses are all test identifiers and sleep jitter; annotating those
// would bury the signal under noise.
// `.svelte` component scripts are outside the scope too, as PHONE_RUNTIME_GUARD's note
// explains; none uses `Math.random` today (searched packages/*/src and cadre-host/ui/src,
// 2026-12-03).
const MATH_RANDOM_GUARD = [
	{
		// The member access, not the call, so a bare `Math.random` passed on as a function value
		// (`deps.random ?? Math.random`) is flagged too.
		selector: "MemberExpression[object.name='Math'][property.name='random']",
		message: 'Math.random is not a cryptographically secure generator. If the value has to be unguessable — anything that admits its holder by possession, such as a token, a key, an id another party must not be able to name in advance — mint it with randomBytes from @optimystic/quereus-plugin-crypto (inside cadre-core, see mintFormationToken in src/formation-token.ts and mintStrandId in src/strand-id.ts). If unpredictability does not matter here, keep the number and disable this line with the reason: `// eslint-disable-next-line no-restricted-syntax -- <why unpredictability does not matter>`.',
	},
];

// A formation token reaching a log line, an operator warning or a thrown message. The token is
// the whole credential a redemption presents, and every one of those destinations travels further
// than it should — a terminal's scrollback, a deployed node's log file, an app's error reporting,
// a screen. `secretTag` (src/secret-tag.ts) is what goes there instead. Two shapes: a token handed
// to `log(…)` or `console.warn` / `console.error` as an argument, and a token interpolated into a
// template literal under one of those, a `new …Error(…)` or a `super(…)`. A call wrapping it
// (`secretTag(token)`) is a child of neither shape, so it passes.
//
// NOTE: a guard against the idioms this codebase uses, not a proof. A token under another name,
// or one passed through a local alias, passes unflagged. So does a token on an object a log line
// formats with `%o`, which prints own properties whether or not they are enumerable — the three
// formation errors that hold one keep it behind a getter for exactly that reason, see
// `BearerTokenError` in src/secret-tag.ts, but a plain object is on its author. The guard also
// matches on the NAME `token` alone, so a value so named that is not a secret (a parser token,
// say) would be flagged inside cadre-core's source; none exists today, and the answer then is a
// disable directive saying why that one is not a credential.
const TOKEN_IN_LOG_MESSAGE = 'A formation token must not reach a log line, an operator warning or a thrown message — it is a bearer credential, and all of those travel further than it should. Pass secretTag(token) from ./secret-tag.js instead; the full digest (secretDigest) is the `JoinRequest.Id` of the same invitation, so an operator can still line a log up against the row.';
const TOKEN_REFERENCE = ":matches(Identifier[name='token'], MemberExpression[property.name='token'])";
// The two call shapes that PRINT: the module-level `debug` logger, and the operator warnings a
// library writes straight to the console (cadre-node.ts, strand-formation-manager.ts). Both take
// the token as a direct argument as well as inside a template literal, hence the shared constant.
const TOKEN_PRINTER = ":matches(CallExpression[callee.name='log'], CallExpression[callee.object.name='console'][callee.property.name=/^(warn|error)$/])";
const TOKEN_CARRIER = `:matches(${TOKEN_PRINTER}, NewExpression[callee.name=/Error$/], CallExpression[callee.type='Super'])`;
const TOKEN_IN_LOG_GUARD = [
	`${TOKEN_PRINTER} > ${TOKEN_REFERENCE}`,
	`${TOKEN_CARRIER} TemplateLiteral > ${TOKEN_REFERENCE}`,
].map((selector) => ({ selector, message: TOKEN_IN_LOG_MESSAGE }));

// Deadlines in cadre-core written as a fixed number of milliseconds. A deadline on an exchange
// with another machine has to come from the declared link round trip (link-budget.ts), because
// a relayed exchange costs a fixed number of round trips and a fixed millisecond figure stops
// working on any link slow enough. A check on names containing "dial" would have missed every
// site that broke this so far, so this check covers every deadline-named value and makes the
// author classify the ones that stay numbers, with one of four greppable disable reasons:
//   `-- link-independent: <why>`                 the deadline never waits on the link
//   `-- link-bound, not yet derived: <slug>`     it does, and that open ticket owns converting it
//   `-- cuts off by design: <why>; see …`        it waits on the link through an Optimystic read
//                                                or commit, but its value is what its caller can
//                                                tolerate, so it must not grow with the link; the
//                                                sites are listed in docs/network/deadlines.md →
//                                                "Deadlines over Optimystic's reads and commits"
//   `-- measured, not derived: <where>`          it waits on the link but bounds a whole phase of
//                                                many exchanges with no round-trip count to derive
//                                                from (a joining machine's first sync), so it is
//                                                sized from a recorded measurement, which the
//                                                directive names, and re-measured rather than
//                                                recomputed when a number under it moves
//
// Flagged: a value named `…TIMEOUT_MS`, `…BUDGET_MS`, `…DEADLINE_MS` (any case, so `timeoutMs`,
// `dialBudgetMs` too) whose value is a numeric literal or arithmetic over numeric literals only
// (`10 * 60 * 1000`), as a const, a parameter or destructuring default, a class field, an
// object property, an assignment (`this.timeoutMs = 5000`), or the right side of `??` / `||`
// (`opts?.timeoutMs ?? 5000`). A value that names anything (`relayedDialBudgetMs()`,
// `ATTEMPTS * PER_ATTEMPT_MS`) passes.
//
// NOTE: a guard against the idiom this codebase uses, not a proof. A deadline under another
// name (`FOO_WAIT_MS`), an inline `setTimeout(…, 5000)` or `withDeadline(5000, …)`, or a literal
// hidden behind `as` passes unflagged.
//
// Converting a `link-bound, not yet derived` site means deleting its directive too; a directive
// left disabling nothing fails `yarn lint` (reportUnusedDisableDirectives, below).
//
// Scope is cadre-core's src only (LINK_DEADLINE_SCOPE). `COHORT_READ_DEADLINE_MS` in
// quereus-plugin-sereus is a number because that package cannot import cadre-core; it is
// pinned equal to cadre-core's derivation by `packages/cadre-core/test/link-budget.spec.ts`.
// Widening the scope is one glob.
const LINK_DEADLINE_MESSAGE = 'A deadline written as milliseconds. If it bounds an exchange with another machine, derive it from packages/cadre-core/src/link-budget.ts: count the round trips, as that module\'s doc describes. If it does not, keep the number and disable this line with the reason: `// eslint-disable-next-line no-restricted-syntax -- link-independent: <why>`. That module\'s doc lists the other three reasons: a deadline over the link not yet derived, one that cuts off an Optimystic read or commit by design, and one sized from a measurement because it bounds a whole phase with no round-trip count.';
const LINK_DEADLINE_NAME = '/(timeout|budget|deadline)_?ms$/i';
const LITERAL_ONLY_VALUE = ':matches(Literal[value=type(number)], BinaryExpression:not(:has(Identifier)))';
// The left side is `timeoutMs`, `opts.timeoutMs`, or `opts?.timeoutMs` — the last parses as a
// ChainExpression wrapping the member access, hence the third arm.
const NAMED_LINK_DEADLINE_LEFT = `:matches([left.name=${LINK_DEADLINE_NAME}], [left.property.name=${LINK_DEADLINE_NAME}], [left.expression.property.name=${LINK_DEADLINE_NAME}])`;
const LINK_DEADLINE_GUARD = [
	`VariableDeclarator[id.name=${LINK_DEADLINE_NAME}] > ${LITERAL_ONLY_VALUE}.init`,
	`AssignmentPattern[left.name=${LINK_DEADLINE_NAME}] > ${LITERAL_ONLY_VALUE}.right`,
	`PropertyDefinition[key.name=${LINK_DEADLINE_NAME}] > ${LITERAL_ONLY_VALUE}.value`,
	`Property[key.name=${LINK_DEADLINE_NAME}] > ${LITERAL_ONLY_VALUE}.value`,
	`AssignmentExpression${NAMED_LINK_DEADLINE_LEFT} > ${LITERAL_ONLY_VALUE}.right`,
	`LogicalExpression:matches([operator='??'], [operator='||'])${NAMED_LINK_DEADLINE_LEFT} > ${LITERAL_ONLY_VALUE}.right`,
].map((selector) => ({ selector, message: LINK_DEADLINE_MESSAGE }));
const LINK_DEADLINE_SCOPE = ['packages/cadre-core/src/**/*.{ts,tsx,mts,cts}'];

// A caught value turned into text with `String()` when it is not an Error. A React Native
// WebSocket failure rejects with its error event and libp2p sometimes rejects with a plain object;
// `String()` reads `[object Object]` for both, which is what a phone's relay status said
// (gotchoices/sereus#54). Flagged: a conditional whose test is `… instanceof Error` and whose
// other arm is a `String(…)` call, whatever the Error arm reads, or `new Error(String(…))`.
//
// Scope is the source, and the phone apps' `app/` routes, of the packages that depend on cadre-core
// (THROWN_DESCRIPTION_SCOPE). The
// rest are left out because the advice cannot be followed there: cadre-provider, config-check and
// quereus-plugin-sereus do not depend on cadre-core by design, and cadre-host's browser UI
// (`cadre-host/ui`) must not load cadre-core's root entry. A new package without cadre-core is
// flagged until it is added to the ignores below.
//
// NOTE: catches the idiom, not every way to lose the text — `${err}`, `'' + err` and a bare
// `String(err)` outside a conditional pass unflagged.
const THROWN_DESCRIPTION_GUARD = [
	{
		selector: "ConditionalExpression[test.operator='instanceof'][test.right.name='Error'] > CallExpression.alternate[callee.name='String']",
		message: 'Describe a caught value with describeThrown from @serfab/cadre-core (relative ./describe-thrown.js inside cadre-core). String() reads `[object Object]` for anything that is not an Error, such as a React Native WebSocket event; describeThrown reads its fields instead, and keeps an Error\'s message unchanged.',
	},
	{
		selector: "ConditionalExpression[test.operator='instanceof'][test.right.name='Error'] > NewExpression.alternate[callee.name='Error'] > CallExpression[callee.name='String']",
		message: 'Make a caught value an Error with toError (./describe-thrown.js inside cadre-core), or new Error(describeThrown(value), { cause: value }) elsewhere. String() reads `[object Object]` for anything that is not an Error, such as a React Native WebSocket event.',
	},
];
// The phone apps' expo-router / NativeScript routes, which run on the phone like their `src/`.
const FIRST_PARTY_APP_ROUTES = 'packages/*/app/**/*.{ts,tsx,mts,cts}';
const THROWN_DESCRIPTION_SCOPE = ['packages/*/src/**/*.{ts,tsx,mts,cts}', FIRST_PARTY_APP_ROUTES];
const THROWN_DESCRIPTION_SVELTE_SCOPE = ['packages/*/src/**/*.svelte'];
const PACKAGES_WITHOUT_CADRE_CORE = [
	'packages/cadre-provider/src/**',
	'packages/config-check/src/**',
	'packages/quereus-plugin-sereus/src/**',
];

// `packages/*/src` is the first-party source of every package, including the two browser-only
// apps (reference-app-web, cadre-host/ui) where these APIs exist — accepted deliberately: they
// have no uses there today, and a browser-only need is one `eslint-disable-next-line` with its
// reason. `cadre-host/ui/src` sits one level deeper than the `packages/*/src` glob reaches.
//
// NOTE: `.svelte` component scripts are outside this scope, so a browser-app component could
// use these APIs unflagged. None does today (searched packages/*/src and cadre-host/ui/src,
// 2026-09-24); if one starts to, add the `.svelte` globs here.
const PHONE_RUNTIME_SCOPE = [
	'packages/*/src/**/*.{ts,tsx,mts,cts}',
	FIRST_PARTY_APP_ROUTES,
	'packages/cadre-host/ui/src/**/*.{ts,tsx,mts,cts}',
];

// Every first-party source tree PHONE_RUNTIME_SCOPE covers, minus the integration suite — see
// MATH_RANDOM_GUARD's comment for why that one is out. The guard is added to each scope entry
// whose files it should cover and taken back off for the integration suite by an exemption entry
// below, because a flat-config entry replaces the rule's options rather than adding to them.
const MATH_RANDOM_EXEMPT = ['packages/integration-tests/src/**/*.{ts,tsx,mts,cts}'];

export default tseslint.config(
	// ---- Global ignores (generated / vendored / out-of-scope) ----
	{
		ignores: [
			'**/dist/**',
			'**/node_modules/**',
			'**/build/**',
			'**/coverage/**',
			'**/.expo/**',
			'**/.svelte-kit/**',
			'**/playwright-report/**',
			'**/test-results/**',
			'**/*.d.ts',
			// RN native/build dirs
			'packages/reference-app-rn/android/**',
			'packages/reference-app-rn/ios/**',
			// NativeScript generated native/build output (gitignored, like the RN dirs above):
			// minified Android bundle/vendor/runtime artifacts and build-tools.
			'packages/reference-app-ns/platforms/**',
			'packages/reference-app-ns/hooks/**',
			// Maestro e2e helper scripts run in Maestro's own JS engine with
			// injected globals (http/json/output/env) — not node/browser ES modules.
			'packages/reference-app-rn/maestro/**',
			// repo tooling outside the package set (own tsconfigs / scope)
			'ops/**',
			'tess/**',
			'scripts/**',
			'**/scripts/**',
		],
	},

	// ---- Base recommended (JS + TS, non type-checked) ----
	js.configs.recommended,
	...tseslint.configs.recommended,

	// ---- Environment globals (TS sources may target node and/or browser) ----
	// A disable directive that no longer disables anything fails the gate rather than warning:
	// LINK_DEADLINE_GUARD's `link-bound, not yet derived` directives are the list of unconverted
	// deadlines, and one left behind on a converted site would keep it on that list.
	{
		linterOptions: {
			reportUnusedDisableDirectives: 'error',
		},
		languageOptions: {
			globals: {
				...globals.node,
				...globals.browser,
			},
		},
	},

	// ---- AGENTS.md style rules (TS sources) ----
	// Scoped to TypeScript: the repo's `.js`/`.cjs`/`.mjs` files are all tooling,
	// config, and platform polyfills (metro.config.js, hermes polyfill, svelte
	// configs) where CommonJS `require` is intentional, so the ESM/`require` rule
	// would produce false positives there. App/library source is all TypeScript.
	{
		files: ['**/*.{ts,tsx,mts,cts}'],
		rules: {
			// "Don't be type lazy - avoid `any`" — backlog burned down, enforced as error.
			'@typescript-eslint/no-explicit-any': 'error',
			// "Prefix unused arguments with `_`" — enforced as error; honors the `_` convention.
			'@typescript-eslint/no-unused-vars': ['error', {
				args: 'all',
				argsIgnorePattern: '^_',
				varsIgnorePattern: '^_',
				caughtErrors: 'all',
				caughtErrorsIgnorePattern: '^_',
				destructuredArrayIgnorePattern: '^_',
				ignoreRestSiblings: true,
			}],
			// "ES Modules" — flag CommonJS require() in source.
			'@typescript-eslint/no-require-imports': 'error',
			// "Don't use inline `import()` unless dynamically loading" — partial: enforces
			// type-position `import type`; runtime inline import() remains human-review-only.
			'@typescript-eslint/consistent-type-imports': ['error', {
				prefer: 'type-imports',
				disallowTypeAnnotations: false,
			}],
			// "exceptions should be exceptional - not control flow / don't eat exceptions" — partial.
			'no-empty': ['error', { allowEmptyCatch: false }],
			// "Enclose `case` blocks in braces if any consts/variables" (built-in, in js.recommended) — keep explicit.
			'no-case-declarations': 'error',
		},
	},

	// ---- `no-restricted-syntax`: CadrePeer writes everywhere, phone-runtime APIs in package src, literal deadlines in cadre-core src ----
	// Every write to the party-membership table has to refresh the in-memory snapshot of
	// approved members, or the node starts denying control traffic from the member it just
	// approved. `ControlDatabase.mutateCadrePeer` is what triggers that refresh, and the
	// three public methods named in the message are the only writers that wrap it. A raw
	// `getDatabase().exec('insert into CadreControl.CadrePeer …')` compiles and runs
	// happily while skipping the refresh — a mistake that has been made twice — so flag
	// the SQL itself (CADRE_PEER_WRITE_GUARD, above).
	//
	// First-party package source additionally gets PHONE_RUNTIME_GUARD, the source of packages that
	// depend on cadre-core THROWN_DESCRIPTION_GUARD, and cadre-core's source LINK_DEADLINE_GUARD on
	// top (all above). A later entry replaces an earlier one's options for the files it matches, so
	// each narrower scope repeats the wider one's selectors rather than adding to them.
	{
		files: ['**/*.{ts,tsx,mts,cts}'],
		rules: {
			'no-restricted-syntax': ['error', ...CADRE_PEER_WRITE_GUARD],
		},
	},
	{
		files: PHONE_RUNTIME_SCOPE,
		rules: {
			'no-restricted-syntax': ['error', ...CADRE_PEER_WRITE_GUARD, ...PHONE_RUNTIME_GUARD, ...MATH_RANDOM_GUARD],
		},
	},
	{
		files: THROWN_DESCRIPTION_SCOPE,
		ignores: PACKAGES_WITHOUT_CADRE_CORE,
		rules: {
			'no-restricted-syntax': ['error', ...CADRE_PEER_WRITE_GUARD, ...PHONE_RUNTIME_GUARD, ...THROWN_DESCRIPTION_GUARD, ...MATH_RANDOM_GUARD],
		},
	},
	{
		// `.svelte` components: no other entry sets the rule for them, so this one list is all.
		files: THROWN_DESCRIPTION_SVELTE_SCOPE,
		rules: {
			'no-restricted-syntax': ['error', ...THROWN_DESCRIPTION_GUARD],
		},
	},
	{
		files: LINK_DEADLINE_SCOPE,
		rules: {
			'no-restricted-syntax': ['error', ...CADRE_PEER_WRITE_GUARD, ...PHONE_RUNTIME_GUARD, ...THROWN_DESCRIPTION_GUARD, ...LINK_DEADLINE_GUARD, ...MATH_RANDOM_GUARD, ...TOKEN_IN_LOG_GUARD],
		},
	},
	{
		// The exemptions (flat config: a later entry wins, so these must follow the rules).
		// The destination itself — these ARE the wrapped writers. It is cadre-core source, so
		// only the CadrePeer selectors come off; the phone-runtime, thrown-value and deadline ones stay.
		files: ['packages/cadre-core/src/control-database.ts'],
		rules: {
			'no-restricted-syntax': ['error', ...PHONE_RUNTIME_GUARD, ...THROWN_DESCRIPTION_GUARD, ...LINK_DEADLINE_GUARD, ...MATH_RANDOM_GUARD, ...TOKEN_IN_LOG_GUARD],
		},
	},
	{
		// The integration suite keeps every other guard and loses only MATH_RANDOM_GUARD; this
		// restates what PHONE_RUNTIME_SCOPE and THROWN_DESCRIPTION_SCOPE give it.
		files: MATH_RANDOM_EXEMPT,
		rules: {
			'no-restricted-syntax': ['error', ...CADRE_PEER_WRITE_GUARD, ...PHONE_RUNTIME_GUARD, ...THROWN_DESCRIPTION_GUARD],
		},
	},
	{
		files: [
			// Constraint fixtures: all drive raw SQL at a bare Quereus database on purpose,
			// to test the schema's authorization/revocation CHECKs. No membership snapshot
			// exists in any — there is no ControlDatabase in the picture at all.
			'packages/cadre-core/test/control-authorization-domain-separation.spec.ts',
			'packages/cadre-core/test/control-revocation-replay.spec.ts',
			'packages/cadre-core/test/control-revocation-reap.spec.ts',
			// Presents a voucher signed for ANOTHER party, which insertCadrePeer cannot do (it
			// builds the message for its own party and mints the stamp internally).
			'packages/cadre-core/test/control-party-binding.spec.ts',
		],
		rules: {
			'no-restricted-syntax': 'off',
		},
	},
	// ---- Type-aware rules (node/library src only) ----
	// `no-floating-promises` needs type information. Scope it to package `src/` trees
	// whose tsconfig.json resolves cleanly under NodeNext; the bundler/expo apps
	// (reference-app-web, reference-app-rn, cadre-host/ui) are intentionally excluded
	// to keep the type-aware pass fast and resolvable — see handoff for the deferral.
	{
		files: [
			'packages/cadre-core/src/**/*.ts',
			'packages/cadre-client/src/**/*.ts',
			'packages/cadre-cli/src/**/*.ts',
			'packages/cadre-host/src/**/*.ts',
			'packages/cadre-provider/src/**/*.ts',
			'packages/config-check/src/**/*.ts',
			'packages/quereus-plugin-sereus/src/**/*.ts',
			'packages/integration-tests/src/**/*.ts',
		],
		// NOTE: the repo-root `test-harness/` and the packages' `test/` trees are
		// outside this pass — neither is covered by a `tsconfig.json` the project
		// service can find (the packages' include only `src`, and test-harness has
		// no tsconfig at all; `tsconfig.typecheck.json` is not what the service
		// picks up). test-harness's only promises are awaited inside
		// `describeChatSchemaCopy` (`chat-simple-schema.ts`), which exports nothing
		// async, so no caller can leave one floating. If test infrastructure starts
		// exporting a promise a spec must await, give test-harness its own
		// `tsconfig.json` and add both globs here.
		languageOptions: {
			parserOptions: {
				projectService: true,
				tsconfigRootDir: import.meta.dirname,
			},
		},
		rules: {
			'@typescript-eslint/no-floating-promises': 'error',
		},
	},

	// ---- Svelte UIs (reference-app-web, cadre-host/ui) ----
	...svelte.configs.recommended,
	{
		// `.svelte` components plus svelte 5 rune modules (`.svelte.ts`/`.svelte.js`):
		// hand the svelte parser the TS parser so `<script lang="ts">` and typed rune
		// modules parse (no type-aware info — keeps the svelte pass fast).
		files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
		languageOptions: {
			parserOptions: {
				parser: tseslint.parser,
			},
		},
		rules: {
			// {@html ...} XSS guard — enforced. The sole deliberate use (QrCode.svelte,
			// rendering a locally-generated QR SVG) carries a scoped eslint-disable + rationale.
			'svelte/no-at-html-tags': 'error',
			// Plain Set/Date/Map inside .svelte.ts rune modules — a svelte-5 reactivity
			// correctness lint. Enforced; the existing sites were all transient/replace-only
			// false positives (local dedup sets, transient Dates serialized to strings) and
			// carry scoped eslint-disable + rationale. Genuine in-place-mutation state must
			// use SvelteSet/SvelteDate/SvelteMap from svelte/reactivity.
			'svelte/prefer-svelte-reactivity': 'error',
		},
	},

	// ---- JS/CJS/MJS tooling (configs, polyfills, sidecar) ----
	// typescript-eslint's recommended rules apply to all files, not just TS; on the
	// repo's CommonJS tooling that misfires. Turn off the ESM/require rule there and
	// honor the `_`-prefix convention for unused vars.
	{
		files: ['**/*.{js,cjs,mjs}'],
		rules: {
			'@typescript-eslint/no-require-imports': 'off',
			'@typescript-eslint/no-unused-vars': ['error', {
				argsIgnorePattern: '^_',
				varsIgnorePattern: '^_',
				caughtErrorsIgnorePattern: '^_',
			}],
		},
	},

	// ---- eslint-10 recommended additions ----
	// These are NOT AGENTS.md rules; they ship as `error` in eslint 10's recommended
	// set. Their pre-existing backlog has been burned down (lint-cleanup-mechanical),
	// so they are enforced as `error`.
	{
		rules: {
			'preserve-caught-error': 'error',  // throw new Error(...) must forward { cause }
			'no-useless-assignment': 'error',
			// Enforced; the one deliberate control-char guard (npm spawn-arg validation
			// in update/apply.ts) carries a scoped eslint-disable with a rationale.
			'no-control-regex': 'error',
			// Can false-positive on `let x!; beforeEach(() => x = …)` test lifecycles —
			// none exist today; if one appears, use a scoped disable rather than `const`.
			'prefer-const': 'error',
		},
	},

	// ---- Playwright e2e fixtures use empty destructuring (`async ({}, info) => …`) ----
	{
		files: ['**/e2e/**/*.ts', '**/*.spec.ts', '**/*.test.ts'],
		rules: {
			'no-empty-pattern': 'off',
		},
	},
);
