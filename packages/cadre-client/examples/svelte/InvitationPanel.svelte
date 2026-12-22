<!--
	Example (Svelte 5): beside an invitation the app has just minted: whether it is ready to hand
	out, the machines it names (each address a checkbox; the unchecked ones it could name too, a
	change re-encoding it through `invitations.rebootstrap`), and its QR code full screen on a click. Copy and adapt; it is not
	built or published. The QR code here comes from the `qrcode` package (`toDataURL`).
	Props as in the React Native example: `token` (encoded, after `invitations.withBootstrap`),
	`link` (the text shared), `onRebootstrap(token)` (the person changed its addresses: the app
	rebuilds the link from the new token and keeps it).
-->
<script lang="ts">
	import QRCode from 'qrcode';
	import { invitationReadinessStore, type FormationReadinessGap, type InvitationReadiness, type InvitationText } from '@serfab/cadre-client';
	import type { CadreClient } from '@serfab/cadre-client/sereus';

	const { client, token, link, onRebootstrap }:
		{ client: CadreClient; token: string; link: string; onRebootstrap(token: string): void } = $props();

	const readiness = $derived(invitationReadinessStore(client, token));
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

	const READINESS: Record<InvitationReadiness['state'], string> = {
		ready: 'Ready to hand out: your machine can answer even while this device sleeps.',
		waiting: 'Not ready to hand out yet: no other machine of yours can let them in on its own.',
		'no-cadron': 'Only this device can answer it: keep the app open until they join, or add a machine that stays on.',
		spent: 'This invitation can no longer be used: it has expired, or it has been used up. Make a new one.',
	};

	// Each thing a machine can still be missing, as the step the person is waiting for. Phrased
	// without a subject: `missing` is the union over every machine the invitation names.
	const MISSING: Record<FormationReadinessGap, string> = {
		'invitation-record': 'being told about this invitation',
		'control-database': 'its own copy of your list of machines and conversations',
		'strand-record': 'being told about the conversation',
		'approval-key': 'being told which approval service may sign your guest in',
		'membership-key': 'a key for the conversation, to sign your guest in',
		'strand-runtime': 'running the conversation',
		'strand-database': 'its own copy of the conversation',
	};

	// Why it is not ready, when the machines said: a person waiting wants the reason, not a spinner.
	const detail = $derived($readiness.state !== 'waiting' ? null
		: $readiness.missing.length === 0 ? 'None of the machines it names has answered: one may be offline, or still starting.'
		: `Still needed on the machines it names: ${$readiness.missing.map(gap => MISSING[gap]).join('; ')}.`);
</script>

{#if qr}
	<button class="qr" onclick={() => { full = true; }} aria-label="Enlarge the QR code"><img src={qr} alt="Invitation QR code" width="180" /></button>
{/if}
<p class:ready={$readiness.state === 'ready'} class:spent={$readiness.state === 'spent'}>{READINESS[$readiness.state]}</p>
{#if detail}<p class="muted">{detail}</p>{/if}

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
	.spent { color: #b3261e; }
	.muted { color: #777; }
	label { display: block; }
	.full { position: fixed; inset: 0; background: #fff; display: grid; place-items: center; }
	.full img { width: min(90vw, 90vh); height: auto; }
</style>
