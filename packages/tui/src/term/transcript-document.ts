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

/** One immutable layout of the transcript; {@link transcriptIndex} builds them incrementally. */
export class TranscriptDocument {
	readonly #entries: readonly TranscriptEntry[];
	#byNode: Map<UiNode, TranscriptEntry> | undefined;

	/** `entries` in transcript order (ascending `top`) spanning `rows` rows; `lines` paints a node's rows. */
	constructor(
		readonly lines: (node: UiNode) => readonly string[],
		entries: readonly TranscriptEntry[],
		readonly rows: number,
	) {
		this.#entries = entries;
	}

	entry(node: UiNode): TranscriptEntry | undefined {
		if (!this.#byNode) {
			this.#byNode = new Map();
			for (const entry of this.#entries) this.#byNode.set(entry.node, entry);
		}
		return this.#byNode.get(node);
	}

	at(row: number): TranscriptEntry | undefined {
		const entries = this.#entries;
		if (row < 0 || row >= this.rows) return undefined;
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

/** How much of the transcript a layout must cover, counted up from its tail. */
export interface TranscriptCoverage {
	/** At least this many rows (`Infinity`: the whole transcript). */
	readonly rows: number;
	/** Up to and including this node. */
	readonly through?: UiNode;
	/** Paint blocks above ahead of the layout until this `performance.now()` time. */
	readonly until?: number;
}

export interface TranscriptIndex {
	readonly width: number;
	/** Whether the layout covers the whole transcript. */
	readonly complete: boolean;
	/** The covered tail of the transcript, which {@link TranscriptEntry.index} points into. */
	readonly nodes: readonly UiNode[];
	/** The layout of the covered tail; all of the transcript unless {@link cover} bounded it. */
	read(): TranscriptDocument;
	/**
	 * Bound the layout to `coverage` and read it. Blocks measured before stay covered, so repeated calls
	 * extend it upwards. When the transcript is replaced, its new blocks above `coverage` wait for the
	 * next call instead of being painted at once.
	 */
	cover(coverage: TranscriptCoverage): TranscriptDocument;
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
		// The live layout; every `read` that changed it hands out a copy, so a painted snapshot never moves.
		const entries: TranscriptEntry[] = [];
		let rows = 0;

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
		/** The last {@link TranscriptIndex.cover}: it also bounds what a replaced transcript measures before the next. */
		let coverage: TranscriptCoverage = { rows: Number.POSITIVE_INFINITY };
		const extension = signal(0);
		let whole: readonly UiNode[] = [];
		/** Index in `whole` of the first covered node. */
		let start = 0;
		/** Index in `whole` of the first node painted ahead of the layout, which joins it in one step. */
		let painted = 0;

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

		/** The first node of `whole` the layout covers: from the tail up, those measured, painted or asked for. */
		const reach = (): number => {
			const anchor = coverage.through ? whole.indexOf(coverage.through) : -1;
			const through = anchor < 0 ? whole.length : anchor;
			let at = whole.length;
			for (let covered = 0; at > 0; at--) {
				const node = whole[at - 1]!;
				let slot = slots.get(node);
				if (!slot) {
					if (covered >= coverage.rows && at <= painted && at <= through) break;
					slot = createSlot(node, at - 1);
					slots.set(node, slot);
				}
				covered += slot.height();
			}
			return at;
		};

		const syncMain = computed(
			() => {
				const nodes = main();
				extension();
				if (nodes !== whole) {
					whole = nodes;
					painted = nodes.length;
				}
				start = untrack(reach);
				const next = start === 0 ? whole : whole.slice(start);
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
					while (entries.length > 0 && entries[entries.length - 1]!.index >= from) entries.pop();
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
						entries.push({ node, top, lead, index: i, size: count + lead });
						top += lead + count;
						above = node;
					}
					rows = top;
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
				return new TranscriptDocument(lines, entries.slice(), rows);
			},
			{ equals: false },
		);

		return {
			width,
			get complete() {
				syncMain();
				return start === 0;
			},
			get nodes() {
				syncMain();
				return prevNodes;
			},
			read,
			cover(wanted) {
				coverage = wanted;
				const doc = read();
				if (start === 0) return doc;
				if (doc.rows < wanted.rows || (wanted.through && !slots.has(wanted.through))) {
					extension.update(count => count + 1);
					syncMain();
				}
				const until = wanted.until ?? 0;
				painted = Math.min(painted, start);
				untrack(() => {
					while (painted > 0 && performance.now() < until) lines(whole[--painted]!);
				});
				// Each extension lays the whole tail out again: doubling it keeps their total cost linear.
				if (painted === 0 || start - painted >= whole.length - start) extension.update(count => count + 1);
				return read();
			},
			dispose,
		};
	});
}
