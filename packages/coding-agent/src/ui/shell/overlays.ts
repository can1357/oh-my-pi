/**
 * The overlay stack: pickers, dialogs, sheets and toasts in the layer region.
 *
 * Opening an overlay moves keyboard focus into it (unless it opts out);
 * closing it gives focus back to whatever held it before, if that node is
 * still mounted, else to the shell's default focus (the composer). An overlay
 * opened from the default focus gives it back to the default focus as it is at
 * close: a dialog may have taken the composer's place in the meantime.
 */
import { type Accessor, createRoot, type JSXNode, structuralEffect, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import { mountNode, type ViewEntry, ViewList } from "./views";

/** Options of {@link Overlays.open}. */
export interface OverlayOptions {
	/**
	 * Take keyboard focus: the overlay (default), a node inside it, or none (toasts).
	 * A selector follows replacements of its focused target without taking focus from another view.
	 */
	readonly focus?: boolean | ((root: UiNode) => UiNode);
	/**
	 * Mouse reporting while this screen is on top; omitted overlays inherit the underlying setting.
	 * Read-only text screens that take no pointer input pass `off`: the terminal then selects
	 * their text itself (fullscreen mode's drag tracking would swallow the drag) and its
	 * alternate-scroll wheel arrives as arrow keys.
	 */
	readonly mouse?: MouseTracking;
	/**
	 * A prompt for the composer's place that opens while this overlay holds the keys under a
	 * full-screen view shows above it and takes them, instead of waiting out of sight: the overlay's
	 * own code may be waiting on that prompt (an extension's `ctx.ui.custom` view).
	 */
	readonly raisePrompts?: boolean;
	/** Runs once when the overlay closes, however it closes. */
	readonly onClose?: () => void;
}

/** An open overlay. */
export interface OverlayHandle {
	readonly node: UiNode;
	readonly closed: boolean;
	/** Close it (idempotent). */
	close(): void;
}

/** The focus operations the stack needs from the surface. */
export interface FocusHost {
	readonly focused: Accessor<UiNode | null>;
	focus(node: UiNode | null): void;
	/** Where focus goes when the node that held it is gone, or when an overlay opened from there closes. */
	fallback(): UiNode | null;
}

interface OverlayEntry extends ViewEntry {
	readonly mouse: MouseTracking | undefined;
	readonly raisePrompts: boolean;
	readonly handle: OverlayHandle;
}

/** See the module docs. */
export class Overlays {
	readonly #list = new ViewList<OverlayEntry>();
	readonly #focus: FocusHost;

	/** The layer region's nodes, bottom to top (reactive). */
	readonly nodes: Accessor<readonly UiNode[]> = this.#list.nodes;

	/** Mouse reporting requested by the foremost screen with an override (reactive). */
	readonly mouse: Accessor<MouseTracking | undefined> = () =>
		this.#list.entries().findLast(entry => entry.mouse !== undefined)?.mouse;

	/** Whether any overlay is open (reactive). */
	readonly open: Accessor<boolean> = () => this.#list.entries().length > 0;

	constructor(focus: FocusHost) {
		this.#focus = focus;
	}

	/** Mount an overlay on top; `factory` must build exactly one node. */
	show(factory: () => JSXNode, options?: OverlayOptions): OverlayHandle {
		const view = mountNode(factory, "An overlay");
		const previous = this.#focus.focused();
		const fromHome = previous === this.#focus.fallback();
		// The overlay `previous` sits in: a node it did not build (an extension's view) outlives it.
		const owner = previous && this.#list.peek().findLast(({ node }) => previous === node || within(previous, node));
		let closed = false;
		let stopFocus: (() => void) | undefined;
		const handle: OverlayHandle = {
			node: view.node,
			get closed() {
				return closed;
			},
			close: () => {
				if (closed) return;
				closed = true;
				const holder = this.#focus.focused();
				const held = holder !== null && (holder === view.node || within(holder, view.node));
				stopFocus?.();
				this.#list.remove(entry);
				const back = !fromHome && previous && !previous.disposed && (!owner || this.#list.peek().includes(owner));
				if (held) this.#focus.focus(back ? previous : this.#focus.fallback());
				options?.onClose?.();
			},
		};
		const entry: OverlayEntry = {
			...view,
			handle,
			mouse: options?.mouse,
			raisePrompts: options?.raisePrompts === true,
		};
		this.#list.push(entry);
		const focus = options?.focus ?? true;
		if (focus === true) this.#focus.focus(view.node);
		else if (focus) {
			stopFocus = createRoot(dispose => {
				let target: UiNode | undefined;
				structuralEffect(() => {
					const next = focus(view.node);
					const holder = untrack(this.#focus.focused);
					if (!target || (target.disposed && holder === target)) this.#focus.focus(next);
					target = next;
				});
				return dispose;
			});
		}
		return handle;
	}

	/**
	 * Whether an open overlay holds keyboard focus while an open overlay that `hides` the screen under
	 * it is up: a prompt shown in the composer's place is then out of sight. Not reactive.
	 */
	holdsFocusOver(hides: (node: UiNode) => boolean): boolean {
		return untrack(() => {
			const holder = this.#focus.focused();
			const entries = this.#list.peek();
			return (
				holder !== null &&
				entries.some(({ node }) => holder === node || within(holder, node)) &&
				entries.some(({ node }) => hides(node))
			);
		});
	}

	/** Whether the overlay holding keyboard focus asked for {@link OverlayOptions.raisePrompts}. Not reactive. */
	raisesPrompts(): boolean {
		return untrack(() => {
			const holder = this.#focus.focused();
			if (holder === null) return false;
			return (
				this.#list.peek().findLast(({ node }) => holder === node || within(holder, node))?.raisePrompts === true
			);
		});
	}

	/** The topmost open overlay. */
	top(): OverlayHandle | undefined {
		return this.#list.peek().at(-1)?.handle;
	}

	/** Move open overlay `handle` to the top of the stack, as it is (focus untouched). */
	raise(handle: OverlayHandle): void {
		const entries = this.#list.peek();
		const entry = entries.find(candidate => candidate.handle === handle);
		if (!entry || entries.at(-1) === entry) return;
		this.#list.move(entry);
	}

	/** Close every overlay, topmost first. */
	closeAll(): void {
		for (const entry of this.#list.peek().toReversed()) entry.handle.close();
	}
}

/** Whether `node` is a descendant of `root` (a node inside an overlay's tree). */
export function within(node: UiNode, root: UiNode): boolean {
	const stack = [...root.children()];
	while (stack.length > 0) {
		const next = stack.pop()!;
		if (next === node) return true;
		stack.push(...next.children());
	}
	return false;
}
