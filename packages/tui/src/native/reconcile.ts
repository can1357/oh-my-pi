/**
 * The native reconciler: a {@link Surface} → minimal TSP ops.
 *
 * Every described node keeps a record: its wire id, the props last sent and
 * the identities of the node's `props()`/`children()` last seen. One watcher
 * effect per record marks it dirty when anything it reads changes and flags
 * the path to the region, so a frame visits only dirty paths and skips
 * unchanged subtrees without walking them.
 *
 * - Ids come from keypaths: the structural parent's id, `/`, then the node's
 *   `key` or child index (`^` before it when hoisted). An id still in use
 *   (a deferred delete, a moved node) gets a `~n` suffix. A record keeps its
 *   id while its node lives, wherever it moves.
 * - Children match by node identity first; a node replacing a retired one
 *   at the key/index it was last placed at with the same kind takes over its
 *   record (`set` of what differs), whatever id the record was born with.
 *   Matched children that left the longest stable run are
 *   `move`d before their next sibling; new ones are `add`ed whole.
 *   Children kept in place at the front of a list are not walked again
 *   (a transcript growing at its end).
 * - `set` carries changed props only (`null` removes one). A primary-text
 *   kind's `text` travels as `text append` when it extends, else `replace`.
 * - Deletes are deferred to the end of the frame, so nodes moved out of a
 *   deleted subtree survive.
 * - `overlay` and `picker` nodes in `main`/`dock` are hoisted into `layer`
 *   (ahead of the layer region's own nodes, in document order).
 *   An overlay's anchor keypath is relative to its structural parent, not
 *   its wire parent; the terminal receives the target's actual wire id.
 * - A settled top-level `main` node gets `settle`; its subtree's live
 *   diff state and per-node watchers are dropped. It stays editable: one watcher
 *   over the whole block notices a later change, which describes just that
 *   block again (`del` + `add` under its id), then settles it again.
 * - `focus` follows the surface focus; `reveal`/`scroll` follow node fields
 *   (a plain reveal on add; a repeatable reveal or a scroll when `n` moves).
 * - `canvas` nodes become `rows` painted at the surface width.
 * - A `card`/`section` without a `head` prop names its child keyed `head`
 *   by wire id: the row that stays when it folds.
 * - A node's `term` prop (terminal-only look facts) is never sent.
 * - A streaming `md` sends its text without the table row still being
 *   written, its last open link/math span closed.
 */
import {
	TSP_TEXT_KINDS,
	type TspKind,
	type TspMarkdownProps,
	type TspNode,
	type TspOp,
	type TspOverlayAnchor,
	type TspOverlayProps,
	type TspPickerProps,
} from "@oh-my-pi/pi-wire";
import type { CanvasProps, UiNode } from "../node";
import type { NodeAnchor } from "../types";
import { type Accessor, computed, createRoot, effect, untrack } from "../reactive";
import { isSettled, type Surface } from "../surface";
import { nodeLinkSchemes, routedLinkSchemes } from "../term/painters/md";
import { holdPartialTableRow, speculativeStreamingSource } from "../text/markdown/stream";
import { visibleWidth } from "../text/width";
import { stringifyTspJson } from "./apc";
import type { NativeEnvironment } from "./connection";
import { normalizeIconProps } from "./icons";
import { estimateRows } from "./measure";

type Props = Readonly<Record<string, unknown>>;
/** An anchor naming a node by keypath: an overlay's, or a picker's caret anchor with its `query` range. */
type AnchorRef = Exclude<TspOverlayAnchor | NonNullable<TspPickerProps["anchor"]>, string> | NodeAnchor;

const TEXT_KINDS: ReadonlySet<string> = new Set(TSP_TEXT_KINDS);
const HOISTED_KINDS: Readonly<Record<string, true>> = { overlay: true, picker: true };

/** Whether `node` is drawn in `layer` wherever it is declared. A picker sized to the screen is its program's content and stays put. */
function hoists(node: UiNode): boolean {
	if (!HOISTED_KINDS[node.kind]) return false;
	return !(node.kind === "picker" && (node.props() as { size?: unknown }).size === "screen");
}

/**
 * Whether `node` draws nothing where it is declared: it hoists into `layer`, or so does every child it
 * has (a sheet's key-handling wrapper). The app frame asks it of a dialog in the composer's place.
 */
export function floats(node: UiNode): boolean {
	if (hoists(node)) return true;
	const children = node.children();
	return children.length > 0 && children.every(floats);
}
/** Kinds whose wire props name a child by its wire id (see `#wireProps`). */
const CHILD_REF_KINDS: Readonly<Record<string, true>> = { list: true, card: true, section: true, overlay: true };
/** The document's top-level regions, children of the surface's root. */
const REGION_IDS = ["main", "dock", "layer"] as const;
type RegionId = (typeof REGION_IDS)[number];

const NO_RECORDS: readonly Rec[] = Object.freeze([]);
const NO_HOISTS: readonly Hoist[] = Object.freeze([]);

/** Encode an op when the backend is ready to send it. */
export function stringifyTspOp(op: TspOp): string {
	return stringifyTspJson(op);
}

/** A described node has no prop to clear: `null` (the `set` spelling of "remove") is left out. */
function describedProps(props: Props): Props | undefined {
	let any = false;
	for (const name in props) {
		const value = props[name];
		if (value === null || value === undefined) {
			let sent: Record<string, unknown> | undefined;
			for (const k in props) if (props[k] !== null && props[k] !== undefined) (sent ??= {})[k] = props[k];
			return sent;
		}
		any = true;
	}
	return any ? props : undefined;
}

/** A record's wire node with `props` and `children`. */
function wireNode(rec: Rec, props: Props, children: TspNode[]): TspNode {
	const wire: Record<string, unknown> = { id: rec.id, k: rec.kind };
	const sent = describedProps(props);
	if (sent) wire.p = sent;
	if (children.length > 0) wire.c = children;
	return wire as TspNode;
}

/** Scroll steps sent for one change of a scroll request at most. */
const MAX_SCROLL_STEPS = 64;

/** An overlay found in `main`/`dock`, bound for `layer`. */
interface Hoist {
	readonly node: UiNode;
	readonly owner: Rec;
	readonly seg: string;
}

/** Settled wire props: immutable scalar props by reference, a fingerprint for nested data. */
type SettledProps = Props | number | bigint;

/** A child to place under a wire parent. */
interface Placement {
	readonly node: UiNode;
	/** Structural parent (the wire parent unless hoisted). */
	readonly owner: Rec;
	readonly seg: string;
	readonly hoisted: boolean;
}

interface Rec {
	readonly id: string;
	/**
	 * Where it was last placed: its structural parent's id, `/`, then its key or index (`^` before
	 * it when hoisted). Its `id` keeps where it was first placed; a node replacing it here takes it over.
	 */
	slot: string;
	/** The last segment of {@link slot} (see {@link slotSegment}), under {@link owner}. */
	slotSeg: string;
	/** Null for the three region records. */
	node: UiNode | null;
	readonly kind: TspKind;
	/** Structural parent: events bubble along it. */
	owner: Rec | null;
	/** Wire parent. */
	parent: Rec | null;
	/** Position in the wire parent's `kids`, -1 until first placed. */
	index: number;
	/** Whether `overlay`/`picker` descendants are hoisted (in `main`/`dock`, outside hoisted nodes). */
	readonly hoisting: boolean;
	kids: readonly Rec[];
	/** Hoisted descendants in document order (records under `main`/`dock`). */
	hoists: readonly Hoist[];
	/** Structural children: wire children and hoisted ones, in order. */
	structural: readonly (Rec | Hoist)[];
	/** Wire props last sent (null once settled). */
	props: Props | null;
	rawProps: unknown;
	rawChildren: readonly UiNode[] | null;
	revealN: number | undefined;
	scrollN: number;
	dirty: boolean;
	childDirty: boolean;
	/** The children marked dirty since the last visit, when they alone are to be visited (else all are scanned). */
	marked: Rec[] | undefined;
	settled: boolean;
	sent: SettledProps | undefined;
	/** Removed from its parent this frame and not placed again (yet). */
	detached: boolean;
	released: boolean;
	/** Frame in which the record was last placed (duplicate detection). */
	placed: number;
	canvas: Accessor<readonly string[]> | null;
	stop: (() => void) | null;
}

function propsHash(props: Props): number | bigint {
	return Bun.hash(stringifyTspJson(describedProps(props) ?? null));
}

/**
 * The record tree already holds every id, kind and child position. Keep the node's immutable
 * scalar props alongside them instead of rebuilding and serializing that tree just to settle it.
 * Snapshot nested values (e.g. canvas rows) rather than retaining potentially large mutable data.
 */
function settledProps(props: Props): SettledProps {
	for (const name in props) if (props[name] !== null && typeof props[name] === "object") return propsHash(props);
	return props;
}

function sameSentProps(a: SettledProps, b: SettledProps): boolean {
	if (a === b) return true;
	if (typeof a === "object" && typeof b === "object") {
		// A rebuild gives even identical props a new identity. Property order matters on the wire.
		const keys = Object.keys(a);
		let i = 0;
		for (const name in b) {
			if (keys[i] !== name || a[name] !== b[name]) {
				i = -1;
				break;
			}
			i++;
		}
		if (i === keys.length) return true;
	}
	// Null removal, non-finite numbers and lone surrogates can still encode identically.
	return (typeof a === "object" ? propsHash(a) : a) === (typeof b === "object" ? propsHash(b) : b);
}

/** Compare a republished block with its old records, whose root alone was reused in place. */
function sameDescription(sent: Rec["sent"], kids: readonly Rec[], rec: Rec): boolean {
	if (sent === undefined || rec.sent === undefined || kids.length !== rec.kids.length) return false;
	if (!sameSentProps(sent, rec.sent)) return false;
	for (let i = 0; i < kids.length; i++) {
		const a = kids[i]!;
		const b = rec.kids[i]!;
		if (a.id !== b.id && stringifyTspJson(a.id) !== stringifyTspJson(b.id)) return false;
		if (a.kind !== b.kind || !sameDescription(a.sent, a.kids, b)) return false;
	}
	return true;
}

/** The ops of one frame and the blobs they reference. */
export interface NativeFrame {
	readonly ops: TspOp[];
	readonly blobs: ReadonlySet<string>;
}

const SEGMENT_SPECIAL = /[%/~^]/;

function escapeSegment(segment: string): string {
	if (!SEGMENT_SPECIAL.test(segment)) return segment;
	return segment.replace(/[%/~^]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** A placement's keypath segment: its escaped key or index, `^` before it when hoisted. */
function slotSegment(placement: Placement): string {
	const seg = escapeSegment(placement.seg);
	return placement.hoisted ? `^${seg}` : seg;
}

/** Children marked dirty beyond this many are found by scanning every child instead. */
const MAX_MARKED = 16;

/** Index of each element of the longest increasing subsequence of `values` (-1 entries skipped). */
function longestIncreasing(values: readonly number[]): Set<number> {
	// Children kept in order (an append, an edit in place): every kept one stays put.
	let last = -1;
	let sorted = true;
	for (let i = 0; i < values.length && sorted; i++) {
		const value = values[i]!;
		if (value < 0) continue;
		if (value < last) sorted = false;
		last = value;
	}
	if (sorted) {
		const out = new Set<number>();
		for (let i = 0; i < values.length; i++) if (values[i]! >= 0) out.add(i);
		return out;
	}
	const tails: number[] = [];
	const prev: number[] = Array.from({ length: values.length }, () => -1);
	for (let i = 0; i < values.length; i++) {
		const value = values[i]!;
		if (value < 0) continue;
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (values[tails[mid]!]! < value) lo = mid + 1;
			else hi = mid;
		}
		if (lo > 0) prev[i] = tails[lo - 1]!;
		tails[lo] = i;
	}
	const out = new Set<number>();
	for (let i = tails.at(-1) ?? -1; i >= 0; i = prev[i]!) out.add(i);
	return out;
}

function collectPropNodeBlobs(value: unknown, out: Set<string>): void {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return;
	const node = value as { p?: unknown; c?: unknown };
	if (typeof node.p === "object" && node.p !== null && !Array.isArray(node.p)) {
		collectBlobs(node.p as Props, out);
	}
	if (Array.isArray(node.c)) {
		for (const child of node.c) collectPropNodeBlobs(child, out);
	}
}

/** Collect blob ids referenced by `props` (an image's `blob`, hovercards, editor decorations, picker/mark items). */
function collectBlobs(props: Props, out: Set<string>): void {
	for (const name in props) {
		const value = props[name];
		if (name === "blob" && typeof value === "string") out.add(value);
		else if (name === "hovercard") collectPropNodeBlobs(value, out);
		else if (Array.isArray(value)) {
			for (const item of value) {
				const entry = item as { blob?: unknown; mark?: { blob?: unknown } | null; hovercard?: unknown } | null;
				const blob = entry?.blob;
				if (typeof blob === "string") out.add(blob);
				const markBlob = entry?.mark?.blob;
				if (typeof markBlob === "string") out.add(markBlob);
				if (entry?.hovercard !== undefined) collectPropNodeBlobs(entry.hovercard, out);
			}
		}
	}
}

function sameHoists(a: readonly Hoist[], b: readonly Hoist[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i]!.node !== b[i]!.node || a[i]!.owner !== b[i]!.owner) return false;
	return true;
}

/** Below this many columns a centered sheet with tall content fills the pane instead of floating with margins. */
export const NARROW_SHEET_COLS = 100;
/** The share of the viewport's rows a sheet's content must reach to fill a narrow pane. */
const SHEET_FILL_FRACTION = 0.5;

/**
 * The first `editor`/`input` at or under `node`: the terminal's keyboard focus is a text field's
 * (it edits and selects there natively); any other focused node keeps the keys in the program.
 */
function firstField(node: UiNode, depth: number): UiNode | undefined {
	if (node.kind === "editor" || node.kind === "input") return node;
	if (depth > 64) return undefined;
	for (const child of node.children()) {
		const found = firstField(child, depth + 1);
		if (found) return found;
	}
	return undefined;
}

/** See the module docs. */
export class Reconciler {
	readonly #surface: Surface;
	/** The surface's wire id: the document root the regions hang off. */
	readonly #root: string;
	readonly #env: NativeEnvironment;
	readonly #onDirty: () => void;
	readonly #byNode = new Map<UiNode, Rec>();
	readonly #byId = new Map<string, Rec>();
	/** Overlays whose anchor depends on the placement of another record. */
	readonly #anchors = new Map<Rec, AnchorRef>();
	/** Ids the terminal holds (live records plus deletes not yet sent). */
	readonly #ids = new Set<string>();
	/** A retained transcript can still contain rows the terminal has evicted. Never describe those rows again. */
	#evicted: WeakSet<UiNode> | undefined;
	#main!: Rec;
	#dock!: Rec;
	#layer!: Rec;
	/** Regions the terminal's document lacks: the next frame adds them first (a fresh open, a keep-close). */
	#missingRegions: readonly RegionId[] = REGION_IDS;
	/** Regions the terminal holds in a state no longer known ({@link Reconciler.resync}): the next frame deletes them first. */
	#staleRegions: readonly RegionId[] = [];
	#layerHoists: readonly Hoist[] = NO_HOISTS;
	#focusDirty = true;
	#sentFocus: string | null = null;
	/** `main` shows another document from its next pass on ({@link Reconciler.renew}). */
	#renewing = false;
	/** Centered sheets that fill a narrow pane: once tall, they stay full while they live. */
	readonly #filling = new WeakSet<UiNode>();
	#frame = 0;
	#disposeRegions: (() => void) | undefined;
	// Per-frame output.
	#ops: TspOp[] = [];
	#late: TspOp[] = [];
	#removed: Rec[] = [];
	readonly #settles: Rec[] = [];
	#blobs = new Set<string>();

	constructor(surface: Surface, root: string, env: NativeEnvironment, onDirty: () => void) {
		this.#surface = surface;
		this.#root = root;
		this.#env = env;
		this.#onDirty = onDirty;
		this.#init();
	}

	/** Whether a frame would have something to send. */
	get dirty(): boolean {
		for (const region of [this.#main, this.#dock, this.#layer]) if (region.dirty || region.childDirty) return true;
		return this.#focusDirty || this.#missingRegions.length > 0 || this.#staleRegions.length > 0;
	}

	/** The wire id `node` is described under, if it is. */
	idOf(node: UiNode): string | undefined {
		const rec = this.#byNode.get(node);
		if (!rec) return undefined;
		// A record under a subtree leaving this frame is on its way out too.
		for (let r: Rec | null = rec; r; r = r.parent) if (r.released || r.detached) return undefined;
		return rec.id;
	}

	/** Tern reports a drawn frame, not the number of cells it gave the editor's suffix. */
	ghostOnAck(): (() => void) | undefined {
		const field = this.#sentFocus === null ? undefined : this.#byId.get(this.#sentFocus);
		const node = field?.node;
		const notify = node?.handlers.onGhostPaint;
		const ghost = field?.props?.ghost;
		if (!field || !node || !notify || typeof ghost !== "string" || !ghost.trim() || !visibleWidth(ghost)) return;
		for (let r: Rec | null = field; r; r = r.parent) if (r.props?.hidden || r.props?.folded) return;
		const draft = field.rawProps as Props;
		return () => {
			if (field.released || field.node !== node || field.id !== this.#sentFocus) return;
			const focused = this.#surface.focused();
			if (!focused || firstField(focused, 0) !== node) return;
			// Terminal-only changes such as an animated caret do not produce another native frame.
			const current = node.props() as Props;
			if (
				current.ghost === ghost &&
				current.text === draft.text &&
				current.cursor === draft.cursor &&
				current.anchor === draft.anchor
			)
				notify(ghost);
		};
	}

	/** Compute the ops that bring the terminal's document to the surface's current state. */
	reconcile(): NativeFrame {
		this.#frame++;
		this.#ops = [];
		this.#late = [];
		this.#removed = [];
		this.#settles.length = 0;
		this.#blobs = new Set();
		for (const id of this.#staleRegions) this.#ops.push(["del", id]);
		this.#staleRegions = [];
		// A document starts as its root alone; the regions are the program's to add.
		for (const id of this.#missingRegions) this.#ops.push(["add", id, this.#root, null, { id, k: "col" }]);
		this.#missingRegions = [];
		untrack(() => {
			this.#visit(this.#main);
			this.#visit(this.#dock);
			const hoists = [...this.#main.hoists, ...this.#dock.hoists];
			if (!sameHoists(hoists, this.#layerHoists)) {
				this.#layerHoists = hoists;
				this.#layer.dirty = true;
			}
			this.#visit(this.#layer);
			// A target can move or be replaced without dirtying the overlay.
			// Resolve again after all siblings (including forward references) have been placed.
			for (const [rec, ref] of this.#anchors) {
				if (!rec.node || !rec.props || this.idOf(rec.node) !== rec.id) continue;
				const props = this.#anchorProps(rec, rec.props, ref);
				if (props === rec.props) continue;
				rec.props = props;
				this.#ops.push(["set", rec.id, { anchor: props.anchor ?? null }]);
			}
			this.#measureSheets();
			// The focused node may have been described (or re-created) this frame: resolve it every time.
			this.#focusDirty = false;
			const focused = this.#surface.focused();
			const field = focused ? (focused.ownsKeys ? undefined : firstField(focused, 0)) : undefined;
			const id = field ? (this.idOf(field) ?? null) : null;
			if (id !== this.#sentFocus) {
				this.#sentFocus = id;
				this.#late.push(["focus", id]);
			}
		});
		const ops = this.#ops;
		ops.push(...this.#late);
		for (const rec of this.#removed) {
			if (!rec.detached || rec.released) continue;
			ops.push(["del", rec.id]);
			this.#release(rec);
		}
		// Deleting even a nested child clears Tern's settle hint on the whole block, so settles go last;
		// a block deleted this frame takes none, nor does a moved one that is live again.
		for (const rec of this.#settles) if (rec.settled && !rec.released) ops.push(["settle", rec.id]);
		// Deleted ids are free again once their `del` is out.
		for (const rec of this.#removed) if (rec.released) this.#ids.delete(rec.id);
		return { ops, blobs: this.#blobs };
	}

	/**
	 * Forget everything sent (the terminal lost the surface): the next frame
	 * describes the whole surface again.
	 */
	reset(): void {
		for (const region of [this.#main, this.#dock, this.#layer]) for (const rec of region.kids) this.#release(rec);
		this.#disposeRegions?.();
		this.#byNode.clear();
		this.#byId.clear();
		this.#ids.clear();
		this.#evicted = undefined;
		this.#layerHoists = NO_HOISTS;
		this.#sentFocus = null;
		this.#missingRegions = REGION_IDS;
		this.#staleRegions = [];
		this.#init();
	}

	/**
	 * Describe the whole surface again over a document the terminal still holds but that may lack
	 * what a lost frame carried: the next frame deletes the regions, then adds them anew.
	 */
	resync(): void {
		this.reset();
		this.#staleRegions = REGION_IDS;
	}

	/**
	 * The terminal dropped the live regions (`x keep:true` keeps only `main`): the next frame adds
	 * `dock` and `layer` again and describes their content afresh, and resends the focus.
	 */
	dropLiveRegions(): void {
		for (const region of [this.#dock, this.#layer]) {
			for (const rec of region.kids) {
				if (rec.parent !== region) continue;
				this.#release(rec);
				this.#ids.delete(rec.id);
			}
			region.kids = NO_RECORDS;
			region.structural = NO_RECORDS;
			region.hoists = NO_HOISTS;
			region.dirty = true;
		}
		this.#layerHoists = NO_HOISTS;
		this.#missingRegions = ["dock", "layer"];
		this.#sentFocus = null;
		this.#focusDirty = true;
	}

	/**
	 * Forget settled `main` subtrees evicted by Tern; `gone` records lost ids and next siblings if ops
	 * are queued. Rows evicted while the surface was `covered` made room for what covers it: the next
	 * pass, once it shows again, describes them anew.
	 */
	forget(ids: readonly string[], { covered, gone }: { covered: boolean; gone?: Map<string, string | null> }): void {
		let lost = false;
		for (const id of ids) {
			const rec = this.#byId.get(id);
			if (!rec?.node || rec.parent !== this.#main || !rec.settled) continue;
			lost = true;
			if (!covered) (this.#evicted ??= new WeakSet()).add(rec.node);
			this.#release(rec, gone);
			this.#ids.delete(id);
		}
		if (!lost) return;
		if (gone) {
			let next: string | null = null;
			for (let i = this.#main.kids.length - 1; i >= 0; i--) {
				const kid = this.#main.kids[i]!;
				if (kid.released) gone.set(kid.id, next);
				else next = kid.id;
			}
		}
		// It is already absent: do not delete it or use it as a `before` sibling.
		const retained: Rec[] = [];
		for (const kid of this.#main.kids) {
			if (kid.released) continue;
			kid.index = retained.length;
			retained.push(kid);
		}
		this.#main.kids = retained;
		this.#markDirty(this.#main);
	}

	/** Describe again the evicted nodes `main` still places. */
	restoreEvicted(): void {
		if (!this.#evicted) return;
		this.#evicted = undefined;
		this.#markDirty(this.#main);
	}

	/** Release every watcher. */
	dispose(): void {
		for (const region of [this.#main, this.#dock, this.#layer]) for (const rec of region.kids) this.#release(rec);
		this.#disposeRegions?.();
		this.#disposeRegions = undefined;
	}

	/**
	 * `main` shows another document (another session's transcript): its next pass describes the
	 * nodes it places under fresh wire ids, none taking over the id of a node that left it, so Tern
	 * sees every block it held go and starts the view at the new document's end.
	 */
	renew(): void {
		this.#renewing = true;
		this.#markDirty(this.#main);
	}

	/** Describe again the settled `main` block holding `node`: the program changed it after it was final. */
	redescribe(node: UiNode): void {
		let rec = this.#byNode.get(node);
		while (rec && rec.parent !== this.#main) rec = rec.parent ?? undefined;
		if (!rec?.settled || rec.released) return;
		// Tern gets it again even when it describes the same.
		rec.sent = undefined;
		this.#markDirty(rec);
	}

	/** Whether a described id lost its UI node while a replacement frame is pending. */
	awaitsRebind(id: string): boolean {
		const rec = this.#byId.get(id);
		return this.dirty && !!rec?.node?.disposed && !rec.released;
	}

	/** Resolve a terminal UI event to the node it names; null for unknown ids. */
	resolve(event: { readonly id: string }): readonly UiNode[] | null {
		const rec = this.#byId.get(event.id);
		if (!rec?.node || rec.released || rec.node.disposed) return null;
		const path: UiNode[] = [];
		for (let r: Rec | null = rec; r?.node; r = r.owner) path.push(r.node);
		return path.reverse();
	}

	/**
	 * The key of the child of node `id` that wire id `item` names (a `list`
	 * selection), or `item` itself when it names no child (picker item ids).
	 */
	itemKey(id: string, item: string): string {
		const rec = this.#byId.get(id);
		const child = this.#byId.get(item);
		if (!rec?.node || !child?.node || child.owner !== rec) return item;
		return child.node.key() ?? String(rec.node.children().indexOf(child.node));
	}

	#init(): void {
		const surface = this.#surface;
		this.#main = this.#region("main");
		this.#dock = this.#region("dock");
		this.#layer = this.#region("layer");
		createRoot(dispose => {
			this.#disposeRegions = dispose;
			const watch = (rec: Rec, source: Accessor<readonly UiNode[]>): void => {
				let first = true;
				effect(() => {
					source();
					if (first) first = false;
					else this.#markDirty(rec);
				});
			};
			watch(this.#main, surface.main);
			watch(this.#dock, surface.dock);
			watch(this.#layer, surface.layer);
			let first = true;
			effect(() => {
				surface.focused();
				if (first) {
					first = false;
					return;
				}
				this.#focusDirty = true;
				this.#onDirty();
			});
		});
	}

	#region(id: RegionId): Rec {
		return {
			id,
			slot: id,
			slotSeg: id,
			node: null,
			kind: "col",
			owner: null,
			parent: null,
			index: -1,
			hoisting: id !== "layer",
			kids: NO_RECORDS,
			hoists: NO_HOISTS,
			structural: NO_RECORDS,
			props: null,
			rawProps: undefined,
			rawChildren: null,
			revealN: undefined,
			scrollN: 0,
			dirty: true,
			childDirty: false,
			marked: undefined,
			settled: false,
			sent: undefined,
			detached: false,
			released: false,
			placed: 0,
			canvas: null,
			stop: null,
		};
	}

	/**
	 * A narrow pane has no room for a floating sheet with margins, but a sheet stretched over a few
	 * lines is mostly empty. The terminal lays the content out, so the rows are estimated from what
	 * was just described: a centered sheet whose content reaches {@link SHEET_FILL_FRACTION} of the
	 * viewport fills the pane from the next frame on, and keeps filling while it stays open, so a
	 * filter or a reload never makes it jump between sizes.
	 */
	#measureSheets(): void {
		const cols = this.#env.cols();
		if (cols >= NARROW_SHEET_COLS) return;
		const limit = Math.max(1, Math.ceil(this.#env.rows() * SHEET_FILL_FRACTION));
		for (const rec of this.#layer.kids) {
			const node = rec.node;
			if (!node || rec.kind !== "overlay" || !rec.props || this.#filling.has(node)) continue;
			const { anchor, size } = rec.props as TspOverlayProps;
			if (size === "full" || (anchor !== undefined && anchor !== "center")) continue;
			if (estimateRows(rec, cols, limit) < limit) continue;
			this.#filling.add(node);
			rec.rawProps = undefined;
			this.#markDirty(rec);
		}
	}

	#markDirty(rec: Rec): void {
		rec.dirty = true;
		// Each ancestor learns which child leads to the change, so a visit skips the clean ones.
		let kid = rec;
		for (let p = rec.parent; p; kid = p, p = p.parent) {
			if (p.childDirty) {
				const marked = p.marked;
				if (marked && !marked.includes(kid)) {
					if (marked.length < MAX_MARKED) marked.push(kid);
					else p.marked = undefined;
				}
				break;
			}
			p.childDirty = true;
			p.marked = [kid];
		}
		this.#onDirty();
	}

	/** The nodes a record's children come from. */
	#sourceOf(rec: Rec): readonly UiNode[] {
		if (rec.node) return rec.node.children();
		if (rec === this.#main) return this.#surface.main();
		if (rec === this.#dock) return this.#surface.dock();
		return this.#surface.layer();
	}

	/** The placements a record's children are now, from its child `start` on. */
	#placements(rec: Rec, nodes = this.#sourceOf(rec), start = 0): Placement[] {
		const out: Placement[] = [];
		if (rec === this.#layer) {
			for (const hoist of this.#layerHoists) out.push({ ...hoist, hoisted: true });
		}
		for (let i = start; i < nodes.length; i++) {
			const node = nodes[i]!;
			if (this.#evicted?.has(node)) continue;
			out.push({ node, owner: rec, seg: node.key() ?? String(i), hoisted: false });
		}
		return out;
	}

	#visit(rec: Rec, next?: Rec): void {
		if (rec.dirty && rec.settled && rec.parent === this.#main) {
			this.#republish(rec, this.#main, next?.id ?? null);
			return;
		}
		// Hoisted descendants change only with this record's children or within a visited child.
		let restructured = false;
		if (rec.dirty) {
			rec.dirty = false;
			const node = rec.node;
			const reshaped = !node || node.children() !== rec.rawChildren;
			if (reshaped) {
				this.#updateChildren(rec);
				restructured = true;
			}
			if (node) this.#updateNode(rec, node, reshaped);
		}
		if (rec.childDirty) {
			rec.childDirty = false;
			const marked = rec.marked;
			rec.marked = undefined;
			const kids = rec.kids;
			if (marked) {
				// Only the marked children, in document order (a long transcript has one changing block).
				if (marked.length > 1) marked.sort((a, b) => a.index - b.index);
				for (const kid of marked) {
					const i = kid.index;
					if (kids[i] === kid && this.#visitKid(kid, kids[i + 1])) restructured = true;
				}
			} else {
				for (let i = 0; i < kids.length; i++) if (this.#visitKid(kids[i]!, kids[i + 1])) restructured = true;
			}
		}
		if (rec.hoisting && restructured) this.#gatherHoists(rec);
		if (rec.node && rec.parent === this.#main && !rec.settled && isSettled(rec.node)) {
			this.#settle(rec);
		}
	}

	/** Visit `kid` when it or a descendant changed; returns whether its hoisted descendants changed. */
	#visitKid(kid: Rec, next: Rec | undefined): boolean {
		if (!kid.dirty && !kid.childDirty) return false;
		const hoists = kid.hoists;
		this.#visit(kid, next);
		return kid.hoists !== hoists;
	}

	/** Recompute a visited record's hoisted descendants, keeping the old list when unchanged. */
	#gatherHoists(rec: Rec): void {
		let out: Hoist[] | undefined;
		for (const item of rec.structural) {
			if ("seg" in item) (out ??= []).push(item);
			else if (item.hoists.length > 0) (out ??= []).push(...item.hoists);
		}
		const next = out ?? NO_HOISTS;
		if (!sameHoists(next, rec.hoists)) rec.hoists = next;
	}

	/** Diff a node's props, text, reveal and scroll against what was sent. */
	#updateNode(rec: Rec, node: UiNode, reshaped: boolean): void {
		const raw = rec.canvas ? rec.canvas() : node.props();
		// A list's selection and a fold's head name a child by wire id: new children may change it.
		if (raw !== rec.rawProps || (reshaped && CHILD_REF_KINDS[rec.kind])) {
			rec.rawProps = raw;
			const next = this.#wireProps(rec, node);
			const prev = rec.props ?? {};
			rec.props = next;
			let changed: Record<string, unknown> | undefined;
			const textual = TEXT_KINDS.has(rec.kind);
			for (const name in next) {
				if (textual && name === "text") continue;
				const before = prev[name];
				const after = next[name];
				// Most props are the same value the last frame sent (or a primitive): only a
				// value that changed identity needs the deep comparison.
				if (before === after) continue;
				if (!Bun.deepEquals(before, after)) (changed ??= {})[name] = after;
			}
			for (const name in prev) {
				if (textual && name === "text") continue;
				if (!(name in next)) (changed ??= {})[name] = null;
			}
			if (changed) {
				this.#ops.push(["set", rec.id, changed]);
				collectBlobs(changed, this.#blobs);
			}
			if (textual) {
				const before = typeof prev.text === "string" ? prev.text : "";
				const after = typeof next.text === "string" ? next.text : "";
				if (before !== after) this.#textOp(rec.id, rec.kind, before, after);
			}
		}
		const reveal = node.reveal();
		if (typeof reveal === "object" && reveal.n !== rec.revealN) {
			rec.revealN = reveal.n;
			this.#late.push(["reveal", rec.id, reveal.at]);
		}
		const scroll = node.scroll();
		if (scroll && scroll.n !== rec.scrollN) {
			const steps = Math.min(MAX_SCROLL_STEPS, scroll.n - rec.scrollN);
			rec.scrollN = scroll.n;
			if (steps > 0 && this.#env.hasFeature("scroll"))
				for (let i = 0; i < steps; i++) this.#late.push(["scroll", rec.id, scroll.by]);
		}
	}

	/**
	 * The op taking a node's primary text from `before` to `after`: an append when it only grew,
	 * else a splice of the changed range for an edited field or a streaming answer (whose
	 * speculatively closed tail is rewritten as it arrives), else a replace. A splice takes in whole
	 * surrogate pairs: Tern refuses one that splits a pair, leaving its text behind for good.
	 */
	#textOp(id: string, kind: TspKind, before: string, after: string): void {
		if (after.length > before.length && after.startsWith(before)) {
			this.#ops.push(["text", id, "append", after.slice(before.length)]);
			return;
		}
		if ((kind === "editor" || kind === "input" || kind === "md") && before.length > 0) {
			const limit = Math.min(before.length, after.length);
			let prefix = 0;
			while (prefix < limit && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
			// Neighbouring emoji often share a half, so the common prefix or suffix can end inside a pair:
			// the code point starting on its last unit then takes two.
			if (before.codePointAt(prefix - 1)! > 0xffff) prefix--;
			// A Markdown source rewritten from its start re-renders whole either way.
			if (kind !== "md" || prefix > 0) {
				let suffix = 0;
				while (
					suffix < limit - prefix &&
					before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
				)
					suffix++;
				if (before.codePointAt(before.length - suffix - 1)! > 0xffff) suffix--;
				this.#ops.push([
					"splice",
					id,
					prefix,
					before.length - prefix - suffix,
					after.slice(prefix, after.length - suffix),
				]);
				return;
			}
		}
		this.#ops.push(["text", id, "replace", after]);
	}

	/**
	 * A node's props as sent: canvas rows, a list's selection as its item's wire id, a card's or
	 * section's child keyed `head` (when no `head` prop is set) as its `head` wire id, an overlay's
	 * child keyed `end` (when no `end` prop is set) as its `end` wire id.
	 */
	#wireProps(rec: Rec, node: UiNode): Props {
		return normalizeIconProps(rec.kind, this.#sentProps(rec, node));
	}

	/** {@link #wireProps} before icon normalization. */
	#sentProps(rec: Rec, node: UiNode): Props {
		let raw = node.props() as Props;
		if ("term" in raw) {
			// Terminal-only look facts never travel.
			const { term: _term, ...rest } = raw;
			raw = rest;
		}
		if (rec.kind === "overlay" && "page" in raw) {
			// Nor does an overlay's page declaration (`prefs` has a wire prop of that name).
			const { page: _page, ...rest } = raw;
			raw = rest;
		}
		if (node.kind === "canvas") {
			const { paint, onMouse: _onMouse, ...common } = raw as Readonly<CanvasProps>;
			const cols = this.#env.cols();
			// A record described inside a settling block has no canvas watcher: paint once.
			return { ...common, cols, lines: rec.canvas ? rec.canvas() : paint(cols) };
		}
		if (rec.kind === "md") {
			// The extension link schemes whose clicks route back here (Tern sends them as `link` actions),
			// narrowed by the node's own (a thought's `links: []`, which the terminal routes none of either).
			// While none route here, a node's own `links` stay home too: an older Tern has no use for them.
			if (routedLinkSchemes().length > 0) {
				raw = { ...raw, links: nodeLinkSchemes((raw as TspMarkdownProps).links) };
			} else if ("links" in raw) {
				const { links: _links, ...rest } = raw;
				raw = rest;
			}
			if ("prepared" in raw) {
				// Nor does an `md`'s note that its streaming text is final as given.
				const { prepared, ...rest } = raw;
				if (prepared === true) return rest;
				raw = rest;
			}
			if (raw.stream === true && typeof raw.text === "string") {
				// A terminal lays out every row it gets: hold the table row being written, close an open link/math span.
				return { ...raw, text: speculativeStreamingSource(holdPartialTableRow(raw.text)) };
			}
		}
		if (rec.kind === "overlay" && raw.end === undefined) {
			// The child keyed `end` sits at the title row's end: the terminal is given its wire id.
			const end = rec.kids.find(kid => kid.node?.key() === "end");
			if (end) raw = { ...raw, end: end.id };
		}
		if (rec.kind === "overlay" || rec.kind === "picker") {
			const ref = (raw as TspOverlayProps).anchor;
			if (ref && typeof ref === "object") {
				this.#anchors.set(rec, ref);
				return this.#anchorProps(rec, raw, ref);
			}
			this.#anchors.delete(rec);
			if (rec.kind === "overlay" && this.#filling.has(node) && raw.size !== "full") return { ...raw, size: "full" };
		}
		if (rec.kind === "list" && typeof raw.selected === "string") {
			const selected = raw.selected;
			const item = rec.kids.find(kid => kid.node && (kid.node.key() ?? null) === selected);
			const byIndex =
				item ?? rec.kids.find(kid => kid.node && String(node.children().indexOf(kid.node)) === selected);
			return { ...raw, selected: byIndex ? byIndex.id : null };
		}
		if ((rec.kind === "card" || rec.kind === "section") && raw.head === undefined) {
			const head = rec.kids.find(kid => kid.node?.key() === "head");
			if (head) return { ...raw, head: head.id };
		}
		return raw;
	}

	/** Resolve an owner's keypath through structural children, never guessing a collision suffix or a moved id. */
	#anchorProps(rec: Rec, props: Props, ref: AnchorRef): Props {
		let record: Rec | null | undefined;
		const named = "caret" in ref ? ref.caret : ref.node;
		if (typeof named !== "string") {
			// A node anchor: that node's record, wherever it is placed.
			record = this.#byNode.get(named);
		} else {
			const path = named;
			let target = rec.owner;
			for (const segment of path.split("/")) {
				if (!target) break;
				const child: UiNode | undefined = this.#sourceOf(target).find((node, i) => {
					const key = node.key();
					return (key === undefined ? String(i) : escapeSegment(key)) === segment;
				});
				const found: Rec | undefined = child && this.#byNode.get(child);
				target = found?.owner === target ? found : null;
			}
			// A layer may also name an already-qualified wire id in another region.
			record = target ?? this.#byId.get(path);
		}
		const id = record?.node && this.idOf(record.node) === record.id ? record.id : undefined;
		const prev = (props as TspOverlayProps).anchor;
		if (id === undefined) {
			if (prev === undefined) return props;
			const { anchor: _missing, ...rest } = props;
			return rest;
		}
		if ("caret" in ref) {
			// Only the keypath resolves: a picker's `query` range goes out as given.
			const query = "query" in ref ? ref.query : undefined;
			if (
				typeof prev === "object" &&
				"caret" in prev &&
				prev.caret === id &&
				("query" in prev ? prev.query : undefined) === query
			)
				return props;
			return { ...props, anchor: query ? { caret: id, query } : { caret: id } };
		}
		if (typeof prev === "object" && "node" in prev && prev.node === id && prev.side === ref.side) return props;
		return { ...props, anchor: { node: id, side: ref.side } };
	}

	/** Reconcile a record's wire children with its node's current children. */
	#updateChildren(rec: Rec): void {
		const nodes = this.#sourceOf(rec);
		if (rec.node) rec.rawChildren = nodes;
		const renewing = rec === this.#main && this.#renewing;
		if (renewing) this.#renewing = false;
		// The children kept at the front (a transcript grown at its end, or its last block changed)
		// need no placing: only the rest is reconciled. Not past a hoisted child, which `structural`
		// holds apart from `kids`.
		let start = 0;
		let from = 0;
		if (!renewing && rec !== this.#layer && rec.structural.length === rec.kids.length) {
			const evicted = this.#evicted;
			const kids = rec.kids;
			while (start < nodes.length && from < kids.length) {
				const node = nodes[start]!;
				const kid = kids[from]!;
				if (
					kid.node === node &&
					kid.parent === rec &&
					!kid.detached &&
					!kid.released &&
					kid.placed !== this.#frame
				) {
					start++;
					from++;
				} else if (evicted?.has(node)) start++;
				else break;
			}
		}
		let placements = this.#placements(rec, nodes, start);
		if (from > 0 && rec.hoisting && placements.some(placement => hoists(placement.node))) {
			from = 0;
			placements = this.#placements(rec, nodes);
		}
		const kept = rec.kids;
		const old = from > 0 ? kept.slice(from) : kept;
		const next: Rec[] = [];
		const structural: (Rec | Hoist)[] = [];
		const slots: (Rec | undefined)[] = [];
		for (const placement of placements) {
			if (rec.hoisting && !placement.hoisted && hoists(placement.node)) {
				slots.push(undefined);
				continue;
			}
			let match = this.#byNode.get(placement.node);
			if (match && (match.released || match.placed === this.#frame)) match = undefined;
			slots.push(match);
		}
		// Old children that may be taken over by a node replacing them (their node retired, not placed
		// again); none in a renewed `main`, whose nodes belong to another document.
		let vacant: Map<string, Rec> | undefined;
		let claimed: Set<Rec | undefined> | undefined;
		for (const kid of renewing ? NO_RECORDS : old) {
			if (!kid.node?.disposed || kid.parent !== rec) continue;
			claimed ??= new Set(slots);
			if (!claimed.has(kid)) (vacant ??= new Map()).set(`${kid.kind}\0${kid.slot}`, kid);
		}
		for (let i = 0; i < placements.length; i++) {
			const placement = placements[i]!;
			if (rec.hoisting && !placement.hoisted && hoists(placement.node)) {
				structural.push({ node: placement.node, owner: rec, seg: placement.seg });
				continue;
			}
			let kid = slots[i];
			const seg = slotSegment(placement);
			// A child placed where it was keeps its slot: no keypath to build for it.
			let slot = kid && kid.owner === placement.owner && kid.slotSeg === seg ? kid.slot : undefined;
			if (!kid && vacant) {
				slot = this.#childId(placement, false, seg);
				const key = `${this.#kindOf(placement.node)}\0${slot}`;
				const candidate = vacant.get(key);
				if (candidate) {
					vacant.delete(key);
					kid = this.#rebind(candidate, placement.node);
					rec.childDirty = true;
				}
			}
			if (kid) {
				kid.owner = placement.owner;
				kid.detached = false;
			} else {
				kid = this.#create(placement, rec);
				slot = kid.slot;
			}
			kid.placed = this.#frame;
			kid.slot = slot ?? this.#childId(placement, false, seg);
			kid.slotSeg = seg;
			next.push(kid);
			structural.push(kid);
		}
		// Old children not placed again leave (their delete waits for the frame's end).
		for (const kid of old) {
			if (kid.parent !== rec || kid.placed === this.#frame || kid.detached) continue;
			kid.detached = true;
			this.#removed.push(kid);
		}
		// Keep the longest run of children already in order; place the rest right to left.
		const order = next.map(kid => {
			const index = kid.index - from;
			return index >= 0 && kid.parent === rec && old[index] === kid ? index : -1;
		});
		const stable = longestIncreasing(order);
		// Right to left: each `before` sibling already sits where it ends up.
		let before: string | null = null;
		for (let i = next.length - 1; i >= 0; i--) {
			const kid = next[i]!;
			const fresh = kid.index < 0;
			kid.index = from + i;
			if (fresh) this.#ops.push(["add", kid.id, rec.id, before, this.#describe(kid)]);
			// A settled ancestor dropped this child's props and watches. Moving it out must
			// describe its current state and install watches appropriate to its new position.
			else if (kid.parent !== rec && (!kid.stop || kid.settled)) this.#republish(kid, rec, before);
			else if (!stable.has(i)) {
				const entered = kid.parent !== rec;
				kid.parent = rec;
				this.#ops.push(["move", kid.id, rec.id, before]);
				// A move clears the terminal's settle hint, and an unsettled block stops eviction at its place.
				if (kid.settled && this.#env.hasFeature("settle")) this.#settles.push(kid);
				else if (entered && rec === this.#main) {
					// Watched so far as a nested node, which never settles by itself: a block of `main` does.
					kid.stop?.();
					this.#watch(kid);
					kid.dirty = true;
					rec.childDirty = true;
				}
			}
			before = kid.id;
		}
		if (from === 0) {
			rec.kids = next.length > 0 ? next : NO_RECORDS;
			rec.structural = structural.length > 0 ? structural : NO_RECORDS;
			// Children placed anew (taken over, moved in) may be dirty without being marked: scan them all.
			rec.marked = undefined;
			return;
		}
		if (old.length > 0 || next.length > 0) {
			rec.kids = kept.slice(0, from).concat(next);
			rec.structural = rec.kids;
		}
		// The kept children were marked as they changed; of the placed ones, mark those that changed.
		let marked = rec.childDirty ? rec.marked : [];
		if (marked) {
			for (const kid of next) {
				if ((!kid.dirty && !kid.childDirty) || marked.includes(kid)) continue;
				if (marked.length >= MAX_MARKED) {
					marked = undefined;
					break;
				}
				marked.push(kid);
			}
		}
		rec.marked = marked;
		if (marked === undefined || marked.length > 0) rec.childDirty = true;
	}

	/** Rebuild one record whose old props were discarded, preserving its wire identity. */
	#republish(rec: Rec, parent: Rec, before: string | null): void {
		// A terminal-only change can wake the watcher without changing anything Tern holds.
		// Replacements have no watcher and must install one over the new nodes.
		if (rec.settled && rec.stop && rec.parent === parent && this.#sameSettled(rec)) {
			rec.dirty = false;
			rec.childDirty = false;
			rec.marked = undefined;
			this.#markPlaced(rec);
			return;
		}
		for (const kid of rec.kids) {
			if (kid.parent !== rec) continue;
			this.#release(kid);
			this.#ids.delete(kid.id);
		}
		// Tern holds the settled description only where it stays (a block of `main` described again in place).
		const held = rec.parent === parent ? rec.sent : undefined;
		const heldKids = rec.kids;
		rec.parent = parent;
		rec.dirty = false;
		rec.childDirty = false;
		rec.marked = undefined;
		rec.sent = undefined;
		if (rec.settled) {
			// The block-wide watcher gives way to the per-node ones until it settles again.
			rec.settled = false;
			rec.stop?.();
			rec.stop = null;
		}
		const wire = this.#describe(rec);
		if (held !== undefined && sameDescription(held, heldKids, rec)) {
			// Settled again exactly as Tern holds it: no delete, add or settle to send.
			if (this.#settles.at(-1) === rec) this.#settles.pop();
			return;
		}
		this.#ops.push(["del", rec.id], ["add", rec.id, parent.id, before, wire]);
	}

	/** Compare only stable placements. Leave rebinds, moves, hoists and effectful paint to the full pass. */
	#sameSettled(rec: Rec): boolean {
		const node = rec.node!;
		if (rec.sent === undefined || node.kind === "canvas" || hoists(node) || rec.hoists.length) return false;
		if (rec.revealN !== undefined || rec.scrollN || node.reveal() || node.scroll()) return false;
		const children = node.children();
		if (children !== rec.rawChildren || children.length !== rec.kids.length) return false;
		// Only immutable scalar props are kept by identity; nested values must still match their wire hash.
		if (!sameSentProps(rec.sent, this.#wireProps(rec, node))) return false;
		for (let i = 0; i < children.length; i++) {
			const child = children[i]!;
			const kid = rec.kids[i]!;
			if (kid.node !== child || kid.parent !== rec || kid.owner !== rec || kid.detached || kid.released)
				return false;
			if (kid.placed === this.#frame || this.#byNode.get(child) !== kid || this.#evicted?.has(child)) return false;
			if (kid.id !== kid.slot || kid.slotSeg !== escapeSegment(child.key() ?? String(i))) return false;
			if (!this.#sameSettled(kid)) return false;
		}
		return true;
	}

	/** As in `#describe`, later placements of a child in this frame are duplicates. */
	#markPlaced(rec: Rec): void {
		for (const kid of rec.kids) {
			kid.placed = this.#frame;
			this.#markPlaced(kid);
		}
	}

	#kindOf(node: UiNode): TspKind {
		return node.kind === "canvas" ? "rows" : node.kind;
	}

	#childId(placement: Placement, unique: boolean, seg = slotSegment(placement)): string {
		const base = `${placement.owner.id}/${seg}`;
		if (!unique || !this.#ids.has(base)) return base;
		for (let n = 1; ; n++) {
			const id = `${base}~${n}`;
			if (!this.#ids.has(id)) return id;
		}
	}

	#create(placement: Placement, parent: Rec): Rec {
		const node = placement.node;
		const seg = slotSegment(placement);
		const slot = this.#childId(placement, false, seg);
		const id = this.#ids.has(slot) ? this.#childId(placement, true, seg) : slot;
		// A node still described elsewhere (moved into a new subtree) gets a fresh record; the old one is deleted.
		const previous = this.#byNode.get(node);
		if (previous && !previous.released && previous.placed !== this.#frame && !previous.detached) {
			previous.detached = true;
			this.#removed.push(previous);
		}
		const rec: Rec = {
			id,
			slot,
			slotSeg: seg,
			node,
			kind: this.#kindOf(node),
			owner: placement.owner,
			parent,
			index: -1,
			hoisting: parent.hoisting && !placement.hoisted,
			kids: NO_RECORDS,
			hoists: NO_HOISTS,
			structural: NO_RECORDS,
			props: null,
			rawProps: undefined,
			rawChildren: null,
			revealN: undefined,
			scrollN: 0,
			dirty: false,
			childDirty: false,
			marked: undefined,
			settled: false,
			sent: undefined,
			detached: false,
			released: false,
			placed: this.#frame,
			canvas: null,
			stop: null,
		};
		this.#ids.add(id);
		this.#byId.set(id, rec);
		this.#byNode.set(node, rec);
		return rec;
	}

	/** Point an existing record at the node that replaced its retired one. */
	#rebind(rec: Rec, node: UiNode): Rec {
		const old = rec.node;
		if (old && this.#byNode.get(old) === rec) this.#byNode.delete(old);
		rec.stop?.();
		rec.canvas = null;
		rec.node = node;
		rec.rawProps = undefined;
		rec.rawChildren = null;
		// The replacement reveals or scrolls when its request differs from the one this record last had:
		// a node rebuilt with the same request (every re-render of it) leaves the scroll alone.
		this.#byNode.set(node, rec);
		// A settled block is republished by this pass's visit, which describes and watches it afresh.
		rec.stop = null;
		if (!rec.settled) this.#watch(rec);
		rec.dirty = true;
		rec.childDirty = true;
		rec.marked = undefined;
		rec.detached = false;
		return rec;
	}

	/** Watch everything a record's description reads; any change marks it dirty. */
	#watch(rec: Rec): void {
		const node = rec.node!;
		const settleable = rec.parent === this.#main;
		rec.stop = createRoot(dispose => {
			if (node.kind === "canvas") {
				rec.canvas = computed(() => (node.props() as Readonly<CanvasProps>).paint(this.#env.cols()), {
					equals: (a, b) => a.length === b.length && a.every((row, i) => row === b[i]),
				});
			}
			let first = true;
			let links: readonly string[] | undefined;
			effect(() => {
				node.props();
				node.children();
				node.key();
				node.reveal();
				node.scroll();
				rec.canvas?.();
				if (settleable) isSettled(node);
				// An `md` carries the routed link schemes (`#sentProps`): new ones re-send props that did not change.
				const routed = rec.kind === "md" ? routedLinkSchemes() : undefined;
				if (routed !== links) {
					if (!first) rec.rawProps = undefined;
					links = routed;
				}
				if (first) first = false;
				else this.#markDirty(rec);
			});
			return dispose;
		});
	}

	/**
	 * Describe a new record (and its subtree) as a wire node, watching it unless it belongs to a
	 * `main` block settling as it is described: {@link #settle} would drop those watchers at once
	 * for its single block-wide one (a replayed transcript is all settled blocks).
	 */
	#describe(rec: Rec, settling = false): TspNode {
		const node = rec.node!;
		const settles = !settling && rec.parent === this.#main && isSettled(node);
		const quiet = settling || settles;
		if (!quiet && !rec.stop) this.#watch(rec);
		rec.rawChildren = node.children();
		const placements = this.#placements(rec);
		const kids: Rec[] = [];
		const structural: (Rec | Hoist)[] = [];
		const children: TspNode[] = [];
		for (const placement of placements) {
			if (rec.hoisting && hoists(placement.node)) {
				structural.push({ node: placement.node, owner: rec, seg: placement.seg });
				continue;
			}
			const previous = this.#byNode.get(placement.node);
			if (previous?.placed === this.#frame && !previous.released) continue;
			const kid = this.#create(placement, rec);
			kid.index = kids.length;
			kids.push(kid);
			structural.push(kid);
			children.push(this.#describe(kid, quiet));
		}
		rec.kids = kids.length > 0 ? kids : NO_RECORDS;
		rec.structural = structural.length > 0 ? structural : NO_RECORDS;
		if (rec.hoisting) this.#gatherHoists(rec);
		rec.rawProps = rec.canvas ? rec.canvas() : node.props();
		const props = this.#wireProps(rec, node);
		rec.props = props;
		collectBlobs(props, this.#blobs);
		const reveal = node.reveal();
		if (typeof reveal === "string") this.#late.push(["reveal", rec.id, reveal]);
		else if (reveal) rec.revealN = reveal.n;
		rec.scrollN = node.scroll()?.n ?? 0;
		const wire = wireNode(rec, props, children);
		if (settles) this.#settle(rec);
		return wire;
	}

	/**
	 * Send `settle` and drop the subtree's per-node watchers and retained props. One watcher over the
	 * whole block stays: a settled block that changes after all is described again.
	 */
	#settle(rec: Rec): void {
		rec.settled = true;
		if (this.#env.hasFeature("settle")) this.#settles.push(rec);
		const drop = (r: Rec): void => {
			r.stop?.();
			r.stop = null;
			r.canvas = null;
			r.sent = r.props ? settledProps(r.props) : undefined;
			r.props = null;
			r.rawProps = undefined;
			r.dirty = false;
			r.childDirty = false;
			r.marked = undefined;
			for (const kid of r.kids) drop(kid);
		};
		drop(rec);
		const root = rec.node!;
		let md = false;
		const read = (node: UiNode): void => {
			if (node.kind === "md") md = true;
			node.props();
			for (const child of node.children()) read(child);
		};
		rec.stop = createRoot(dispose => {
			let first = true;
			effect(() => {
				md = false;
				read(root);
				// The routed link schemes reach its `md`s (`#sentProps`); a block without one ignores them.
				if (md) routedLinkSchemes();
				if (first) first = false;
				else this.#markDirty(rec);
			});
			return dispose;
		});
	}

	/** Forget a deleted record and its subtree (children moved elsewhere stay). */
	#release(rec: Rec, gone?: Map<string, string | null>): void {
		if (rec.released) return;
		rec.released = true;
		gone?.set(rec.id, null);
		this.#anchors.delete(rec);
		rec.stop?.();
		rec.stop = null;
		rec.canvas = null;
		if (this.#byId.get(rec.id) === rec) this.#byId.delete(rec.id);
		if (rec.node && this.#byNode.get(rec.node) === rec) this.#byNode.delete(rec.node);
		for (const kid of rec.kids) {
			if (kid.parent !== rec) continue;
			this.#release(kid, gone);
			this.#ids.delete(kid.id);
		}
	}
}
