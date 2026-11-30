/**
 * An invitation in words: what a person sees when they ask what is in the link they are about to
 * hand out (or were handed). Pure: `/sereus` decodes the invitation, this describes it.
 *
 * Besides the addresses it names, it can say which machine each belongs to in the words the
 * person's cadre screen uses (name, status dot, whether it is theirs), and which other addresses
 * of theirs it could name instead, for a screen that lets the person change one invitation's list
 * (`InvitationsModel.rebootstrap`).
 */
import { addressComponents, addressKind, reachesAnywhere, suggestedName, type CadronAddressKind } from './address.js';
import { cadronPresence, shortPeerId, type CadreMachine, type CadronPresence } from './model.js';

export interface InvitationAddressText {
	/** The cadron's name the person gave it, else its host name, else its short peer id. */
	label: string;
	peerId: string;
	/** This device's own address rather than one of its cadrons'. */
	thisDevice: boolean;
	/** Null for an address no phone can dial (plain TCP, unparsable). */
	kind: CadronAddressKind | null;
	reachesAnywhere: boolean;
	/** The host a joiner dials: the cadron's own, or for a relayed address the relay's. */
	host: string;
	port: number | null;
	/** `ws`, `wss`, `tcp`, or `relay` for an address reached through a relay. */
	via: 'ws' | 'wss' | 'tcp' | 'relay';
	addr: string;
	/** The invitation names it; false for an address it could name instead (`others`). */
	included: boolean;
}

/** A machine an invitation names, or could: the addresses grouped by whose they are. */
export interface InvitationCadronText {
	peerId: string;
	/** As on each address: the person's name for it, else its host name, else its short peer id. */
	label: string;
	thisDevice: boolean;
	/**
	 * One of the person's own cadrons (on their cadron list and not untrusted), or this device.
	 * False: a machine that is not theirs, or one since removed. Null when the list was not given.
	 */
	yours: boolean | null;
	/** As on the cadre screen (`cadronPresence`); null when the machine is not on the list. */
	presence: CadronPresence | null;
	alwaysOn: boolean | null;
	/** The ones the invitation names first, in its order, then the ones it could. */
	addresses: InvitationAddressText[];
}

export interface InvitationText {
	expiresAt: string;
	/** Length of the text shared (the link), in characters. */
	linkLength: number;
	/** The smallest QR version (1–40) holding the link at error correction M, or null past 40. */
	qrVersion: number | null;
	/** The addresses it names, in its order. */
	addresses: InvitationAddressText[];
	/** The same, and the `others`, grouped by machine: the ones it names first, in its order. */
	cadrons: InvitationCadronText[];
	/** The person's cap on addresses per invitation, when known. */
	maxAddrs: number | null;
	/** Usable addresses of the person's cadrons (not this device) it leaves out. 0: it names all there are. */
	cadronAddrsLeftOut: number;
}

export interface DescribeOptions {
	/** The text actually shared (the link), for its length. */
	link: string;
	/** The person's own names for their cadrons. */
	names?: Record<string, string>;
	thisDevicePeerId?: string | null;
	/** The person's cadron list (`CadreStatus.machines`): whose each address is, and how each is. */
	machines?: readonly CadreMachine[];
	/** Other usable addresses it could name (`BootstrapPlan` entries and others), best first. */
	others?: readonly string[];
	maxAddrs?: number | null;
	now?: number;
}

/** QR byte-mode capacity at error correction level M, versions 1–40. */
const QR_CAPACITY_M = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666, 711, 779,
	857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911, 1989, 2099, 2213, 2331];

export function qrVersionFor(length: number): number | null {
	const i = QR_CAPACITY_M.findIndex(cap => cap >= length);
	return i < 0 ? null : i + 1;
}

/** The peer an address ends in (its last `/p2p/`), or '' when it names none or does not parse. */
export function destinationPeerId(addr: string): string {
	const peers = (addressComponents(addr) ?? []).filter(c => c.name === 'p2p');
	return peers[peers.length - 1]?.value ?? '';
}

function hostAndPort(addr: string): { host: string; port: number | null; via: InvitationAddressText['via'] } {
	const components = addressComponents(addr) ?? [];
	const relayed = components.some(c => c.name === 'p2p-circuit');
	const tcp = components.find(c => c.name === 'tcp');
	const port = tcp?.value ? Number(tcp.value) : NaN;
	const names = new Set(components.map(c => c.name));
	const via = relayed ? 'relay' : names.has('wss') || names.has('tls') ? 'wss' : names.has('ws') ? 'ws' : 'tcp';
	return { host: components[0]?.value ?? '', port: Number.isFinite(port) ? port : null, via };
}

export function describeInvitation(
	invitation: { expiration: Date | string; bootstrap: readonly string[] },
	opts: DescribeOptions,
): InvitationText {
	const names = opts.names ?? {};
	const machines = new Map((opts.machines ?? []).map(m => [m.peerId, m]));
	const included = new Set(invitation.bootstrap);
	const others = (opts.others ?? []).filter(addr => !included.has(addr));
	const all = [...invitation.bootstrap, ...others];
	// A machine's host name: from its list entry, else from the addresses here.
	const label = (peerId: string) => names[peerId]?.trim()
		|| suggestedName(machines.get(peerId) ?? { addresses: all.filter(a => destinationPeerId(a) === peerId) })
		|| shortPeerId(peerId);
	const isThisDevice = (peerId: string) => !!opts.thisDevicePeerId && peerId === opts.thisDevicePeerId;

	const text = (addr: string, inInvitation: boolean): InvitationAddressText => {
		const peerId = destinationPeerId(addr);
		const kind = addressKind(addr);
		return {
			label: label(peerId), peerId, thisDevice: isThisDevice(peerId), kind, reachesAnywhere: reachesAnywhere(kind),
			...hostAndPort(addr), addr, included: inInvitation,
		};
	};
	const addresses = invitation.bootstrap.map(addr => text(addr, true));
	const extra = others.map(addr => text(addr, false));

	const cadrons = new Map<string, InvitationCadronText>();
	for (const a of [...addresses, ...extra]) {
		let c = cadrons.get(a.peerId);
		if (!c) {
			const m = machines.get(a.peerId);
			c = {
				peerId: a.peerId, label: a.label, thisDevice: a.thisDevice,
				yours: a.thisDevice ? true : opts.machines ? !!m && m.trusted !== false : null,
				presence: m ? cadronPresence(m, opts.now) : null,
				alwaysOn: m?.alwaysOn ?? null,
				addresses: [],
			};
			cadrons.set(a.peerId, c);
		}
		c.addresses.push(a);
	}
	return {
		expiresAt: new Date(invitation.expiration).toISOString(),
		linkLength: opts.link.length,
		qrVersion: qrVersionFor(opts.link.length),
		addresses,
		cadrons: [...cadrons.values()],
		maxAddrs: opts.maxAddrs ?? null,
		cadronAddrsLeftOut: extra.filter(a => !a.thisDevice).length,
	};
}
