import { untilAborted } from "@oh-my-pi/pi-utils";
import type { Frame, JSHandle, Realm } from "puppeteer-core";
import { untilAbortedOrReleased } from "./op-timeouts";

declare module "puppeteer-core" {
	interface Frame {
		/** Puppeteer's isolated JavaScript realm (`@internal` upstream), immune to page-world overrides. */
		isolatedRealm(): Realm;
		/** Loader of the document the frame currently shows (`@internal` upstream). */
		readonly _loaderId: string;
	}
	interface Realm {
		/** Resolve a CDP backend node id in this realm (`@internal` upstream). */
		adoptBackendNode(backendNodeId: number): Promise<JSHandle>;
	}
}

/** Observed AX element identity; `loaderId` guards against cross-document backendNodeId reuse. */
export interface ObservedNodeRef {
	readonly frame: Frame;
	readonly backendNodeId: number;
	readonly loaderId: string;
}

/** Main-frame viewport bounding box in CSS pixels (matching `ElementHandle.boundingBox()`). */
export interface ViewportBox {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

interface FrameCssTransform {
	readonly offsetX: number;
	readonly offsetY: number;
	readonly scaleX: number;
	readonly scaleY: number;
}

interface GroupedEntry {
	readonly index: number;
	readonly backendNodeId: number;
}

interface FrameBatchGroup {
	readonly frame: Frame;
	readonly loaderId: string;
	readonly entries: GroupedEntry[];
}

/** Upper bound on handles passed as variadic arguments to a single `Runtime.callFunctionOn` call. */
const BATCH_CHUNK_SIZE = 512;

const IDENTITY_TRANSFORM: FrameCssTransform = { offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1 };

function groupByFrameAndLoader(nodes: readonly ObservedNodeRef[]): FrameBatchGroup[] {
	const groups = new Map<Frame, Map<string, FrameBatchGroup>>();
	for (let index = 0; index < nodes.length; index++) {
		const node = nodes[index]!;
		// Reject immediately when the frame has already committed a different document.
		if (node.frame._loaderId !== node.loaderId) continue;
		let byLoader = groups.get(node.frame);
		if (!byLoader) {
			byLoader = new Map();
			groups.set(node.frame, byLoader);
		}
		let group = byLoader.get(node.loaderId);
		if (!group) {
			group = { frame: node.frame, loaderId: node.loaderId, entries: [] };
			byLoader.set(node.loaderId, group);
		}
		group.entries.push({ index, backendNodeId: node.backendNodeId });
	}
	const out: FrameBatchGroup[] = [];
	for (const byLoader of groups.values()) {
		for (const group of byLoader.values()) out.push(group);
	}
	return out;
}

/**
 * Resolve one chunk of backend node ids in `group.frame.isolatedRealm()` via pipelined CDP
 * `DOM.resolveNode` calls, run `evaluateChunk` once in the isolated world with all resolved
 * handles, and enforce `loaderId` identity before, during, and after the evaluation.
 */
async function evaluateFrameChunk<T>(
	group: FrameBatchGroup,
	chunk: readonly GroupedEntry[],
	signal: AbortSignal | undefined,
	evaluateChunk: (realm: Realm, handles: Array<JSHandle | null>) => Promise<T[]>,
): Promise<T[] | null> {
	if (group.frame._loaderId !== group.loaderId) return null;
	const realm = group.frame.isolatedRealm();
	const disposeHandles = (list: ReadonlyArray<JSHandle | null>): Promise<unknown> =>
		Promise.all(list.map(handle => handle?.dispose().catch(() => undefined)));
	const handles = await untilAbortedOrReleased(
		signal,
		Promise.all(chunk.map(entry => realm.adoptBackendNode(entry.backendNodeId).catch(() => null))),
		disposeHandles,
	);
	try {
		if (group.frame._loaderId !== group.loaderId) return null;
		const values = await untilAborted(signal, () => evaluateChunk(realm, handles));
		if (group.frame._loaderId !== group.loaderId) return null;
		return values;
	} catch (error) {
		if (signal?.aborted) throw error;
		return null;
	} finally {
		await disposeHandles(handles);
	}
}

async function runFrameBatches<T>(
	nodes: readonly ObservedNodeRef[],
	defaultValue: T,
	signal: AbortSignal | undefined,
	evaluateChunk: (realm: Realm, handles: Array<JSHandle | null>) => Promise<T[]>,
): Promise<T[]> {
	const results = Array.from({ length: nodes.length }, () => defaultValue);
	const groups = groupByFrameAndLoader(nodes);
	await Promise.all(
		groups.map(async group => {
			if (group.frame._loaderId !== group.loaderId) return;
			const chunks: GroupedEntry[][] = [];
			for (let offset = 0; offset < group.entries.length; offset += BATCH_CHUNK_SIZE) {
				chunks.push(group.entries.slice(offset, offset + BATCH_CHUNK_SIZE));
			}
			const chunkResults = await Promise.all(
				chunks.map(chunk => evaluateFrameChunk(group, chunk, signal, evaluateChunk)),
			);
			if (group.frame._loaderId !== group.loaderId) return;
			for (let c = 0; c < chunks.length; c++) {
				const values = chunkResults[c];
				if (!values) continue;
				const chunk = chunks[c]!;
				for (let i = 0; i < chunk.length; i++) {
					const val = values[i];
					if (val !== undefined) results[chunk[i]!.index] = val;
				}
			}
		}),
	);
	return results;
}

/**
 * Determine viewport intersection for a batch of observed elements using Chromium's own
 * `IntersectionObserver` (one observer per frame chunk instead of one sequential VSync frame
 * per element). Preserves native handling of transformed iframes, `clip-path`, overflow clips,
 * page zoom, Shadow DOM, and cross-origin OOPIFs while enforcing `loaderId` document identity.
 */
export async function batchCheckInViewport(
	nodes: readonly ObservedNodeRef[],
	signal?: AbortSignal,
): Promise<boolean[]> {
	if (nodes.length === 0) return [];
	return await runFrameBatches<boolean>(nodes, false, signal, (realm, handles) =>
		realm.evaluate(
			(...rawNodes: unknown[]) => {
				const pageGlobal = globalThis as unknown as {
					document: { documentElement: Element | null };
					Element: new () => Element;
					IntersectionObserver: new (
						callback: (entries: Array<{ target: Element; intersectionRatio: number }>) => void,
					) => {
						observe(target: Element): void;
						disconnect(): void;
					};
				};
				const doc = pageGlobal.document;
				const out = Array.from({ length: rawNodes.length }, () => false);
				const targets: Array<{ index: number; element: Element }> = [];
				const unique = new Set<Element>();

				for (let i = 0; i < rawNodes.length; i++) {
					const raw = rawNodes[i] as {
						nodeType?: number;
						parentElement?: Element | null;
						isConnected?: boolean;
						ownerDocument?: unknown;
					} | null;
					if (!raw) continue;
					let element: unknown;
					if (raw.nodeType === 3) {
						element = raw.parentElement;
					} else if (raw.nodeType === 9) {
						element = doc.documentElement;
					} else {
						element = raw;
					}
					if (!(element instanceof pageGlobal.Element)) continue;
					const candidate = element as unknown as { isConnected?: boolean; ownerDocument?: unknown };
					if (!candidate.isConnected || candidate.ownerDocument !== doc) continue;
					targets.push({ index: i, element });
					unique.add(element);
				}
				if (targets.length === 0) return out;

				const { promise, resolve } = Promise.withResolvers<boolean[]>();
				const seen = new Map<Element, boolean>();
				const observer = new pageGlobal.IntersectionObserver(entries => {
					for (const entry of entries) seen.set(entry.target, entry.intersectionRatio > 0);
					observer.disconnect();
					for (const target of targets) out[target.index] = seen.get(target.element) === true;
					resolve(out);
				});
				for (const element of unique) observer.observe(element);
				return promise;
			},
			...handles,
		),
	);
}

async function resolveFrameCssTransform(
	frame: Frame,
	cache: Map<Frame, Promise<FrameCssTransform | null>>,
	signal: AbortSignal | undefined,
): Promise<FrameCssTransform | null> {
	const existing = cache.get(frame);
	if (existing) return await existing;

	const parent = frame.parentFrame();
	if (!parent) {
		const rootPromise = Promise.resolve(IDENTITY_TRANSFORM);
		cache.set(frame, rootPromise);
		return IDENTITY_TRANSFORM;
	}

	const promise = (async (): Promise<FrameCssTransform | null> => {
		const parentTransform = await resolveFrameCssTransform(parent, cache, signal);
		if (!parentTransform) return null;
		const owner = await untilAbortedOrReleased(
			signal,
			frame.frameElement().catch(() => null),
			late => late?.dispose().catch(() => undefined) ?? Promise.resolve(),
		);
		if (!owner) return null;
		try {
			const local = await untilAborted(signal, () =>
				owner.evaluate(el => {
					const element = el as unknown as {
						getClientRects(): ArrayLike<unknown>;
						getBoundingClientRect(): { left: number; top: number; width: number; height: number };
						offsetWidth?: number;
						offsetHeight?: number;
					};
					if (element.getClientRects().length === 0) return null;
					const rect = element.getBoundingClientRect();
					const win = globalThis as unknown as {
						getComputedStyle(target: unknown): {
							borderLeftWidth: string;
							borderTopWidth: string;
							paddingLeft: string;
							paddingTop: string;
						};
					};
					const style = win.getComputedStyle(el);
					const scaleX =
						typeof element.offsetWidth === "number" && element.offsetWidth > 0
							? rect.width / element.offsetWidth
							: 1;
					const scaleY =
						typeof element.offsetHeight === "number" && element.offsetHeight > 0
							? rect.height / element.offsetHeight
							: 1;
					const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
					const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
					const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
					const paddingTop = Number.parseFloat(style.paddingTop) || 0;
					return {
						offsetX: rect.left + (borderLeft + paddingLeft) * scaleX,
						offsetY: rect.top + (borderTop + paddingTop) * scaleY,
						scaleX,
						scaleY,
					};
				}),
			);
			if (!local) return null;
			return {
				offsetX: parentTransform.offsetX + local.offsetX * parentTransform.scaleX,
				offsetY: parentTransform.offsetY + local.offsetY * parentTransform.scaleY,
				scaleX: parentTransform.scaleX * local.scaleX,
				scaleY: parentTransform.scaleY * local.scaleY,
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			return null;
		} finally {
			await owner.dispose().catch(() => undefined);
		}
	})();

	cache.set(frame, promise);
	return await promise;
}

/**
 * Compute main-frame CSS-pixel bounding boxes for a batch of observed elements using Chromium's
 * CSSOM `getBoundingClientRect()` (one batched evaluation per frame chunk plus one cached
 * ancestor transform per iframe). Preserves exact CSS pixels under browser page zoom and
 * transformed iframes while enforcing `loaderId` document identity.
 */
export async function batchBoundingBoxes(
	nodes: readonly ObservedNodeRef[],
	signal?: AbortSignal,
): Promise<Array<ViewportBox | null>> {
	if (nodes.length === 0) return [];
	const transformCache = new Map<Frame, Promise<FrameCssTransform | null>>();
	const uniqueFrames = new Set<Frame>();
	for (const node of nodes) {
		if (node.frame._loaderId === node.loaderId) uniqueFrames.add(node.frame);
	}

	const frameTransforms = new Map<Frame, FrameCssTransform>();
	const [localBoxes] = await Promise.all([
		runFrameBatches<ViewportBox | null>(nodes, null, signal, (realm, handles) =>
			realm.evaluate(
				(...rawNodes: unknown[]) => {
					const pageGlobal = globalThis as unknown as {
						document: unknown;
						Element: new () => Element;
					};
					const doc = pageGlobal.document;
					return rawNodes.map(rawNode => {
						const raw = rawNode as {
							nodeType?: number;
							parentElement?: Element | null;
						} | null;
						if (!raw) return null;
						const element = raw.nodeType === 3 ? raw.parentElement : raw;
						if (!(element instanceof pageGlobal.Element)) return null;
						const el = element as unknown as {
							isConnected?: boolean;
							ownerDocument?: unknown;
							getClientRects(): ArrayLike<unknown>;
							getBoundingClientRect(): { x: number; y: number; width: number; height: number };
						};
						if (!el.isConnected || el.ownerDocument !== doc) return null;
						if (el.getClientRects().length === 0) return null;
						const rect = el.getBoundingClientRect();
						return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
					});
				},
				...handles,
			),
		),
		Promise.all(
			[...uniqueFrames].map(async frame => {
				const transform = await resolveFrameCssTransform(frame, transformCache, signal);
				if (transform) frameTransforms.set(frame, transform);
			}),
		),
	]);

	return localBoxes.map((box, index) => {
		if (!box) return null;
		const node = nodes[index]!;
		if (node.frame._loaderId !== node.loaderId) return null;
		const transform = frameTransforms.get(node.frame);
		if (!transform) return null;
		return {
			x: transform.offsetX + box.x * transform.scaleX,
			y: transform.offsetY + box.y * transform.scaleY,
			width: box.width * transform.scaleX,
			height: box.height * transform.scaleY,
		};
	});
}
