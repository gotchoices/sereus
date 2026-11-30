<!--
	Example (Svelte 5): beside an invitation the app has just minted: whether it is ready to hand
	out, the machines it names (each address a checkbox; the unchecked ones it could name too, a
	change re-encoding it through `invitations.rebootstrap`), and its QR code full screen on a click. Copy and adapt; it is not
	built or published. The QR code here comes from the `qrcode` package (`toDataURL`).
	Props as in the React Native example: `token` (encoded, after `invitations.withBootstrap`),
	`link` (the text shared), `strandId`, `newStrand` (the invitation founded the strand just now), `onRebootstrap(token)` (the
	person changed its addresses: the app rebuilds the link from the new token and keeps it).
-->
<script lang="ts">
	import QRCode from 'qrcode';
	import { invitationReadinessStore, type InvitationText } from '@serfab/cadre-client';
	import type { CadreClient } from '@serfab/cadre-client/sereus';

	const { client, token, link, strandId, newStrand, onRebootstrap }:
		{ client: CadreClient; token: string; link: string; strandId: string; newStrand: boolean; onRebootstrap(token: string): void } = $props();

	const readiness = $derived(invitationReadinessStore(client, strandId, { newStrand }));
	let details = $state<InvitationText | null>(null);
	let open = $state(false);
	let full = $state(false);
	let qr = $state('');

	$effect(() => { void QRCode.toDataURL(link, { margin: 2, width: 720 }).then(url => { qr = url; }); });
	$effect(() => {
		if (!open) return;
		void client.invitations.describe(token, link).then(r => { if (r.ok) details = r.value; });
	});

	async function toggle(addr: string, include: boolean) {
		if (!details) return;
		const now = details.addresses.map(a => a.addr);
		const next = include ? [...now, addr] : now.filter(a => a !== addr);
		if (next.length === 0) return;
		const r = await client.invitations.rebootstrap(token, next);
		if (r.ok) onRebootstrap(r.value);
	}

	const READINESS = {
		ready: 'Ready to hand out: your machine can answer even while this device sleeps.',
		waiting: 'Getting ready to hand out… your machine is taking a copy of the conversation.',
		'no-cadron': 'Only this device can answer it: keep the app open until they join, or add a machine that stays on.',
	} as const;
</script>

{#if qr}
	<button class="qr" onclick={() => { full = true; }} aria-label="Enlarge the QR code"><img src={qr} alt="Invitation QR code" width="180" /></button>
{/if}
<p class:ready={$readiness === 'ready'}>{READINESS[$readiness]}</p>

<button class="link" onclick={() => { open = !open; }}>{open ? 'Hide the details' : "What's in this invitation"}</button>
{#if open && details}
	{#each details.cadrons as c (c.peerId)}
		<p><strong>{c.thisDevice ? 'This device' : c.label}</strong>
			<span class="muted">{c.thisDevice ? '' : c.yours === false ? 'Not one of your machines' : 'Your machine'}{c.presence ? ` · ${c.presence}` : ''}</span></p>
		{#each c.addresses as a (a.addr)}
			<label class:muted={!a.reachesAnywhere}>
				<input type="checkbox" checked={a.included} onchange={() => toggle(a.addr, !a.included)} />
				{a.kind ?? 'not usable by a phone'}{a.via === 'wss' ? ', secure' : ''} ·
				{a.via === 'relay' ? `through relay ${a.host}` : `${a.host}, port ${a.port ?? '?'}`}
			</label>
		{/each}
	{/each}
	<p class="muted">Expires {new Date(details.expiresAt).toLocaleString()} · link {details.linkLength} characters</p>
{/if}

{#if full}
	<button class="full" onclick={() => { full = false; }} aria-label="Close"><img src={qr} alt="Invitation QR code" /></button>
{/if}

<style>
	.qr, .link, .full { background: none; border: 0; padding: 0; cursor: pointer; }
	.link { color: #0066cc; }
	.ready { color: #2c8a3f; }
	.muted { color: #777; }
	label { display: block; }
	.full { position: fixed; inset: 0; background: #fff; display: grid; place-items: center; }
	.full img { width: min(90vw, 90vh); height: auto; }
</style>
