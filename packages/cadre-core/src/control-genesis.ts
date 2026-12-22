import type { IBlock } from '@optimystic/db-core';
import type { IRawStorage } from '@optimystic/db-p2p';

/** What the check reads of this machine's own block storage. It writes nothing and asks no other machine. */
export type GenesisStorage = Pick<IRawStorage, 'getMetadata' | 'getMaterializedBlock'>;

/** The two blocks a collection starts with beside its header, named by the header. */
interface CollectionHeader extends IBlock {
	/** The first block of the collection's log, which stays its first. */
	readonly headId?: string;
	/** The root of its tree. */
	readonly rootId?: string;
}

/**
 * Whether this machine's own storage holds the blocks the control database was founded with: the empty
 * collections `ControlDatabase.commitEmptyControlCollections` commits before the party has a second
 * machine. Until the catch-up push lands on a new machine the founder alone holds them. The machine
 * reads them through the founder all the same, so only its own storage shows that it could not write.
 *
 * Every later block of the control database is committed to a cohort, and is not asked about.
 */
export class ControlGenesisHoldings {
	/** The collections not seen whole here yet. Storage gives up no block, so one seen whole stays so. */
	private readonly unseen: Set<string>;

	constructor(private readonly storage: GenesisStorage, private readonly collectionIds: readonly string[]) {
		this.unseen = new Set(collectionIds);
	}

	/**
	 * The ids of those blocks, for asking another machine whether it holds them, or undefined while this
	 * machine does not hold them all and so cannot name them.
	 */
	async blockIds(): Promise<string[] | undefined> {
		const starts = await Promise.all(this.collectionIds.map((collectionId) => this.startOf(collectionId)));
		return starts.every((start) => start !== undefined) ? [...new Set(starts.flat())] : undefined;
	}

	async holdsAll(): Promise<boolean> {
		await Promise.all([...this.unseen].map(async (collectionId) => {
			if (await this.startOf(collectionId)) {
				this.unseen.delete(collectionId);
			}
		}));
		return this.unseen.size === 0;
	}

	/**
	 * The ids of the three blocks, if this machine holds them all. A collection's header is the block of
	 * the collection's own id.
	 *
	 * NOTE: once a tree has grown past one block its root is a later block. That one may be missing on a
	 * machine of a cadre with more machines than a control block has copies (16), which would then never
	 * read as holding the start. If a cadre gets that large, ask about the root only while it is a leaf.
	 */
	private async startOf(collectionId: string): Promise<string[] | undefined> {
		const latest = (await this.storage.getMetadata(collectionId))?.latest;
		const header = latest && await this.storage.getMaterializedBlock(collectionId, latest.actionId) as CollectionHeader | undefined;
		if (!header?.headId || !header.rootId) {
			return undefined;
		}
		const named = [header.headId, header.rootId];
		const metadata = await Promise.all(named.map((blockId) => this.storage.getMetadata(blockId)));
		return metadata.every((block) => block?.latest !== undefined) ? [collectionId, ...named] : undefined;
	}
}
