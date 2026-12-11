/**
 * Owned views: UI built on demand by controllers, outside any component.
 *
 * Every view runs in its own reactive root, so its effects, timers and nodes
 * live until the view is replaced or removed, never longer. {@link Slot}
 * holds at most one view (a dock row, a banner); {@link ViewList} holds an
 * ordered run of them (the transcript, the overlay stack).
 */
import { type Accessor, createRoot, type JSXNode, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";

/** Builds a view; runs once, inside the view's own root. */
export type ViewFactory = () => JSXNode;

/** A mounted view. */
export interface MountedView {
	readonly node: JSXNode;
	dispose(): void;
}

/** Run `factory` in a fresh root, outside any reactive tracking. */
export function mountView(factory: ViewFactory): MountedView {
	return untrack(() => createRoot(dispose => ({ node: factory(), dispose })));
}

/** A position that shows at most one view. */
export class Slot {
	readonly #current = signal<MountedView | undefined>(undefined);

	/** What the region draws here. */
	readonly view: Accessor<JSXNode> = () => this.#current()?.node;

	/** Whether a view is mounted (reactive). */
	readonly occupied: Accessor<boolean> = () => this.#current() !== undefined;

	/** Replace the view (disposing the old one); `undefined` empties the slot. */
	set(factory: ViewFactory | undefined): void {
		const previous = this.#current.peek();
		this.#current.set(factory ? mountView(factory) : undefined);
		previous?.dispose();
	}

	clear(): void {
		this.set(undefined);
	}
}

/** One entry of a {@link ViewList}: a single node and the root that owns it. */
export interface ViewEntry {
	readonly node: UiNode;
	readonly dispose: () => void;
}

/** Mount `factory`, which must build exactly one node (a block, an overlay). */
export function mountNode(factory: () => JSXNode, what: string): ViewEntry {
	const view = mountView(factory);
	const node = view.node;
	if (!isUiNode(node)) {
		view.dispose();
		throw new TypeError(`${what} must build exactly one node`);
	}
	return { node, dispose: view.dispose };
}

function isUiNode(value: JSXNode): value is UiNode {
	return typeof value === "object" && value !== null && !Array.isArray(value) && "kind" in value;
}

function disposeEntry(entry: ViewEntry): void {
	entry.dispose();
}

/**
 * An ordered run of owned single-node views.
 *
 * Every read hands out a list that never changes afterwards; the next change copies it first.
 * Changes between two reads (a transcript replay mounting thousands of blocks) edit one private
 * list in place, so a run of appends costs one copy, not one per append.
 */
export class ViewList<T extends ViewEntry = ViewEntry> {
	#list: T[] = [];
	/** `#list` was handed out: the next change copies it. */
	#shared = false;
	readonly #version = signal(0);

	/** Called on removal, not on transfer via `take`; a staged list may borrow some of its entries. */
	constructor(private readonly release: (entry: T) => void = disposeEntry) {}

	/** Entries in order (reactive). */
	readonly entries: Accessor<readonly T[]> = () => {
		this.#version();
		return this.peek();
	};

	/** Their nodes, as a region draws them (reactive). */
	readonly nodes: Accessor<readonly UiNode[]> = () => {
		this.#version();
		return this.#list.map(entry => entry.node);
	};

	get length(): number {
		return this.#list.length;
	}

	/** Read one entry without publishing a snapshot of the whole list. */
	at(index: number): T | undefined {
		return this.#list.at(index);
	}

	/** Snapshot without subscribing. */
	peek(): readonly T[] {
		this.#shared = true;
		return this.#list;
	}

	push(...entries: T[]): void {
		if (entries.length === 0) return;
		this.#writable().push(...entries);
		this.#changed();
	}

	/** Insert before `anchor`, or at the end when it is gone. */
	insertBefore(anchor: T, entry: T): void {
		const list = this.#writable();
		const index = list.indexOf(anchor);
		if (index < 0) list.push(entry);
		else list.splice(index, 0, entry);
		this.#changed();
	}

	/**
	 * Take `entry` out of the list without disposing it (its view stays live);
	 * false when it is not listed. A fold group stows its members this way:
	 * nothing draws a detached entry, and {@link insertAt} returns them.
	 */
	detach(entry: T): boolean {
		const index = this.#list.indexOf(entry);
		if (index < 0) return false;
		this.#writable().splice(index, 1);
		this.#changed();
		return true;
	}

	/** Insert at `index` (clamped into the list), before whatever holds it now. */
	insertAt(index: number, entry: T): void {
		const list = this.#writable();
		list.splice(Math.max(0, Math.min(index, list.length)), 0, entry);
		this.#changed();
	}

	/** Move listed `entry` to the end, keeping it mounted. */
	move(entry: T): void {
		const index = this.#list.indexOf(entry);
		if (index < 0) return;
		const list = this.#writable();
		list.splice(index, 1);
		list.push(entry);
		this.#changed();
	}

	/** Remove and release `entry`; false when it is not listed. */
	remove(entry: T): boolean {
		const index = this.#list.indexOf(entry);
		if (index < 0) return false;
		this.#writable().splice(index, 1);
		this.#changed();
		this.release(entry);
		return true;
	}

	/** Remove and dispose every entry `keep` rejects, in one write. */
	retain(keep: (entry: T) => boolean): void {
		const kept: T[] = [];
		const removed: T[] = [];
		for (const entry of this.#list) (keep(entry) ? kept : removed).push(entry);
		if (removed.length === 0) return;
		this.#replace(kept);
		for (const entry of removed) this.release(entry);
	}

	/** Remove and dispose every entry from `index` on; returns what was removed. */
	truncate(index: number): readonly T[] {
		if (index >= this.#list.length) return [];
		const removed = this.#list.slice(index);
		this.#replace(this.#list.slice(0, index));
		for (const entry of removed) this.release(entry);
		return removed;
	}

	clear(): void {
		this.truncate(0);
	}

	/** Empty the list without disposing anything; returns the entries, now the caller's. */
	take(): readonly T[] {
		const list = this.#list;
		this.#replace([]);
		return list;
	}

	/** `#list`, safe to edit: copied first when it was handed out. */
	#writable(): T[] {
		if (this.#shared) {
			this.#list = this.#list.slice();
			this.#shared = false;
		}
		return this.#list;
	}

	#replace(list: T[]): void {
		this.#list = list;
		this.#shared = false;
		this.#changed();
	}

	#changed(): void {
		this.#version.set(this.#version.peek() + 1);
	}
}
