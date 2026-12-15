import { untilAborted } from "@oh-my-pi/pi-utils";
import type { CDPSession, Frame, Page, Protocol } from "puppeteer-core";

declare module "puppeteer-core" {
	interface Frame {
		/** CDP frame identifier (`@internal` upstream, stripped from published types). */
		readonly _id: string;
	}
}

/** Axis-aligned CSS pixel rectangle in main-frame viewport coordinates. */
export interface ViewportRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** Main-frame viewport bounding box and visibility intersection for one observed element. */
export interface ElementViewportGeometry extends ViewportRect {
	readonly inViewport: boolean;
}

/** O(1) batch geometry lookup built from one parallel CDP DOMSnapshot wave. */
export interface PageElementGeometry {
	lookup(frame: Frame, backendNodeId: number): ElementViewportGeometry | null;
}

/**
 * Computed styles requested from `DOMSnapshot.captureSnapshot`.
 * Order is positional and indexed by `STYLE_*` constants below.
 */
export const GEOMETRY_COMPUTED_STYLES = [
	"overflow-x",
	"overflow-y",
	"position",
	"padding-left",
	"padding-top",
	"padding-right",
	"padding-bottom",
	"transform",
	"filter",
	"backdrop-filter",
	"perspective",
	"contain",
] as const;

const STYLE_OVERFLOW_X = 0;
const STYLE_OVERFLOW_Y = 1;
const STYLE_POSITION = 2;
const STYLE_PADDING_LEFT = 3;
const STYLE_PADDING_TOP = 4;
const STYLE_PADDING_RIGHT = 5;
const STYLE_PADDING_BOTTOM = 6;
const STYLE_TRANSFORM = 7;
const STYLE_FILTER = 8;
const STYLE_BACKDROP_FILTER = 9;
const STYLE_PERSPECTIVE = 10;
const STYLE_CONTAIN = 11;

const NODE_TYPE_TEXT = 3;
const NODE_TYPE_DOCUMENT = 9;
const CLIPPING_OVERFLOW: Readonly<Record<string, true>> = {
	hidden: true,
	clip: true,
	scroll: true,
	auto: true,
};

/** Frame document origin `(0, 0)` and visible clip region in main-frame viewport CSS pixels. */
export interface FrameTransform {
	readonly originX: number;
	readonly originY: number;
	readonly clip: ViewportRect | null;
}

/** Pre-indexed single-document view of a CDP `DOMSnapshot.DocumentSnapshot`. */
export interface IndexedDocumentSnapshot {
	readonly frameId: string;
	readonly scrollOffsetX: number;
	readonly scrollOffsetY: number;
	readonly strings: readonly string[];
	readonly doc: Protocol.DOMSnapshot.DocumentSnapshot;
	readonly nodeByBackendId: ReadonlyMap<number, number>;
	readonly layoutByNodeIndex: ReadonlyMap<number, number>;
	readonly ownerNodeByContentDocIndex: ReadonlyMap<number, number>;
}

interface ParsedSessionSnapshot {
	readonly docs: IndexedDocumentSnapshot[];
	readonly docByFrameId: ReadonlyMap<string, IndexedDocumentSnapshot>;
	readonly parentDocByChildDocIndex: ReadonlyMap<number, { parent: IndexedDocumentSnapshot; ownerNodeIndex: number }>;
}

/** Build O(1) lookup tables for one `DOMSnapshot.DocumentSnapshot`. */
export function indexDocumentSnapshot(
	doc: Protocol.DOMSnapshot.DocumentSnapshot,
	strings: readonly string[],
): IndexedDocumentSnapshot {
	const nodeByBackendId = new Map<number, number>();
	const backendIds = doc.nodes.backendNodeId;
	if (backendIds) {
		for (let i = 0; i < backendIds.length; i++) {
			const backendId = backendIds[i];
			if (backendId !== undefined) nodeByBackendId.set(backendId, i);
		}
	}

	const layoutByNodeIndex = new Map<number, number>();
	const layoutNodes = doc.layout.nodeIndex;
	for (let i = 0; i < layoutNodes.length; i++) {
		const nodeIdx = layoutNodes[i];
		if (nodeIdx !== undefined && !layoutByNodeIndex.has(nodeIdx)) {
			layoutByNodeIndex.set(nodeIdx, i);
		}
	}

	const ownerNodeByContentDocIndex = new Map<number, number>();
	const contentDocs = doc.nodes.contentDocumentIndex;
	if (contentDocs) {
		for (let i = 0; i < contentDocs.index.length; i++) {
			const ownerNodeIdx = contentDocs.index[i];
			const childDocIdx = contentDocs.value[i];
			if (ownerNodeIdx !== undefined && childDocIdx !== undefined) {
				ownerNodeByContentDocIndex.set(childDocIdx, ownerNodeIdx);
			}
		}
	}

	return {
		frameId: strings[doc.frameId] ?? "",
		scrollOffsetX: doc.scrollOffsetX ?? 0,
		scrollOffsetY: doc.scrollOffsetY ?? 0,
		strings,
		doc,
		nodeByBackendId,
		layoutByNodeIndex,
		ownerNodeByContentDocIndex,
	};
}

/** Intersect two rectangles; returns `null` when the overlap has zero or negative area. */
export function intersectRects(a: ViewportRect, b: ViewportRect): ViewportRect | null {
	const left = Math.max(a.x, b.x);
	const top = Math.max(a.y, b.y);
	const right = Math.min(a.x + a.width, b.x + b.width);
	const bottom = Math.min(a.y + a.height, b.y + b.height);
	const width = right - left;
	const height = bottom - top;
	if (width <= 0 || height <= 0) return null;
	return { x: left, y: top, width, height };
}

function styleString(indexed: IndexedDocumentSnapshot, layoutIdx: number, styleSlot: number): string {
	const row = indexed.doc.layout.styles[layoutIdx];
	if (!row) return "";
	const strIdx = row[styleSlot];
	if (strIdx === undefined || strIdx < 0) return "";
	return indexed.strings[strIdx] ?? "";
}

function parsePx(raw: string): number {
	if (!raw) return 0;
	const n = Number.parseFloat(raw);
	return Number.isFinite(n) && n > 0 ? n : 0;
}

function establishesFixedContainingBlock(indexed: IndexedDocumentSnapshot, layoutIdx: number): boolean {
	const transform = styleString(indexed, layoutIdx, STYLE_TRANSFORM);
	if (transform && transform !== "none") return true;
	const filter = styleString(indexed, layoutIdx, STYLE_FILTER);
	if (filter && filter !== "none") return true;
	const backdrop = styleString(indexed, layoutIdx, STYLE_BACKDROP_FILTER);
	if (backdrop && backdrop !== "none") return true;
	const perspective = styleString(indexed, layoutIdx, STYLE_PERSPECTIVE);
	if (perspective && perspective !== "none") return true;
	const contain = styleString(indexed, layoutIdx, STYLE_CONTAIN);
	if (
		contain &&
		(contain.includes("paint") ||
			contain.includes("layout") ||
			contain.includes("strict") ||
			contain.includes("content"))
	) {
		return true;
	}
	return false;
}

function paddingBoxInViewport(
	indexed: IndexedDocumentSnapshot,
	layoutIdx: number,
	transform: FrameTransform,
): ViewportRect | null {
	const bounds = indexed.doc.layout.bounds[layoutIdx];
	if (!bounds) return null;
	const [bx = 0, by = 0, bw = 0, bh = 0] = bounds;
	const clientRect = indexed.doc.layout.clientRects?.[layoutIdx];
	if (clientRect && clientRect.length >= 4) {
		const [cx = 0, cy = 0, cw = 0, ch = 0] = clientRect;
		return {
			x: transform.originX + (bx + cx - indexed.scrollOffsetX),
			y: transform.originY + (by + cy - indexed.scrollOffsetY),
			width: cw,
			height: ch,
		};
	}
	return {
		x: transform.originX + (bx - indexed.scrollOffsetX),
		y: transform.originY + (by - indexed.scrollOffsetY),
		width: bw,
		height: bh,
	};
}

/**
 * Compute the content-box transform for a child iframe hosted by `ownerNodeIndex` inside `parentDoc`.
 * Subtracts border (`clientRect` offset) and CSS padding so child document `(0, 0)` matches
 * Chromium's `ElementHandle.boundingBox()` coordinates.
 */
export function computeChildFrameTransform(
	parentDoc: IndexedDocumentSnapshot,
	ownerNodeIndex: number,
	parentTransform: FrameTransform,
): FrameTransform | null {
	const layoutIdx = parentDoc.layoutByNodeIndex.get(ownerNodeIndex);
	if (layoutIdx === undefined) return null;
	const bounds = parentDoc.doc.layout.bounds[layoutIdx];
	if (!bounds) return null;
	const [bx = 0, by = 0, bw = 0, bh = 0] = bounds;
	const clientRect = parentDoc.doc.layout.clientRects?.[layoutIdx];
	const borderLeft = clientRect?.[0] ?? 0;
	const borderTop = clientRect?.[1] ?? 0;
	const innerWidth = clientRect?.[2] ?? bw;
	const innerHeight = clientRect?.[3] ?? bh;
	const padLeft = parsePx(styleString(parentDoc, layoutIdx, STYLE_PADDING_LEFT));
	const padTop = parsePx(styleString(parentDoc, layoutIdx, STYLE_PADDING_TOP));
	const padRight = parsePx(styleString(parentDoc, layoutIdx, STYLE_PADDING_RIGHT));
	const padBottom = parsePx(styleString(parentDoc, layoutIdx, STYLE_PADDING_BOTTOM));

	const contentRect: ViewportRect = {
		x: parentTransform.originX + (bx + borderLeft + padLeft - parentDoc.scrollOffsetX),
		y: parentTransform.originY + (by + borderTop + padTop - parentDoc.scrollOffsetY),
		width: Math.max(0, innerWidth - padLeft - padRight),
		height: Math.max(0, innerHeight - padTop - padBottom),
	};

	const ownerVisible = clipVisibleRectByAncestors(parentDoc, ownerNodeIndex, layoutIdx, contentRect, parentTransform);
	const clip = ownerVisible && parentTransform.clip ? intersectRects(ownerVisible, parentTransform.clip) : null;
	return {
		originX: contentRect.x,
		originY: contentRect.y,
		clip,
	};
}

function clipVisibleRectByAncestors(
	indexed: IndexedDocumentSnapshot,
	startNodeIndex: number,
	startLayoutIndex: number,
	initialRect: ViewportRect,
	transform: FrameTransform,
): ViewportRect | null {
	let visible: ViewportRect | null = initialRect;
	if (visible.width <= 0 || visible.height <= 0) return null;

	const parentIndices = indexed.doc.nodes.parentIndex;
	if (!parentIndices) return visible;

	let effectivePosition = styleString(indexed, startLayoutIndex, STYLE_POSITION) || "static";
	let cursor = parentIndices[startNodeIndex];

	while (cursor !== undefined && cursor >= 0 && visible !== null) {
		const ancestorLayout = indexed.layoutByNodeIndex.get(cursor);
		if (ancestorLayout !== undefined) {
			const ancestorPos = styleString(indexed, ancestorLayout, STYLE_POSITION) || "static";
			const createsFixedBlock = establishesFixedContainingBlock(indexed, ancestorLayout);

			// Respect CSS containing-block escape rules so position:fixed/absolute overlays inside
			// overflow:hidden wrappers are not falsely rejected as clipped.
			let appliesClip = true;
			if (effectivePosition === "fixed") {
				if (!createsFixedBlock) {
					appliesClip = false;
				} else {
					effectivePosition = ancestorPos;
				}
			} else if (effectivePosition === "absolute") {
				if (ancestorPos === "static" && !createsFixedBlock) {
					appliesClip = false;
				} else {
					effectivePosition = ancestorPos;
				}
			} else {
				effectivePosition = ancestorPos;
			}

			if (appliesClip) {
				const clipX = CLIPPING_OVERFLOW[styleString(indexed, ancestorLayout, STYLE_OVERFLOW_X)] === true;
				const clipY = CLIPPING_OVERFLOW[styleString(indexed, ancestorLayout, STYLE_OVERFLOW_Y)] === true;
				if (clipX || clipY) {
					const box = paddingBoxInViewport(indexed, ancestorLayout, transform);
					if (box) {
						const clipRect: ViewportRect = {
							x: clipX ? box.x : visible.x,
							y: clipY ? box.y : visible.y,
							width: clipX ? box.width : visible.width,
							height: clipY ? box.height : visible.height,
						};
						visible = intersectRects(visible, clipRect);
					}
				}
			}
		}
		cursor = parentIndices[cursor];
	}

	return visible;
}

/**
 * Compute main-frame viewport geometry and viewport intersection for one node in `indexed`.
 * Pure function over snapshot data; zero CDP calls.
 */
export function computeElementGeometry(
	indexed: IndexedDocumentSnapshot,
	nodeIndex: number,
	transform: FrameTransform,
	mainViewport: ViewportRect,
): ElementViewportGeometry | null {
	const nodeType = indexed.doc.nodes.nodeType?.[nodeIndex];
	if (nodeType === NODE_TYPE_DOCUMENT) {
		return {
			x: transform.originX,
			y: transform.originY,
			width: mainViewport.width,
			height: mainViewport.height,
			inViewport: transform.clip !== null,
		};
	}

	let targetNodeIndex = nodeIndex;
	let layoutIdx = indexed.layoutByNodeIndex.get(targetNodeIndex);
	if (layoutIdx === undefined && nodeType === NODE_TYPE_TEXT) {
		const parentIdx = indexed.doc.nodes.parentIndex?.[targetNodeIndex];
		if (parentIdx !== undefined && parentIdx >= 0) {
			targetNodeIndex = parentIdx;
			layoutIdx = indexed.layoutByNodeIndex.get(targetNodeIndex);
		}
	}
	if (layoutIdx === undefined) return null;

	const bounds = indexed.doc.layout.bounds[layoutIdx];
	if (!bounds) return null;
	const [bx = 0, by = 0, bw = 0, bh = 0] = bounds;
	const rect: ViewportRect = {
		x: transform.originX + (bx - indexed.scrollOffsetX),
		y: transform.originY + (by - indexed.scrollOffsetY),
		width: bw,
		height: bh,
	};

	if (bw <= 0 || bh <= 0 || transform.clip === null) {
		return { ...rect, inViewport: false };
	}

	const unclipped = clipVisibleRectByAncestors(indexed, targetNodeIndex, layoutIdx, rect, transform);
	const inViewport = unclipped !== null && intersectRects(unclipped, transform.clip) !== null;
	return { ...rect, inViewport };
}

function parseSessionSnapshot(raw: Protocol.DOMSnapshot.CaptureSnapshotResponse): ParsedSessionSnapshot {
	const docs = raw.documents.map(doc => indexDocumentSnapshot(doc, raw.strings));
	const docByFrameId = new Map<string, IndexedDocumentSnapshot>();
	const parentDocByChildDocIndex = new Map<number, { parent: IndexedDocumentSnapshot; ownerNodeIndex: number }>();

	for (const indexed of docs) {
		if (indexed.frameId) docByFrameId.set(indexed.frameId, indexed);
		for (const [childDocIdx, ownerNodeIndex] of indexed.ownerNodeByContentDocIndex) {
			parentDocByChildDocIndex.set(childDocIdx, { parent: indexed, ownerNodeIndex });
		}
	}

	return { docs, docByFrameId, parentDocByChildDocIndex };
}

/** Collect `frames` plus every ancestor back to `mainFrame` so OOPIF transform chains are complete. */
function collectFrameLineage(mainFrame: Frame, frames: readonly Frame[]): Frame[] {
	const seen = new Set<Frame>([mainFrame]);
	const ordered: Frame[] = [mainFrame];
	const addWithAncestors = (frame: Frame): void => {
		if (seen.has(frame)) return;
		const parent = frame.parentFrame();
		if (parent) addWithAncestors(parent);
		if (!seen.has(frame)) {
			seen.add(frame);
			ordered.push(frame);
		}
	};
	for (const frame of frames) addWithAncestors(frame);
	return ordered;
}

/**
 * Capture batch viewport geometry for every frame in `frames` in one parallel CDP wave:
 * - 1 `Page.getLayoutMetrics` on the main frame
 * - 1 `DOMSnapshot.captureSnapshot` per distinct `CDPSession` (main + OOPIFs)
 * - 1 `DOM.getFrameOwner` per OOPIF boundary
 *
 * Emits zero `DOM.resolveNode` calls and awaits zero `requestAnimationFrame` ticks.
 */
export async function capturePageElementGeometry(
	page: Page,
	frames: readonly Frame[],
	signal?: AbortSignal,
): Promise<PageElementGeometry> {
	const mainFrame = page.mainFrame();
	const lineage = collectFrameLineage(mainFrame, frames);

	const sessions = new Set<CDPSession>();
	const oopifBoundaries: Array<{ frame: Frame; parent: Frame }> = [];
	for (const frame of lineage) {
		sessions.add(frame.client);
		const parent = frame.parentFrame();
		if (parent && parent.client !== frame.client) {
			oopifBoundaries.push({ frame, parent });
		}
	}

	const sessionSnapshots = new Map<CDPSession, ParsedSessionSnapshot>();
	const oopifOwnerBackendIds = new Map<Frame, number>();

	const layoutPromise = untilAborted(signal, () => mainFrame.client.send("Page.getLayoutMetrics"));
	const snapshotPromises = [...sessions].map(async session => {
		try {
			const response = await untilAborted(signal, () =>
				session.send("DOMSnapshot.captureSnapshot", {
					computedStyles: [...GEOMETRY_COMPUTED_STYLES],
					includeDOMRects: true,
				}),
			);
			sessionSnapshots.set(session, parseSessionSnapshot(response));
		} catch (error) {
			if (signal?.aborted) throw error;
			// Main-frame snapshot failure must surface; a detached child OOPIF session is skipped.
			if (session === mainFrame.client) throw error;
		}
	});
	const ownerPromises = oopifBoundaries.map(async ({ frame, parent }) => {
		try {
			const owner = await untilAborted(signal, () =>
				parent.client.send("DOM.getFrameOwner", { frameId: frame._id }),
			);
			if (owner.backendNodeId !== undefined) {
				oopifOwnerBackendIds.set(frame, owner.backendNodeId);
			}
		} catch (error) {
			if (signal?.aborted) throw error;
		}
	});

	const [layoutMetrics] = await Promise.all([layoutPromise, ...snapshotPromises, ...ownerPromises]);

	const vw = layoutMetrics.cssVisualViewport?.clientWidth || layoutMetrics.cssLayoutViewport?.clientWidth || 0;
	const vh = layoutMetrics.cssVisualViewport?.clientHeight || layoutMetrics.cssLayoutViewport?.clientHeight || 0;
	const mainViewport: ViewportRect = { x: 0, y: 0, width: vw, height: vh };

	const frameEntries = new Map<Frame, { doc: IndexedDocumentSnapshot; transform: FrameTransform }>();

	const mainSessionSnap = sessionSnapshots.get(mainFrame.client);
	const mainDoc = mainSessionSnap?.docByFrameId.get(mainFrame._id) ?? mainSessionSnap?.docs[0];
	if (mainDoc) {
		frameEntries.set(mainFrame, {
			doc: mainDoc,
			transform: {
				originX: 0,
				originY: 0,
				clip: vw > 0 && vh > 0 ? mainViewport : null,
			},
		});
	}

	// `lineage` is topologically ordered (parents precede children).
	for (const frame of lineage) {
		if (frame === mainFrame) continue;
		const parent = frame.parentFrame();
		if (!parent) continue;
		const parentEntry = frameEntries.get(parent);
		if (!parentEntry) continue;

		const sessionSnap = sessionSnapshots.get(frame.client);
		if (!sessionSnap) continue;
		const doc =
			sessionSnap.docByFrameId.get(frame._id) ?? (frame.client !== parent.client ? sessionSnap.docs[0] : undefined);
		if (!doc) continue;

		let ownerNodeIndex: number | undefined;
		if (frame.client === parent.client) {
			const docIdx = sessionSnap.docs.indexOf(doc);
			const link = docIdx >= 0 ? sessionSnap.parentDocByChildDocIndex.get(docIdx) : undefined;
			if (link && link.parent === parentEntry.doc) {
				ownerNodeIndex = link.ownerNodeIndex;
			}
		} else {
			const ownerBackendId = oopifOwnerBackendIds.get(frame);
			if (ownerBackendId !== undefined) {
				ownerNodeIndex = parentEntry.doc.nodeByBackendId.get(ownerBackendId);
			}
		}

		if (ownerNodeIndex === undefined) continue;
		const transform = computeChildFrameTransform(parentEntry.doc, ownerNodeIndex, parentEntry.transform);
		if (!transform) continue;
		frameEntries.set(frame, { doc, transform });
	}

	return {
		lookup(frame: Frame, backendNodeId: number): ElementViewportGeometry | null {
			const entry = frameEntries.get(frame);
			if (!entry) return null;
			const nodeIndex = entry.doc.nodeByBackendId.get(backendNodeId);
			if (nodeIndex === undefined) return null;
			return computeElementGeometry(entry.doc, nodeIndex, entry.transform, mainViewport);
		},
	};
}
