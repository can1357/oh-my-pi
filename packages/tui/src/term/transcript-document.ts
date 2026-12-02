/** Cumulative row positions for the app-owned fullscreen transcript (separators belong to the block below). */
import type { UiNode } from "../node";
import { type Accessor, computed, createRoot, onCleanup, signal, untrack } from "../reactive";

export interface TranscriptEntry {
	readonly node: UiNode;
	readonly top: number;
	readonly lead: number;
	readonly index: number;
	readonly size: number;
}

interface DocumentState {
	readonly entries: TranscriptEntry[];
	readonly byNode: Map<UiNode, TranscriptEntry>;
	rows: number;
}

export class TranscriptDocument {
	readonly #state: DocumentState;

	constructor(
		nodes: readonly { node: UiNode; height: Accessor<number> }[],
		readonly lines: (node: UiNode) => readonly string[],
		separator: (above: UiNode, below: UiNode) => number,
		state?: DocumentState,
	) {
		if (state) {
			this.#state = state;
			return;
		}
		const entries: TranscriptEntry[] = [];
		const byNode = new Map<UiNode, TranscriptEntry>();
		let top = 0;
		let above: UiNode | undefined;
		for (let index = 0; index < nodes.length; index++) {
			const { node, height } = nodes[index]!;
			const count = height();
			if (!count) continue;
			const lead = above ? separator(above, node) : 0;
			const entry = { node, top, lead, index, size: count + lead };
			entries.push(entry);
			byNode.set(node, entry);
			top += lead + count;
			above = node;
		}
		this.#state = { entries, byNode, rows: top };
	}

	get rows(): number {
		return this.#state.rows;
	}

	entry(node: UiNode): TranscriptEntry | undefined {
		return this.#state.byNode.get(node);
	}

	at(row: number): TranscriptEntry | undefined {
		const entries = this.#state.entries;
		if (row < 0 || row >= this.#state.rows || entries.length === 0) return undefined;
		let lo = 0;
		let hi = entries.length;
		while (lo + 1 < hi) {
			const mid = (lo + hi) >>> 1;
			if (entries[mid]!.top <= row) lo = mid;
			else hi = mid;
		}
		return entries[lo];
	}

	line(row: number): string {
		const entry = this.at(row);
		return entry ? (this.lines(entry.node)[row - entry.top - entry.lead] ?? "") : "";
	}
}

export interface TranscriptIndex {
	readonly width: number;
	read(): TranscriptDocument;
	dispose(): void;
}

const CHUNK_SIZE = 64;

interface NodeSlot {
	readonly node: UiNode;
	index: number;
	lastHeight: number;
	lastAbove: UiNode | undefined;
	lastLead: number;
	readonly height: Accessor<number>;
	lead: Accessor<number>;
	resetLead(above: UiNode | undefined): void;
	dispose(): void;
}

interface ChunkNode {
	readonly check: Accessor<number>;
	readonly bump: () => void;
	readonly dispose: () => void;
	dirtyAt: number;
	rev: number;
}

/** Scrolling reads the same cached index. Content/style-only updates do not invalidate the height prefix. */
export function transcriptIndex(
	width: number,
	main: Accessor<readonly UiNode[]>,
	lines: (node: UiNode) => readonly string[],
	separator: (above: UiNode, below: UiNode) => number,
): TranscriptIndex {
	return createRoot(dispose => {
		const state: DocumentState = { entries: [], byNode: new Map(), rows: 0 };

		const slots = new Map<UiNode, NodeSlot>();
		const chunks: ChunkNode[] = [];
		onCleanup(() => {
			for (const chunk of chunks) chunk.dispose();
			chunks.length = 0;
			for (const slot of slots.values()) slot.dispose();
			slots.clear();
		});

		let prevNodes: readonly UiNode[] = [];
		let dirtyFrom = 0;

		const createSlot = (node: UiNode, index: number): NodeSlot =>
			createRoot(disposeSlot => {
				const height = computed(() => lines(node).length);
				const nonEmpty = computed(() => height() > 0);
				let leadDispose: (() => void) | undefined;
				const buildLead = (above: UiNode | undefined): Accessor<number> => {
					leadDispose?.();
					if (above === undefined) {
						leadDispose = undefined;
						return () => 0;
					}
					return createRoot(disposeLead => {
						leadDispose = disposeLead;
						return computed(() => (nonEmpty() ? separator(above, node) : 0));
					});
				};
				const slot: NodeSlot = {
					node,
					index,
					lastHeight: -1,
					lastAbove: undefined,
					lastLead: 0,
					height,
					lead: () => 0,
					resetLead(above) {
						slot.lastAbove = above;
						slot.lead = buildLead(above);
					},
					dispose() {
						leadDispose?.();
						leadDispose = undefined;
						disposeSlot();
					},
				};
				return slot;
			});

		const createChunk = (chunkIdx: number): ChunkNode =>
			createRoot(disposeChunk => {
				const resubSig = signal(0);
				const chunk: ChunkNode = {
					dirtyAt: Number.POSITIVE_INFINITY,
					rev: 0,
					bump: () => resubSig.set(resubSig.peek() + 1),
					dispose: disposeChunk,
					check: computed(() => {
						resubSig();
						const nodes = prevNodes;
						const start = chunkIdx * CHUNK_SIZE;
						const end = Math.min(nodes.length, start + CHUNK_SIZE);
						let changed = false;
						for (let i = start; i < end; i++) {
							const slot = slots.get(nodes[i]!)!;
							const h = slot.height();
							const l = slot.lead();
							if (h !== slot.lastHeight || l !== slot.lastLead) {
								if (i < chunk.dirtyAt) chunk.dirtyAt = i;
								changed = true;
							}
						}
						if (changed) chunk.rev++;
						return chunk.rev;
					}),
				};
				return chunk;
			});

		const syncMain = computed(
			() => {
				const next = main();
				const len = Math.min(prevNodes.length, next.length);
				let diffAt = 0;
				while (diffAt < len && prevNodes[diffAt] === next[diffAt]) diffAt++;

				if (diffAt < prevNodes.length || diffAt < next.length) {
					if (diffAt < prevNodes.length) {
						const keptTail = new Set<UiNode>();
						for (let i = diffAt; i < next.length; i++) keptTail.add(next[i]!);
						for (let i = diffAt; i < prevNodes.length; i++) {
							const old = prevNodes[i]!;
							if (!keptTail.has(old)) {
								const oldSlot = slots.get(old);
								if (oldSlot) {
									oldSlot.dispose();
									slots.delete(old);
								}
							}
						}
					}
					for (let i = diffAt; i < next.length; i++) {
						const node = next[i]!;
						let slot = slots.get(node);
						if (!slot) {
							slot = createSlot(node, i);
							slots.set(node, slot);
						} else {
							slot.index = i;
						}
					}
					prevNodes = next;
					const neededChunks = Math.ceil(next.length / CHUNK_SIZE);
					while (chunks.length > neededChunks) chunks.pop()!.dispose();
					while (chunks.length < neededChunks) chunks.push(createChunk(chunks.length));
					const firstAffectedChunk = Math.floor(diffAt / CHUNK_SIZE);
					for (let c = firstAffectedChunk; c < chunks.length; c++) chunks[c]!.bump();
					if (diffAt < dirtyFrom) dirtyFrom = diffAt;
				}
				return next;
			},
			{ equals: false },
		);

		const read = computed(
			() => {
				const nodes = syncMain();
				for (let c = 0; c < chunks.length; c++) {
					const chunk = chunks[c]!;
					chunk.check();
					if (chunk.dirtyAt < dirtyFrom) dirtyFrom = chunk.dirtyAt;
				}
				if (dirtyFrom < Number.POSITIVE_INFINITY) {
					const from = dirtyFrom;
					dirtyFrom = Number.POSITIVE_INFINITY;
					const firstAffectedChunk = Math.floor(from / CHUNK_SIZE);
					for (let c = firstAffectedChunk; c < chunks.length; c++) {
						chunks[c]!.dirtyAt = Number.POSITIVE_INFINITY;
					}
					const entries = state.entries;
					while (entries.length > 0 && entries[entries.length - 1]!.index >= from) {
						const removed = entries.pop()!;
						state.byNode.delete(removed.node);
					}
					const lastEntry = entries.length > 0 ? entries[entries.length - 1] : undefined;
					let top = lastEntry ? lastEntry.top + lastEntry.size : 0;
					let above = lastEntry?.node;
					let leadResetFrom = Number.POSITIVE_INFINITY;
					for (let i = from; i < nodes.length; i++) {
						const node = nodes[i]!;
						const slot = slots.get(node)!;
						const count = untrack(slot.height);
						slot.lastHeight = count;
						if (count === 0) {
							if (slot.lastAbove !== undefined) {
								slot.resetLead(undefined);
								if (i < leadResetFrom) leadResetFrom = i;
							}
							slot.lastLead = 0;
							continue;
						}
						if (slot.lastAbove !== above) {
							slot.resetLead(above);
							if (i < leadResetFrom) leadResetFrom = i;
						}
						const lead = untrack(slot.lead);
						slot.lastLead = lead;
						const entry: TranscriptEntry = { node, top, lead, index: i, size: count + lead };
						entries.push(entry);
						state.byNode.set(node, entry);
						top += lead + count;
						above = node;
					}
					state.rows = top;
					if (leadResetFrom < Number.POSITIVE_INFINITY) {
						const firstResetChunk = Math.floor(leadResetFrom / CHUNK_SIZE);
						for (let c = firstResetChunk; c < chunks.length; c++) {
							chunks[c]!.dispose();
							const rebuilt = createChunk(c);
							chunks[c] = rebuilt;
							rebuilt.check();
						}
					}
				}
				return new TranscriptDocument([], lines, separator, {
					entries: state.entries.slice(),
					byNode: new Map(state.byNode),
					rows: state.rows,
				});
			},
			{ equals: false },
		);

		return { width, read, dispose };
	});
}
