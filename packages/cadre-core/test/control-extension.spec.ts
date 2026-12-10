import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { CadreNode } from '../src/cadre-node.js';
import { buildAuthorizationMessage } from '../src/control-database.js';
import type { ControlDatabase } from '../src/control-database.js';
import { expectConstraintFailure, freshKeyPair, signAs, type KeyPair } from './control-constraint-helpers.js';

/**
 * `CadreControl.Extension` — the party's record that it has installed one private set of tables —
 * through the three writers `ControlDatabase` exposes for it.
 *
 * The table is `ValidationKey`'s shape: owner-signed row-bound insert, no update, a
 * `'remove'`-tagged delete that must retire the row's stamp in the same transaction. The
 * constraint-level coverage of that shape is not repeated here — `control-revocation-replay.spec.ts`
 * covers `RowIsGone` and `control-revocation-reap.spec.ts` the reap branch, both of which enumerate
 * the guarded tables, and `control-authorization-domain-separation.spec.ts` the digest tags. What is
 * pinned here is what sits on top of it: the writers' round trip, that a removal really files its
 * tombstone, and that the install approval cannot re-seat the removed row.
 *
 * The `read: 'failed'` arm of `queryExtensions` lives in `control-read-retry.spec.ts`, beside the
 * other unanswerable-read cases and the rig that produces one.
 */
describe('Extension writers (install record, owner-signed removal)', () => {
	let node: CadreNode;
	let db: ControlDatabase;
	let owner: KeyPair;

	const signMessage = (message: Uint8Array): string => signAs(owner, message);

	/** Lowercase letters only, so every id built from it is a valid extension id (`assertExtensionId`). */
	const rand = (): string => Array.from({ length: 6 }, () => String.fromCharCode(97 + Math.floor(Math.random() * 26))).join('');

	/** The exact bytes `Extension.AuthorizedInsert` verifies: ('add', party_id(), Id, InstalledVersion, StampId). */
	const addMessage = (id: string, installedVersion: number, stampId: string): Uint8Array =>
		buildAuthorizationMessage('CadreControl.Extension', 'add', node.partyId, [id, String(installedVersion), stampId]);

	/** The stamp on one stored row; the writers mint it, so a test that binds to it has to read it back. */
	async function storedStamp(id: string): Promise<string | null> {
		const row = await db.getDatabase().get('select StampId from CadreControl.Extension where Id = ?', [id]);
		return (row?.StampId as string | undefined) ?? null;
	}

	/** The installed versions `queryExtensions` reports, by id, asserting the read answered. */
	async function installed(): Promise<Map<string, number>> {
		const read = await db.queryExtensions();
		expect(read.read).toBe('answered');
		return new Map(read.extensions.map((extension) => [extension.id, extension.installedVersion]));
	}

	beforeAll(async () => {
		owner = freshKeyPair();
		node = new CadreNode({
			controlNetwork: { partyId: 'extension-writers-' + rand(), bootstrapNodes: [] },
			nodeClass: 'device',
		});
		await node.start();

		const controlDb = node.getControlDatabase();
		expect(controlDb).not.toBeNull();
		db = controlDb!;
		expect(await db.ensureOwnerKey(owner.publicKey)).toBe(true);
	}, 60_000);

	afterAll(async () => {
		await node?.stop();
	}, 30_000);

	it('insertExtension records an install that queryExtensions reads back, in id order', async () => {
		const later = 'zeta' + rand();
		const earlier = 'alpha' + rand();
		await db.insertExtension(later, 3, owner.publicKey, signMessage);
		await db.insertExtension(earlier, 1, owner.publicKey, signMessage);

		const read = await db.queryExtensions();
		expect(read.read).toBe('answered');
		expect(read.extensions).toEqual(expect.arrayContaining([
			{ id: earlier, installedVersion: 1 },
			{ id: later, installedVersion: 3 },
		]));
		const ids = read.extensions.map((extension) => extension.id);
		expect(ids, 'sorted by id whatever the storage order').toEqual([...ids].sort());
	});

	it('removeExtension deletes the row and retires its stamp into Revocation', async () => {
		const id = 'remove' + rand();
		await db.insertExtension(id, 2, owner.publicKey, signMessage);
		const stamp = await storedStamp(id);
		expect(stamp).not.toBeNull();

		expect(await db.removeExtension(id, owner.publicKey, signMessage)).toBe(true);
		expect([...(await installed()).keys()]).not.toContain(id);
		expect((await db.queryRevokedStamps('Extension')).has(stamp!), 'the tombstone committed with the delete').toBe(true);

		// The documented return: a removal of a row that is not there is a no-op, not a throw.
		expect(await db.removeExtension(id, owner.publicKey, signMessage)).toBe(false);
	});

	it('the install approval cannot re-seat a removed row (NotRevoked)', async () => {
		const id = 'replay' + rand();
		await db.insertExtension(id, 4, owner.publicKey, signMessage);
		const stamp = (await storedStamp(id))!;
		// What anyone holding the replicated row could reconstruct: the approval that seated it.
		const capturedSig = signMessage(addMessage(id, 4, stamp));
		expect(await db.removeExtension(id, owner.publicKey, signMessage)).toBe(true);

		await expectConstraintFailure(
			db.getDatabase().exec(
				`insert into CadreControl.Extension (Id, InstalledVersion, StampId)
				   with context OwnerKey = ?, Signature = ?
				   values (?, ?, ?)`,
				[owner.publicKey, capturedSig, id, 4, stamp],
			),
			'NotRevoked',
		);
		expect([...(await installed()).keys()]).not.toContain(id);
	});
});
