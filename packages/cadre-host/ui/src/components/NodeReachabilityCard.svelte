<script lang="ts">
	import type { Snippet } from 'svelte';

	import { ApiError } from '../lib/api.js';
	import {
		copyText,
		pushToast,
		refreshConnectivity,
		saveForward,
		type ManualForwardPatch,
		type NatStatusSnapshot,
		type NodeReachability,
	} from '../lib/state.svelte.js';
	import {
		forwardInstruction,
		manualPortText,
		parsePortField,
		routeLabel,
		strandRouteLabel,
		verdictTone,
		VERDICT_LABEL,
	} from '../lib/reachability.js';

	import CopyIcon from './icons/CopyIcon.svelte';

	interface Props {
		node: NodeReachability;
		connectivity: NatStatusSnapshot;
		/** Leads the verdict line, e.g. the node's id and label on the Connectivity page. */
		header?: Snippet;
	}

	const { node, connectivity, header }: Props = $props();

	/** One form's progress. Each form has its own, so saving one leaves the other's typing alone. */
	interface FormStatus {
		/** Set on the first keystroke so a status refresh does not overwrite what the user is typing. */
		edited: boolean;
		saving: boolean;
		error: string | null;
	}

	let tcpText = $state('');
	let wsText = $state('');
	const forwardForm: FormStatus = $state({ edited: false, saving: false, error: null });

	let wsTlsText = $state('');
	let strandTlsText = $state('');
	const tlsForm: FormStatus = $state({ edited: false, saving: false, error: null });

	const storedTcp = $derived(manualPortText(node.tcp));
	const storedWs = $derived(manualPortText(node.ws));
	const instruction = $derived(forwardInstruction(node, connectivity));
	const cgnatBlocked = $derived(connectivity.cgnatDetected && node.verdict === 'unreachable');
	const hasManual = $derived(storedTcp !== '' || storedWs !== '');
	// Blank for a field that is not shown, so Clear is offered only when this form can clear something.
	const storedWsTls = $derived((node.ws && node.wsTls) ?? '');
	const storedStrandTls = $derived(node.strandWsPortAssigned === null ? '' : (node.strandTls ?? ''));
	const hasTls = $derived(storedWsTls !== '' || storedStrandTls !== '');

	// Each form's fields follow the stored values (saved from another tab or the CLI) until edited.
	$effect(() => {
		const tcp = storedTcp;
		const ws = storedWs;
		if (forwardForm.edited) return;
		tcpText = tcp;
		wsText = ws;
	});
	$effect(() => {
		const ws = storedWsTls;
		const strand = storedStrandTls;
		if (tlsForm.edited) return;
		wsTlsText = ws;
		strandTlsText = strand;
	});

	function saveForwards(event: SubmitEvent): void {
		event.preventDefault();
		const tcp = parsePortField(tcpText);
		const ws = node.ws ? parsePortField(wsText) : null;
		if (tcp === undefined || ws === undefined) {
			forwardForm.error = 'Enter each port as a whole number from 1 to 65535, or leave it blank.';
			return;
		}
		void submit(forwardForm, forwardPatch(tcp, ws), 'Saved the forwarded ports');
	}

	function clearForwards(): void {
		void submit(forwardForm, forwardPatch(null, null), 'Cleared the forwarded ports');
	}

	/** A field not shown is left out, here and in `tlsPatch`, so a stored value is never cleared unseen. */
	function forwardPatch(tcp: number | null, ws: number | null): ManualForwardPatch {
		return { tcp, ...(node.ws && { ws }) };
	}

	function saveTls(event: SubmitEvent): void {
		event.preventDefault();
		void submit(tlsForm, tlsPatch(wsTlsText, strandTlsText), 'Saved the TLS proxy');
	}

	function clearTls(): void {
		void submit(tlsForm, tlsPatch('', ''), 'Cleared the TLS proxy');
	}

	/** Blank clears; anything else goes as typed for the server to judge. */
	function tlsPatch(ws: string, strand: string): ManualForwardPatch {
		return {
			...(node.ws && { wsTls: ws.trim() || null }),
			...(node.strandWsPortAssigned !== null && { strandTls: strand.trim() || null }),
		};
	}

	async function submit(form: FormStatus, patch: ManualForwardPatch, done: string): Promise<void> {
		form.saving = true;
		form.error = null;
		try {
			await saveForward(node.nodeId, patch);
			form.edited = false;
			pushToast('success', `${done} for ${node.nodeId}`);
		} catch (err) {
			reportSaveFailure(form, err);
		} finally {
			form.saving = false;
		}
	}

	function reportSaveFailure(form: FormStatus, err: unknown): void {
		if (err instanceof ApiError && err.code === 'unknown_node') {
			pushToast('error', `Node ${node.nodeId} is no longer running on this machine.`);
			void refreshConnectivity();
			return;
		}
		if (err instanceof ApiError && err.code === 'invalid_config') {
			form.error = err.message;
			return;
		}
		const code = err instanceof ApiError ? err.code : 'error';
		pushToast('error', `Save failed: ${(err as Error).message} (${code})`);
	}
</script>

<div class="reach stack">
	<div class="row">
		{@render header?.()}
		<span class="badge {verdictTone(node.verdict)}">{VERDICT_LABEL[node.verdict]}</span>
		{#if !node.running}<span class="badge">stopped</span>{/if}
	</div>

	<dl class="kv">
		<div><dt>TCP</dt><dd>{routeLabel(node.tcp)}</dd></div>
		<div><dt>WebSocket</dt><dd>{routeLabel(node.ws)}</dd></div>
		{#if node.wsTls}<div><dt>WebSocket TLS proxy</dt><dd>{node.wsTls}</dd></div>{/if}
		<div><dt>Strands</dt><dd>{strandRouteLabel(node)}</dd></div>
		{#if node.strandTls}<div><dt>Strands TLS proxy</dt><dd>{node.strandTls}</dd></div>{/if}
		<div>
			<dt>Public addresses</dt>
			<dd>
				{#if node.publicAddrs.length === 0}
					<span class="muted">none</span>
				{:else}
					<ul class="addrs">
						{#each node.publicAddrs as addr (addr)}
							<li>
								<code>{addr}</code>
								<button type="button" class="ghost" aria-label={`Copy ${addr}`} onclick={() => copyText(addr)}>
									<CopyIcon />
								</button>
							</li>
						{/each}
					</ul>
				{/if}
			</dd>
		</div>
	</dl>

	{#if node.reason}<p class="small">{node.reason}</p>{/if}
	{#if cgnatBlocked}
		<p class="small">cadre-host cannot reserve a relay for its nodes yet. If the carrier-grade NAT detection is wrong and you did forward ports, enter them below.</p>
	{/if}
	{#if instruction}<p class="small instruction">{instruction}</p>{/if}

	{#if node.verdict !== 'direct'}
	<details open={node.verdict === 'unreachable' || hasManual}>
		<summary>I forwarded these ports</summary>
		<form class="forward" onsubmit={saveForwards}>
			<div class="fields">
				<div>
					<label for={`fwd-tcp-${node.nodeId}`}>External TCP port (to {node.tcp.internalPort})</label>
					<input
						id={`fwd-tcp-${node.nodeId}`}
						type="text"
						inputmode="numeric"
						autocomplete="off"
						placeholder={String(node.tcp.internalPort)}
						bind:value={tcpText}
						oninput={() => (forwardForm.edited = true)}
					/>
				</div>
				{#if node.ws}
					<div>
						<label for={`fwd-ws-${node.nodeId}`}>External WebSocket port (to {node.ws.internalPort})</label>
						<input
							id={`fwd-ws-${node.nodeId}`}
							type="text"
							inputmode="numeric"
							autocomplete="off"
							placeholder={String(node.ws.internalPort)}
							bind:value={wsText}
							oninput={() => (forwardForm.edited = true)}
						/>
					</div>
				{/if}
			</div>
			{#if forwardForm.error}<p class="error small">{forwardForm.error}</p>{/if}
			<div class="actions">
				<button type="button" disabled={forwardForm.saving || !hasManual} onclick={clearForwards}>Clear</button>
				<button type="submit" class="primary" disabled={forwardForm.saving}>{forwardForm.saving ? 'Saving…' : 'Save'}</button>
			</div>
			<p class="muted small">
				A blank field means no forward for that port. If that changes where the node is reachable, the running node is told within a minute; it is not restarted.
			</p>
			<p class="muted small">
				These are the node's own two ports. The port its strands answer on is forwarded as part of the host-wide strand range, on the Connectivity page.
			</p>
		</form>
	</details>
	{/if}

	{#if node.ws || node.strandWsPortAssigned !== null}
	<details open={hasTls}>
		<summary>A TLS proxy answers for this node</summary>
		<form class="forward" onsubmit={saveTls}>
			<div class="fields">
				{#if node.ws}
					<div>
						<label for={`tls-ws-${node.nodeId}`}>Name and port for WebSocket (to {node.ws.internalPort})</label>
						<input
							id={`tls-ws-${node.nodeId}`}
							type="text"
							autocomplete="off"
							autocapitalize="off"
							spellcheck="false"
							placeholder="node.example.org:443"
							bind:value={wsTlsText}
							oninput={() => (tlsForm.edited = true)}
						/>
					</div>
				{/if}
				{#if node.strandWsPortAssigned !== null}
					<div>
						<label for={`tls-strand-${node.nodeId}`}>Name and port for strands (to {node.strandWsPortAssigned})</label>
						<input
							id={`tls-strand-${node.nodeId}`}
							type="text"
							autocomplete="off"
							autocapitalize="off"
							spellcheck="false"
							placeholder="node.example.org:443"
							bind:value={strandTlsText}
							oninput={() => (tlsForm.edited = true)}
						/>
					</div>
				{/if}
			</div>
			{#if tlsForm.error}<p class="error small">{tlsForm.error}</p>{/if}
			<div class="actions">
				<button type="button" disabled={tlsForm.saving || !hasTls} onclick={clearTls}>Clear</button>
				<button type="submit" class="primary" disabled={tlsForm.saving}>{tlsForm.saving ? 'Saving…' : 'Save'}</button>
			</div>
			<p class="muted small">
				A web page served over HTTPS can reach this node only through a proxy that ends TLS and passes WebSockets on. Enter the name and port the proxy answers on. Both fields may hold the same one when the proxy sends the path / to the WebSocket port and every other path to the strand port. A blank field means no proxy for that port.
			</p>
		</form>
	</details>
	{/if}
</div>

<style>
	.row { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
	.kv {
		margin: 0;
		display: grid;
		grid-template-columns: max-content 1fr;
		gap: var(--space-1) var(--space-3);
		font-size: 0.9rem;
	}
	.kv > div { display: contents; }
	.kv dt { color: var(--color-text-muted); }
	.kv dd { margin: 0; min-width: 0; }
	.addrs { list-style: none; margin: 0; padding: 0; }
	.addrs li { display: flex; align-items: center; gap: 0.25rem; }
	.addrs code { word-break: break-all; }
	.reach p { margin: 0; }
	.instruction { font-weight: 500; }
	summary { cursor: pointer; font-size: 0.9rem; font-weight: 500; }
	.forward { display: grid; gap: var(--space-2); margin-top: var(--space-2); }
	.fields { display: grid; gap: var(--space-2); grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr)); }
	.actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
	.small { font-size: 0.85rem; }
	.error { color: var(--color-danger); }
</style>
