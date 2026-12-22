<script lang="ts">
	// The Cadre page's "Add an always-on node" card: an owner of this cadre claims a node that a
	// cadre-host machine (or `cadre init`) started, by pasting the node's code. The browser
	// counterpart of the phone app's `add-node-section.tsx`, without a camera.
	//
	// `decodeNodeClaimPayload` and `CadreNode.claimNode` are cadre-core's; this card only moves the
	// pasted text to them. The code holds the claim secret, so the card never logs it, clears the
	// field once the claim is through, and shows the node's peer id rather than the code.
	//
	// A browser limit shapes the wording: a page served over HTTPS can dial only `wss://` addresses
	// (docs/platforms/browser.md, "Transport and reachability"), so a code that carries plain
	// `ws://` addresses claims from a page on http://localhost and not from a deployed one. The
	// node's operator puts a `wss` address in the code by declaring a TLS proxy to cadre-host
	// (`cadre-host nat forward --ws-tls`), or with `cadre code --addr`.
	import { decodeNodeClaimPayload, type NodeClaimPayload } from '@serfab/cadre-core';
	import { getCadreNode } from './lib/cadre-web.js';
	import { refreshMachines } from './lib/machines.svelte.js';
	import { nodeState } from './lib/store.svelte.js';

	const node = nodeState();

	let code = $state('');
	let busy = $state(false);
	let added = $state<{ peerId: string; seconds: string; caughtUp: boolean; incomplete?: string } | null>(null);
	let problem = $state('');

	const securePage = typeof location !== 'undefined' && location.protocol === 'https:';

	/**
	 * Whether a page on HTTPS could dial at least one address in the code: a `wss` one, or
	 * `webrtc-direct`, which needs no certificate authority. A relayed address counts only when
	 * the relay itself is reached at `wss`, which the same pattern finds in its prefix.
	 */
	function dialableFromHere(payload: NodeClaimPayload): boolean {
		if (!securePage) return true;
		return payload.multiaddrs.some((a) => /\/(wss|tls\/ws)(\/|$)/.test(a) || a.includes('/webrtc-direct'));
	}

	function words(e: unknown): string {
		if (e instanceof Error) {
			const c = (e as { code?: unknown }).code;
			return c ? `${e.message} (${String(c)})` : e.message;
		}
		return String(e);
	}

	async function claim() {
		problem = '';
		added = null;
		const cadre = getCadreNode();
		if (!cadre) {
			problem = 'The node is not running.';
			return;
		}
		let payload: NodeClaimPayload;
		try {
			payload = decodeNodeClaimPayload(code.trim());
		} catch (e) {
			// The decoder's messages name the part that is wrong and never echo the claim secret.
			problem = `That is not a node code: ${words(e)}`;
			return;
		}
		if (!dialableFromHere(payload)) {
			problem = 'This code carries no wss:// address, and a page served over HTTPS can dial no other kind. Ask the node\'s operator for a code with a wss:// address.';
			return;
		}
		busy = true;
		const t0 = performance.now();
		try {
			const result = await cadre.claimNode(payload);
			added = {
				peerId: payload.peerId,
				seconds: ((performance.now() - t0) / 1000).toFixed(1),
				caughtUp: result.holdsControlDatabase === true,
				incomplete: result.incomplete,
			};
			code = '';
			void refreshMachines();
		} catch (e) {
			problem = words(e);
		} finally {
			busy = false;
		}
	}
</script>

<section class="card" data-testid="add-node">
	<h3>Add an always-on node</h3>
	<p class="hint">
		Paste the code a node shows when it is waiting to be claimed (<code>sereus-join:1.…</code>). This tab
		dials the node and proves it holds the code's secret, and the node joins this tab's cadre. Whoever uses
		a code first owns the node, so paste it nowhere else.
	</p>
	{#if securePage}
		<p class="hint">This page is served over HTTPS, so the code must carry a <code>wss://</code> address.</p>
	{/if}
	<textarea
		rows="3"
		bind:value={code}
		placeholder="sereus-join:1.…"
		autocomplete="off"
		spellcheck="false"
		data-testid="add-node-code"
	></textarea>
	<div class="buttons">
		<button
			onclick={() => void claim()}
			disabled={busy || code.trim() === '' || node.status !== 'running'}
			data-testid="btn-add-node"
		>
			{busy ? 'Adding the node…' : 'Add to this cadre'}
		</button>
	</div>
	{#if added}
		<p class="hint" data-testid="add-node-added">
			Node <code>{added.peerId}</code> added in {added.seconds} s.
			{added.caughtUp
				? 'It holds this cadre\'s control database.'
				: `It joined, and did not report holding this cadre's control database before the wait ended${added.incomplete ? ` (${added.incomplete})` : ''}.`}
		</p>
	{/if}
	{#if problem}
		<p class="hint warn" data-testid="add-node-problem">{problem}</p>
	{/if}
</section>

<style>
	.card {
		margin-top: 1.5rem;
		border: 1px solid #e3e5ea;
		border-radius: 0.5rem;
		background: #fafbfc;
		padding: 1rem 1.25rem;
	}

	h3 {
		margin: 0 0 0.5rem 0;
		font-size: 0.875rem;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: #4a4d54;
	}

	.hint {
		font-size: 0.8125rem;
		color: #6c6f76;
		margin: 0 0 0.5rem 0;
	}

	textarea {
		width: 100%;
		font-family: ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace;
		font-size: 0.85rem;
		padding: 0.375rem 0.5rem;
		border: 1px solid #d4d6db;
		border-radius: 0.25rem;
		resize: vertical;
	}

	button {
		padding: 0.5rem 1rem;
		font: inherit;
		font-weight: 500;
		border: 1px solid #d4d6db;
		border-radius: 0.375rem;
		background: white;
		cursor: pointer;
	}

	button:disabled {
		opacity: 0.6;
		cursor: not-allowed;
	}

	.buttons {
		display: flex;
		gap: 0.5rem;
		margin: 0.5rem 0;
		flex-wrap: wrap;
	}

	.hint.warn {
		color: #6b4d00;
		background: #fff6e0;
		border: 1px solid #f0d68a;
		border-radius: 0.375rem;
		padding: 0.5rem 0.625rem;
	}
</style>
