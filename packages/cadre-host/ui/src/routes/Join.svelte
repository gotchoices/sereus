<script lang="ts">
	import { onMount, untrack } from 'svelte';

	import {
		appState,
		joinCadre,
		refreshHostedNodes,
		removeHostedNode,
		reportError,
		retryHostedNode,
		type HostedNodeView,
		type NodeReachability,
	} from '../lib/state.svelte.js';
	import {
		canRetryInvitation,
		inAppLine,
		isPending,
		isWaiting,
		looksLikeClaimCode,
		stateLine,
		STATUS_BADGE,
		UNREACHABLE_HINT,
	} from '../lib/hosted-nodes.js';
	import { nodeShortId } from '../lib/format.js';
	import { hrefFor } from '../lib/router.js';

	import ClaimCode from '../components/ClaimCode.svelte';
	import ConfirmDialog from '../components/ConfirmDialog.svelte';
	import NodeReachabilityCard from '../components/NodeReachabilityCard.svelte';

	const app = appState();

	let joining = $state(false);
	let joiningByInvitation = $state(false);
	let invitation = $state('');
	let cancelling: string[] = $state([]);
	let retrying: string[] = $state([]);
	/** A failed node whose removal waits for the user to confirm: it deletes the node's identity. */
	let confirmingRemove: HostedNodeView | null = $state(null);
	const pastedClaimCode = $derived(looksLikeClaimCode(invitation));
	/**
	 * Every node this page has shown since it opened. A node waiting to be claimed or
	 * redeeming an invitation is added as it appears, and stays after it joins (or fails)
	 * so its line can step on here. A reload starts again from the pending ones.
	 */
	let followed: string[] = $state([]);

	const shown = $derived(
		app.hostedNodes.list
			.filter((n) => followed.includes(n.id))
			.sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
	);

	onMount(() => {
		void refreshHostedNodes();
	});

	$effect(() => {
		const pending = app.hostedNodes.list.filter((n) => isPending(n)).map((n) => n.id);
		untrack(() => follow(pending));
	});

	function follow(ids: string[]): void {
		const added = ids.filter((id) => !followed.includes(id));
		if (added.length > 0) followed = [...followed, ...added];
	}

	async function join(): Promise<void> {
		joining = true;
		try {
			const node = await joinCadre();
			follow([node.id]);
		} catch (err) {
			reportError('Join', err);
		} finally {
			joining = false;
		}
	}

	/** Join with the pasted invitation; the text is cleared once the node has started, since it carries a credential. */
	async function joinByInvitation(): Promise<void> {
		if (pastedClaimCode) return;
		joiningByInvitation = true;
		try {
			const node = await joinCadre(invitation.trim());
			invitation = '';
			follow([node.id]);
		} catch (err) {
			reportError('Join by invitation', err);
		} finally {
			joiningByInvitation = false;
		}
	}

	async function cancel(node: HostedNodeView): Promise<void> {
		cancelling = [...cancelling, node.id];
		try {
			await removeHostedNode(node.id);
		} catch (err) {
			reportError('Cancel', err);
		} finally {
			cancelling = cancelling.filter((id) => id !== node.id);
		}
	}

	async function retry(node: HostedNodeView): Promise<void> {
		retrying = [...retrying, node.id];
		try {
			await retryHostedNode(node.id);
		} catch (err) {
			reportError('Retry', err);
		} finally {
			retrying = retrying.filter((id) => id !== node.id);
		}
	}

	function reachabilityOf(id: string): NodeReachability | null {
		return app.connectivity?.nodes.find((n) => n.nodeId === id) ?? null;
	}
</script>

<section class="stack">
	<header>
		<h2>Add a node to a cadre</h2>
		<p class="muted">
			Run a node on this machine for someone's cadre, in one of two ways.
		</p>
	</header>

	<div class="card stack option">
		<div class="option-head">
			<h3>A node for a phone to claim</h3>
			<span class="badge info">recommended for a cadre's first always-on node</span>
		</div>
		<p class="muted small">
			This machine starts a new, empty node and shows its claim code. In the owner's app, add a
			machine and scan the code: the node joins their cadre. Anyone who scans the code claims the
			node, so show it only to the person it is for.
		</p>
		<div class="actions">
			<button class="primary" onclick={join} disabled={joining}>
				{joining ? 'Creating the node…' : 'Create a node for a phone to claim'}
			</button>
		</div>
	</div>

	<form class="card stack option invitation" onsubmit={(e) => { e.preventDefault(); void joinByInvitation(); }}>
		<h3><label for="invitation">Have an invitation from the cadre's owner?</label></h3>
		<p class="muted small">
			Paste the invitation the owner's app copied. The node redeems it at a member of the cadre this
			machine can reach, so it works once the cadre has an always-on node; for the cadre's first
			one, create a node for a phone to claim instead.
		</p>
		<textarea
			id="invitation"
			rows="3"
			spellcheck="false"
			autocomplete="off"
			aria-describedby={pastedClaimCode ? 'invitation-claim-code' : undefined}
			bind:value={invitation}
		></textarea>
		{#if pastedClaimCode}
			<p id="invitation-claim-code" class="warn small" role="alert">
				This is a node's claim code, not an invitation. Scan it from the phone that owns the cadre instead.
			</p>
		{/if}
		<div class="actions">
			<button type="submit" disabled={joiningByInvitation || invitation.trim() === '' || pastedClaimCode}>
				{joiningByInvitation ? 'Joining…' : 'Create a node and join with it'}
			</button>
		</div>
	</form>

	{#if app.hostedNodes.error}
		<p class="error">Couldn’t load hosted nodes: {app.hostedNodes.error}</p>
	{/if}

	{#each shown as node (node.id)}
		{@const reach = reachabilityOf(node.id)}
		<article class="card stack">
			<div class="node-head">
				<a href={hrefFor('node-detail', { id: node.id })} title={node.peerId ?? node.id}>
					<code>{node.peerId ? `Node ${nodeShortId(node.peerId)}` : node.id}</code>
				</a>
				<span class="badge {STATUS_BADGE[node.status].tone}">{STATUS_BADGE[node.status].text}</span>
			</div>
			<p class="state" class:error={node.status === 'error'} aria-live="polite">{stateLine(node)}</p>
			{#if inAppLine(node)}
				<p class="small">{inAppLine(node)}</p>
			{/if}

			{#if isWaiting(node)}
				<ClaimCode {node} />
				{#if reach && app.connectivity}
					<NodeReachabilityCard node={reach} connectivity={app.connectivity} />
				{/if}
				<div class="actions">
					<button disabled={cancelling.includes(node.id)} onclick={() => cancel(node)}>
						{cancelling.includes(node.id) ? 'Cancelling…' : 'Cancel'}
					</button>
				</div>
			{:else if isPending(node)}
				<div class="actions">
					<button disabled={cancelling.includes(node.id)} onclick={() => cancel(node)}>
						{cancelling.includes(node.id) ? 'Cancelling…' : 'Cancel'}
					</button>
				</div>
			{:else if canRetryInvitation(node)}
				<p class="small">{UNREACHABLE_HINT}</p>
				<div class="actions">
					<button disabled={cancelling.includes(node.id)} onclick={() => (confirmingRemove = node)}>
						{cancelling.includes(node.id) ? 'Removing…' : 'Remove'}
					</button>
					<button class="primary" disabled={retrying.includes(node.id)} onclick={() => retry(node)}>
						{retrying.includes(node.id) ? 'Retrying…' : 'Retry'}
					</button>
				</div>
			{:else}
				<a href={hrefFor('node-detail', { id: node.id })}>Open this node's page →</a>
			{/if}
		</article>
	{:else}
		{#if app.hostedNodes.loaded}
			<p class="muted">No node is waiting to be claimed or joining a cadre.</p>
		{:else if !app.hostedNodes.error}
			<p class="muted">Loading…</p>
		{/if}
	{/each}
</section>

{#if confirmingRemove}
	{@const target = confirmingRemove}
	<ConfirmDialog
		open
		title="Remove this node"
		message={`Remove ${target.peerId ? `node ${nodeShortId(target.peerId)}` : target.id}? This stops the node and deletes its data and identity on this machine.`}
		confirmLabel="Remove"
		danger
		onConfirm={async () => { confirmingRemove = null; await cancel(target); }}
		onCancel={() => (confirmingRemove = null)}
	/>
{/if}

<style>
	.option h3 { margin: 0; font-size: 1rem; }
	.option h3 label { font: inherit; color: inherit; }
	.option-head { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
	.option p { margin: 0; }
	.warn { color: var(--color-warn); font-weight: 500; }
	.invitation textarea {
		width: 100%;
		box-sizing: border-box;
		font-family: var(--font-mono);
		font-size: 0.85rem;
		word-break: break-all;
	}
	.node-head { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
	.node-head code { word-break: break-all; }
	.state { margin: 0; font-weight: 500; }
	.small { font-size: 0.85rem; margin: 0; }
	.actions { display: flex; justify-content: flex-end; gap: 0.5rem; flex-wrap: wrap; }
	.error { color: var(--color-danger); }
</style>
