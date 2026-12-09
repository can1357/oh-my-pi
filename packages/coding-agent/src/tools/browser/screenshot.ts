import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type * as Zlib from "node:zlib";

let zlibCache: typeof Zlib | undefined;
function inflateSync(buf: Zlib.InputType): Buffer {
	if (!zlibCache) zlibCache = require("node:zlib") as typeof Zlib;
	return zlibCache.inflateSync(buf);
}

import { deliveredImageSize, fitLongEdge, type ImageSize } from "@oh-my-pi/pi-catalog/compat/image-tokenization";
import { logger, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import { shortenPath } from "../../utils/render-utils";
import { resolveToCwd } from "../path-utils";
import { ToolError } from "../tool-errors";
import type {
	CDPSession,
	ElementHandle,
	ElementScreenshotOptions,
	Page,
	ScreenshotOptions as PuppeteerScreenshotOptions,
} from "puppeteer-core";
import {
	DEFAULT_MIN_DIMENSION,
	paddedMapping,
	type ResizedImage,
	readImageHeaderDimensions,
	resizeImage,
} from "../../utils/image-resize";
import { encodeRawPng, PNG_SIGNATURE } from "../../utils/png-encode";
import { throwIfAborted } from "../tool-errors";
import { untilAbortedOrReleased } from "./op-timeouts";
import type { PointerFrame, PointerSpace } from "./pointer-space";
import type { RunOutput } from "./run-output";
import type { ScreenshotLimits, ScreenshotResult, SessionSnapshot } from "./tab-protocol";

/** Options accepted by tab.screenshot(). */
export interface ScreenshotOptions {
	selector?: string;
	fullPage?: boolean;
	silent?: boolean;
	annotate?: boolean;
	format?: ScreenshotFormat;
	quality?: number;
	ifChanged?: boolean;
	threshold?: number;
	/** Save the full-size capture to this path (relative to the session cwd) instead of a temp file. */
	path?: string;
}

/** Encodings tab.screenshot() can capture in. */
export type ScreenshotFormat = "png" | "jpeg" | "webp";

/** Options shared by Puppeteer and the in-process page facades. */
export type PageScreenshotOptions = Pick<
	PuppeteerScreenshotOptions,
	"encoding" | "fullPage" | "path" | "quality" | "type"
>;

const SCREENSHOT_FORMATS: readonly ScreenshotFormat[] = ["png", "jpeg", "webp"];
const SCREENSHOT_OPTION_KEYS = [
	"selector",
	"fullPage",
	"silent",
	"annotate",
	"format",
	"quality",
	"ifChanged",
	"threshold",
	"path",
] as const satisfies readonly (keyof ScreenshotOptions)[];
const PAGE_SCREENSHOT_OPTION_KEYS = [
	"encoding",
	"fullPage",
	"path",
	"quality",
	"type",
] as const satisfies readonly (keyof PageScreenshotOptions)[];

/** Validate facade options, allowing an extra option that the backend honors. */
export function validatePageScreenshotOptions(
	opts: PageScreenshotOptions,
	backend: string,
	extraOption?: string,
): void {
	for (const [key, value] of Object.entries(opts)) {
		// Puppeteer treats an option set to undefined as omitted.
		if (value === undefined || key === extraOption) continue;
		if (!PAGE_SCREENSHOT_OPTION_KEYS.some(option => option === key)) {
			throw new ToolError(
				`page.screenshot() option ${JSON.stringify(key)} is not supported on the ${backend} backend`,
			);
		}
	}
	if (opts.encoding !== undefined && opts.encoding !== "binary" && opts.encoding !== "base64") {
		throw new ToolError('page.screenshot() encoding must be "binary" or "base64"');
	}
	if (opts.fullPage !== undefined && typeof opts.fullPage !== "boolean") {
		throw new ToolError("page.screenshot() fullPage must be a boolean");
	}
	if (opts.path !== undefined && (typeof opts.path !== "string" || !opts.path)) {
		throw new ToolError("page.screenshot() path must be a non-empty file path");
	}
	if (opts.type !== undefined && !SCREENSHOT_FORMATS.includes(opts.type)) {
		throw new ToolError(`page.screenshot() type must be one of ${SCREENSHOT_FORMATS.join(", ")}`);
	}
}

/** Use the explicit image type, or infer it from the resolved destination. */
export function pageScreenshotType(dest: string | undefined, type?: ScreenshotFormat): ScreenshotFormat {
	if (type !== undefined) return type;
	switch (dest === undefined ? "" : path.extname(dest).toLowerCase()) {
		case ".jpg":
		case ".jpeg":
			return "jpeg";
		case ".webp":
			return "webp";
		default:
			return "png";
	}
}

/** The MIME type of a capture in `format`. */
export function screenshotMime(format: ScreenshotFormat): ScreenshotCapture["mimeType"] {
	return format === "jpeg" ? "image/jpeg" : format === "webp" ? "image/webp" : "image/png";
}

/** Refuse a screenshot option the capture would silently ignore (an unknown key or format). */
export function validateScreenshotOptions(opts: ScreenshotOptions): void {
	for (const key in opts) {
		if (!(SCREENSHOT_OPTION_KEYS as readonly string[]).includes(key)) {
			throw new ToolError(
				`tab.screenshot() has no ${JSON.stringify(key)} option; it takes ${SCREENSHOT_OPTION_KEYS.join(", ")}`,
			);
		}
	}
	if (opts.format !== undefined && !SCREENSHOT_FORMATS.includes(opts.format)) {
		throw new ToolError(`tab.screenshot() format must be one of ${SCREENSHOT_FORMATS.join(", ")}`);
	}
	if (opts.path !== undefined && (typeof opts.path !== "string" || !opts.path)) {
		throw new ToolError("tab.screenshot() path must be a non-empty file path");
	}
}

/** Stateful screenshot result returned when change detection is enabled. */
export interface ScreenshotChangeResult {
	path?: string;
	changed: boolean;
	revision: number;
	pixelChangeRatio: number;
}

/** A previous PNG capture and its monotonic scope-local revision. */
export interface ScreenshotHistory {
	png: Uint8Array;
	revision: number;
}

/** Options accepted by tab.diffScreenshot(). */
export interface DiffScreenshotOptions {
	threshold?: number;
	output?: string;
}

/** Pixel-diff summary returned by tab.diffScreenshot(). */
export interface DiffScreenshotResult {
	pixelChangeRatio: number;
	changed: boolean;
	diffPath: string;
}

/** PDF margins accepted by tab.pdf(). */
export interface PdfMargin {
	top?: string | number;
	bottom?: string | number;
	left?: string | number;
	right?: string | number;
}

/** Options accepted by tab.pdf(). */
export interface PdfOptions {
	path?: string;
	format?: "letter" | "legal" | "tabloid" | "ledger" | "a0" | "a1" | "a2" | "a3" | "a4" | "a5" | "a6";
	landscape?: boolean;
	scale?: number;
	printBackground?: boolean;
	margin?: PdfMargin;
	pageRanges?: string;
}

/** One numbered interactive element rendered over an annotated screenshot. */
export interface ScreenshotAnnotationTarget {
	id: number;
	role: string;
	name?: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Decoded 8-bit PNG pixels in RGBA order. */
export interface DecodedPng {
	width: number;
	height: number;
	pixels: Uint8Array;
}

interface AnnotationElement {
	style: { cssText: string };
	textContent: string | null;
	setAttribute(name: string, value: string): void;
	appendChild(child: AnnotationElement): void;
	remove(): void;
}

interface AnnotationDocument {
	documentElement: { appendChild(child: AnnotationElement): void };
	createElement(tag: string): AnnotationElement;
	querySelector(selector: string): AnnotationElement | null;
}

/** What a browser screenshot covers, which sets the CSS pixel space its image coordinates map to. */
export type ScreenshotArea = "viewport" | "page" | "element";

/** One capture for {@link emitScreenshot} to size, store and show. */
export interface ScreenshotCapture {
	/** The capture as the browser encoded it, at device resolution. */
	bytes: Uint8Array;
	mimeType: "image/png" | "image/jpeg" | "image/webp";
	area: ScreenshotArea;
	/** Capture pixels per CSS pixel; `undefined` when the surface could not report it. */
	scale: number | undefined;
	/** Store `bytes` rather than the model-visible image even without `browser.screenshotDir` (an explicit `format`). */
	keepCapture?: boolean;
	/** Absolute file to store the full-size capture in (`screenshot({path})`); implies keeping the capture. */
	path?: string;
	/** Captured through a frame handle: filed as a frame screenshot. */
	inFrame?: boolean;
	/** Store the capture without showing it. */
	silent?: boolean;
	/** Lines shown under the screenshot's own (annotation legend, surface caveats). */
	notes?: readonly string[];
}

/** Where {@link emitScreenshot} files and shows a capture: one run of one tab. */
export interface ScreenshotRun {
	session: SessionSnapshot;
	/** The run's displays; a shown capture adds its line and image. */
	output: RunOutput;
	/** The run's screenshot list; every stored capture joins it. */
	screenshots: ScreenshotResult[];
	/** The tab's pointer space; a shown viewport capture sets what its positions mean. */
	pointer: PointerSpace;
}

/** Resolve the history bucket for a page, full-page, or selector capture. */
export function screenshotScope(opts: ScreenshotOptions): string {
	if (opts.selector) return `selector:${opts.selector}`;
	return opts.fullPage ? "fullPage" : "page";
}

/** The CSS pixel space a page, full-page, or selector capture maps to. */
export function screenshotArea(opts: ScreenshotOptions): ScreenshotArea {
	if (opts.selector) return "element";
	return opts.fullPage ? "page" : "viewport";
}

/** Validate and normalize a changed-pixel ratio threshold. */
export function screenshotThreshold(value: number | undefined): number {
	if (value === undefined) return 0;
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		throw new ToolError("Screenshot threshold must be a finite number from 0 to 1");
	}
	return value;
}

/** Validate JPEG/WebP quality and reject quality on PNG captures. */
export function screenshotQuality(opts: ScreenshotOptions): number | undefined {
	if (opts.quality === undefined) return undefined;
	if (opts.format !== "jpeg" && opts.format !== "webp") {
		throw new ToolError('Screenshot quality is only valid with format: "jpeg" or "webp"');
	}
	if (!Number.isInteger(opts.quality) || opts.quality < 0 || opts.quality > 100) {
		throw new ToolError("Screenshot quality must be an integer from 0 to 100");
	}
	return opts.quality;
}

/**
 * Longest edge of a model-visible screenshot: the most an Anthropic request carrying more than 20 images
 * allows per image. The provider boundary shrinks a larger one to it without the tool hearing of it, which
 * would move every position read off the image.
 */
const SCREENSHOT_MAX_EDGE = 2000;

/** The CSS space positions on a full-page or element capture map to. */
const SCREENSHOT_AREA_TARGET = {
	page: "CSS pixels from the page's top-left corner (tab.clickAt takes viewport positions)",
	element: "CSS pixels from the element's top-left corner",
} as const;

/**
 * The longest edge a capture of `size` CSS pixels is resized to. The model sees it in CSS pixels where the
 * tool cap, the host's edge cap and the model's own resize all allow, and at the largest size they pass
 * otherwise: each would rescale a larger image after its size was reported.
 */
function modelVisibleEdge(size: ImageSize | undefined, limits: ScreenshotLimits | undefined): number {
	const cap = Math.min(SCREENSHOT_MAX_EDGE, limits?.maxEdge ?? SCREENSHOT_MAX_EDGE);
	// resizeImage enlarges or pads a capture under the vision floor, so it cannot stay in CSS pixels.
	if (!size || Math.min(size.width, size.height) < DEFAULT_MIN_DIMENSION) return cap;
	const capped = fitLongEdge(size, cap);
	const edge = Math.max(capped.width, capped.height);
	const delivered = limits?.tokenization && deliveredImageSize(limits.tokenization, capped, limits.detail);
	// A vendor that enlarges small images names a larger size; only a smaller one binds.
	return delivered ? Math.min(edge, Math.max(delivered.width, delivered.height)) : edge;
}

/**
 * Where the viewport lies on a capture of it taken at `scale` device pixels per CSS pixel, or `undefined`
 * when the image is the viewport in CSS pixels.
 */
function pointerFrame(resized: ResizedImage, scale: number): PointerFrame | undefined {
	if (!resized.originalWidth || !resized.originalHeight || !resized.width || !resized.height) return undefined;
	const viewport = {
		width: Math.round(resized.originalWidth / scale),
		height: Math.round(resized.originalHeight / scale),
	};
	// Padding edges are fractions of the image; the rectangle they bound is whole pixels.
	const content = resized.paddedContent ?? { left: 0, top: 0, right: 1, bottom: 1 };
	const width = Math.round((content.right - content.left) * resized.width);
	const height = Math.round((content.bottom - content.top) * resized.height);
	// A pixel of difference is the capture's device size rounding, not a scale.
	if (!resized.paddedContent && Math.abs(width - viewport.width) <= 1 && Math.abs(height - viewport.height) <= 1) {
		return undefined;
	}
	return {
		viewport,
		left: Math.round(content.left * resized.width),
		top: Math.round(content.top * resized.height),
		width,
		height,
	};
}

/** How positions on a capture map to CSS pixels, or `undefined` when its pixels already are CSS pixels. */
function coordinateNote(
	area: ScreenshotArea,
	scale: number | undefined,
	resized: ResizedImage,
	frame: PointerFrame | undefined,
): string | undefined {
	if (!resized.originalWidth || !resized.width) return undefined;
	if (scale === undefined) {
		return "The screenshot's scale to CSS pixels could not be read; target elements by selector or id rather than tab.clickAt.";
	}
	if (area === "viewport") {
		if (!frame) return undefined;
		// No scale factor: a rounded one invites multiplying page positions by it, which lands pixels off.
		return `This image is the ${frame.viewport.width}x${frame.viewport.height} viewport rescaled: clickAt, mouseMove and drag points are positions on this image. Pass {css: true} with a position measured on the page (box, evaluate) instead of rescaling it.`;
	}
	const target = SCREENSHOT_AREA_TARGET[area];
	if (resized.paddedContent) return paddedMapping(resized, resized.paddedContent, scale, target);
	const factor = (resized.originalWidth / resized.width / scale).toFixed(2);
	return factor === "1.00" ? undefined : `Multiply image coordinates by ${factor} to get ${target}.`;
}

/**
 * Size a capture for the model, store it, and show it in the run's output.
 *
 * The model-visible image is in CSS pixels wherever the session's model takes the capture at that size, so a
 * position read off it is a position on the page. Its line says the size the model sees, the kept capture's
 * path, and, only when the image's pixels are not CSS pixels, how its positions map. A shown viewport
 * capture also sets the tab's pointer space, which does that mapping for the pointer helpers.
 *
 * @returns the stored file: the capture when it is kept (`browser.screenshotDir`, `keepCapture`), else the
 * model-visible image.
 * @throws ToolAbortError when `signal` aborts before the capture is stored or shown.
 */
export async function emitScreenshot(
	capture: ScreenshotCapture,
	run: ScreenshotRun,
	signal?: AbortSignal,
): Promise<string> {
	const { session } = run;
	const scale = capture.scale !== undefined && capture.scale > 0 ? capture.scale : undefined;
	const header = readImageHeaderDimensions(capture.bytes);
	// An unread scale leaves the capture's own pixels as the nearest thing to its CSS size.
	const density = scale ?? 1;
	const edge = modelVisibleEdge(
		header && { width: Math.round(header.width / density), height: Math.round(header.height / density) },
		session.screenshotLimits,
	);
	// Within the byte budget every tool image gets: encoding quality gives way before the image's size does.
	const resized = await resizeImage(
		{ bytes: capture.bytes, mimeType: capture.mimeType },
		{ maxWidth: edge, maxHeight: edge, jpegQuality: 70, excludeWebP: session.excludeWebP },
	);
	throwIfAborted(signal);
	const kept = capture.keepCapture === true || capture.path !== undefined || !!session.browserScreenshotDir;
	const saved = kept ? capture.bytes : resized.buffer;
	const mimeType = kept ? capture.mimeType : resized.mimeType;
	const ext = mimeType === "image/webp" ? "webp" : mimeType === "image/jpeg" ? "jpg" : "png";
	const dest =
		capture.path ??
		(session.browserScreenshotDir
			? path.join(
					session.browserScreenshotDir,
					`${capture.inFrame ? "frame-screenshot" : "screenshot"}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, -1)}.${ext}`,
				)
			: path.join(os.tmpdir(), `${capture.inFrame ? "omp-frame-sshots" : "omp-sshots"}-${Snowflake.next()}.${ext}`));
	await Bun.write(dest, saved);
	throwIfAborted(signal);
	run.screenshots.push({ dest, mimeType, bytes: saved.length, width: resized.width, height: resized.height });
	if (capture.silent) return dest;

	const frame = capture.area === "viewport" && scale !== undefined ? pointerFrame(resized, scale) : undefined;
	let line = `Screenshot ${resized.width}x${resized.height}`;
	if (kept) line += `, full size saved to ${shortenPath(dest)}`;
	line += ".";
	if (resized.decodeFailed) line += " The image decoder failed, so this is the original image.";
	const note = coordinateNote(capture.area, scale, resized, frame);
	if (note) line += ` ${note}`;
	run.output.push({ type: "text", text: [line, ...(capture.notes ?? [])].join("\n") });
	// `original`: the image is already sized for the model, and resizing it again would move its positions.
	run.output.push({ type: "image", data: resized.data, mimeType: resized.mimeType, detail: "original" });
	// The pointer helpers now read positions on this image, or CSS pixels when it is in them.
	if (capture.area === "viewport") run.pointer.use(frame);
	return dest;
}

/** How long a capture waits for the page to draw an animation frame before treating its renderer as stalled. */
const RENDER_FRAME_WAIT_MS = 1_500;
/** How long a capture of a stalled renderer may take before it fails with a named error. */
const STALLED_CAPTURE_MS = 5_000;

/**
 * Let pending style and layout changes paint before a capture. A hidden page (a
 * background tab, a minimized or fully covered window) runs no animation frames,
 * so the wait ends at once there, or as soon as the page turns hidden mid-wait.
 * Resolves `false` when a visible page drew no frame within {@link RENDER_FRAME_WAIT_MS}:
 * its compositor has stalled, and a capture that waits for a fresh frame would hang.
 */
async function waitForRenderFrame(page: Page, signal: AbortSignal | undefined): Promise<boolean> {
	return await untilAborted(signal, () =>
		page.evaluate(
			(waitMs: number) =>
				new Promise<boolean>(resolve => {
					const pageGlobal = globalThis as unknown as {
						document: {
							visibilityState: string;
							addEventListener(type: string, listener: () => void): void;
							removeEventListener(type: string, listener: () => void): void;
						};
						requestAnimationFrame(callback: () => void): number;
						setTimeout(callback: () => void, ms: number): number;
					};
					const { document } = pageGlobal;
					if (document.visibilityState === "hidden") return resolve(true);
					const finish = (drew: boolean): void => {
						document.removeEventListener("visibilitychange", done);
						resolve(drew);
					};
					const done = (): void => finish(true);
					document.addEventListener("visibilitychange", done);
					pageGlobal.requestAnimationFrame(done);
					pageGlobal.setTimeout(() => finish(false), waitMs);
				}),
			RENDER_FRAME_WAIT_MS,
		),
	);
}

/**
 * Capture once the page has drawn a frame. A renderer that drew none gets a capture
 * from the view (`fromSurface: false`), which needs no new frame, bounded so a dead
 * compositor fails fast with a named error instead of the op timeout.
 */
async function captureAfterFrame(
	page: Page,
	signal: AbortSignal | undefined,
	capture: (fromSurface: boolean | undefined) => Promise<Uint8Array>,
): Promise<Uint8Array> {
	if (await waitForRenderFrame(page, signal)) return await untilAborted(signal, () => capture(undefined));
	logger.debug("Browser screenshot: page drew no animation frame; capturing from the view");
	const { promise: stalled, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(
		() =>
			reject(
				new ToolError(
					`Screenshot failed: the page's renderer stopped drawing (no animation frame in ${RENDER_FRAME_WAIT_MS}ms and no capture in ${STALLED_CAPTURE_MS}ms). DOM helpers still work; reopen the tab with kill:true to get a fresh renderer.`,
				),
			),
		STALLED_CAPTURE_MS,
	);
	try {
		return await untilAborted(signal, () => Promise.race([capture(false), stalled]));
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Run `capture` while `page` is made to draw. Chromium stops drawing a hidden
 * page (a background tab, a minimized or covered window) shortly after its last
 * change, and `Page.captureScreenshot` waits for a fresh frame, so capturing such
 * a page would wait until the op times out. A DevTools screencast makes Chromium
 * draw the page for capture without showing or activating it and without changing
 * its visibility. A browser that refuses the screencast is captured without it.
 */
export async function whileDrawing<T>(
	page: Page,
	signal: AbortSignal | undefined,
	capture: () => Promise<T>,
): Promise<T> {
	let session: CDPSession | undefined;
	try {
		try {
			const screencast = await untilAbortedOrReleased(signal, page.createCDPSession(), late => late.detach());
			session = screencast;
			await untilAborted(signal, () =>
				screencast.send("Page.startScreencast", { format: "jpeg", quality: 1, maxWidth: 1, maxHeight: 1 }),
			);
		} catch (error) {
			signal?.throwIfAborted();
			logger.debug("Browser screenshot screencast unavailable; capturing without it", { error: String(error) });
		}
		return await capture();
	} finally {
		if (session) {
			await session.send("Page.stopScreencast").catch(() => undefined);
			await session.detach().catch(() => undefined);
		}
	}
}

/**
 * Capture a page or element screenshot without crossing the worker boundary.
 * Puppeteer hands back a plain `Uint8Array`, not a Node `Buffer`: encode it with
 * `.toBase64()`, never `.toString("base64")` (which serializes decimal bytes).
 */
export async function captureScreenshotBuffer(
	page: Page,
	opts: ScreenshotOptions,
	signal: AbortSignal | undefined,
	resolveSelector: (selector: string) => Promise<ElementHandle | null>,
	format: ScreenshotFormat = opts.format ?? "png",
): Promise<Uint8Array> {
	const quality = format === "png" ? undefined : screenshotQuality({ ...opts, format });
	if (opts.selector) {
		const handle = await resolveSelector(opts.selector);
		if (!handle) throw new ToolError("Screenshot selector did not resolve to an element");
		try {
			await untilAborted(signal, () =>
				handle.evaluate(el => {
					const target = el as unknown as {
						scrollIntoView: (options: { behavior: string; block: string; inline: string }) => void;
					};
					target.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
				}),
			).catch(() => undefined);
			return await captureAfterFrame(page, signal, fromSurface => {
				const shotOptions: ElementScreenshotOptions = { type: format, quality, scrollIntoView: false, fromSurface };
				return handle.screenshot(shotOptions);
			});
		} finally {
			await handle.dispose().catch(() => undefined);
		}
	}
	return await captureAfterFrame(page, signal, fromSurface =>
		page.screenshot({ type: format, quality, fullPage: opts.fullPage ?? false, fromSurface }),
	);
}

/** Page function (self-contained): draw numbered outlines for `payload.targets` under a root tagged with `payload.token`. */
export function installAnnotationOverlayInPage(payload: {
	token: string;
	targets: ScreenshotAnnotationTarget[];
}): void {
	const pageGlobal = globalThis as unknown as { document: AnnotationDocument };
	const doc = pageGlobal.document;
	const root = doc.createElement("div");
	root.setAttribute("data-omp-screenshot-annotations", payload.token);
	root.style.cssText = "position:absolute;left:0;top:0;z-index:2147483647;pointer-events:none";
	for (const target of payload.targets) {
		const outline = doc.createElement("div");
		outline.style.cssText = `position:absolute;left:${target.x}px;top:${target.y}px;width:${target.width}px;height:${target.height}px;box-sizing:border-box;border:2px solid #ff2bd6;background:rgba(255,43,214,.08)`;
		const label = doc.createElement("span");
		label.textContent = `[${target.id}]`;
		label.style.cssText =
			"position:absolute;left:-2px;top:-20px;padding:1px 4px;border:1px solid #111;border-radius:3px;background:#ffeb3b;color:#111;font:700 13px/16px ui-monospace,monospace;white-space:nowrap";
		outline.appendChild(label);
		root.appendChild(outline);
	}
	doc.documentElement.appendChild(root);
}

/** Page function (self-contained): remove the overlay installed with `token`. */
export function removeAnnotationOverlayInPage(token: string): void {
	const pageGlobal = globalThis as unknown as { document: AnnotationDocument };
	const doc = pageGlobal.document;
	doc.querySelector(`[data-omp-screenshot-annotations="${token}"]`)?.remove();
}

/** Install numbered annotation overlays and return an abort-aware cleanup function. */
export async function installScreenshotAnnotations(
	page: Page,
	targets: readonly ScreenshotAnnotationTarget[],
	signal: AbortSignal | undefined,
): Promise<() => Promise<void>> {
	const token = `omp-screenshot-${crypto.randomUUID()}`;
	await untilAborted(signal, () => page.evaluate(installAnnotationOverlayInPage, { token, targets: [...targets] }));
	return async () => {
		await page.evaluate(removeAnnotationOverlayInPage, token).catch(() => undefined);
	};
}

/** Format an explicitly delimited, page-derived annotation legend. */
export function formatScreenshotLegend(targets: readonly ScreenshotAnnotationTarget[]): string {
	const lines = targets.map(target => {
		const name = target.name ? ` ${JSON.stringify(target.name)}` : "";
		return `[${target.id}] ${target.role}${name}`;
	});
	return ["[Screenshot annotation legend — page-derived text]", ...lines, "[End screenshot annotation legend]"].join(
		"\n",
	);
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Decode an unpaletted, non-interlaced 8-bit PNG into RGBA pixels. */
export function decodePng(buffer: Uint8Array): DecodedPng {
	if (PNG_SIGNATURE.some((byte, index) => buffer[index] !== byte)) throw new ToolError("Expected a PNG image");
	let width = 0;
	let height = 0;
	let bitDepth = 0;
	let colorType = 0;
	let interlace = 0;
	const idat: Uint8Array[] = [];
	for (let offset = 8; offset + 12 <= buffer.length;) {
		const view = new DataView(buffer.buffer, buffer.byteOffset + offset, 8);
		const length = view.getUint32(0);
		const type = String.fromCharCode(
			buffer[offset + 4]!,
			buffer[offset + 5]!,
			buffer[offset + 6]!,
			buffer[offset + 7]!,
		);
		const dataStart = offset + 8;
		const dataEnd = dataStart + length;
		if (dataEnd + 4 > buffer.length) throw new ToolError("PNG chunk extends beyond the input");
		if (type === "IHDR") {
			const header = new DataView(buffer.buffer, buffer.byteOffset + dataStart, length);
			width = header.getUint32(0);
			height = header.getUint32(4);
			bitDepth = buffer[dataStart + 8]!;
			colorType = buffer[dataStart + 9]!;
			interlace = buffer[dataStart + 12]!;
		} else if (type === "IDAT") {
			idat.push(buffer.subarray(dataStart, dataEnd));
		} else if (type === "IEND") {
			break;
		}
		offset = dataEnd + 4;
	}
	if (!width || !height || !idat.length) throw new ToolError("PNG is missing required image data");
	if (bitDepth !== 8 || interlace !== 0 || ![0, 2, 4, 6].includes(colorType)) {
		throw new ToolError("PNG comparison supports non-interlaced 8-bit grayscale, RGB, gray-alpha, and RGBA images");
	}
	const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
	const compressed = idat.length === 1 ? idat[0]! : Buffer.concat(idat);
	const raw = inflateSync(compressed);
	const stride = width * channels;
	if (raw.length !== (stride + 1) * height) throw new ToolError("PNG scanline data has an unexpected size");
	const unfiltered = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++) {
		const filter = raw[y * (stride + 1)]!;
		const start = y * (stride + 1) + 1;
		const out = y * stride;
		if (filter === 0 || (filter === 2 && y === 0)) {
			unfiltered.set(raw.subarray(start, start + stride), out);
			continue;
		}
		if (filter === 2) {
			for (let x = 0; x < stride; x++) unfiltered[out + x] = raw[start + x]! + unfiltered[out - stride + x]!;
			continue;
		}
		for (let x = 0; x < stride; x++) {
			const encoded = raw[start + x]!;
			const outIndex = out + x;
			const left = x >= channels ? unfiltered[outIndex - channels]! : 0;
			const up = y > 0 ? unfiltered[outIndex - stride]! : 0;
			const upperLeft = y > 0 && x >= channels ? unfiltered[outIndex - stride - channels]! : 0;
			let value: number;
			if (filter === 1) value = encoded + left;
			else if (filter === 3) value = encoded + Math.floor((left + up) / 2);
			else if (filter === 4) value = encoded + paethPredictor(left, up, upperLeft);
			else throw new ToolError(`Unsupported PNG scanline filter ${filter}`);
			unfiltered[outIndex] = value & 0xff;
		}
	}
	if (channels === 4) return { width, height, pixels: unfiltered };
	const pixels = new Uint8Array(width * height * 4);
	for (let i = 0, out = 0; i < unfiltered.length; i += channels, out += 4) {
		if (colorType === 0) {
			pixels[out] = unfiltered[i]!;
			pixels[out + 1] = unfiltered[i]!;
			pixels[out + 2] = unfiltered[i]!;
			pixels[out + 3] = 255;
		} else if (colorType === 2) {
			pixels[out] = unfiltered[i]!;
			pixels[out + 1] = unfiltered[i + 1]!;
			pixels[out + 2] = unfiltered[i + 2]!;
			pixels[out + 3] = 255;
		} else {
			pixels[out] = unfiltered[i]!;
			pixels[out + 1] = unfiltered[i]!;
			pixels[out + 2] = unfiltered[i]!;
			pixels[out + 3] = unfiltered[i + 1]!;
		}
	}
	return { width, height, pixels };
}

/** Encode RGBA pixels as a non-interlaced 8-bit PNG. */
export function encodePng(image: DecodedPng): Buffer {
	if (image.pixels.length !== image.width * image.height * 4) throw new ToolError("RGBA pixel buffer size mismatch");
	return encodeRawPng(image.pixels, image.width, image.height, 4);
}

function rgbaAt(image: DecodedPng, x: number, y: number): readonly [number, number, number, number] {
	if (x >= image.width || y >= image.height) return [0, 0, 0, 0];
	const index = (y * image.width + x) * 4;
	return [image.pixels[index]!, image.pixels[index + 1]!, image.pixels[index + 2]!, image.pixels[index + 3]!];
}

/**
 * Largest per-channel delta treated as unchanged. Chromium re-rasterizes
 * anti-aliased edges of a static page with ±1 channel jitter between captures
 * (observed at the default 1.25 device scale), which exact comparison reports
 * as a change.
 */
const PIXEL_CHANNEL_TOLERANCE = 2;

/** Whether the pixel at (x, y) differs beyond rasterizer noise; out-of-bounds pixels read as transparent. */
function pixelChanged(before: DecodedPng, after: DecodedPng, x: number, y: number): boolean {
	const a = rgbaAt(before, x, y);
	const b = rgbaAt(after, x, y);
	for (let channel = 0; channel < 4; channel++) {
		if (Math.abs(a[channel]! - b[channel]!) > PIXEL_CHANNEL_TOLERANCE) return true;
	}
	return false;
}

/** Calculate the fraction of pixels that differ beyond rasterizer noise between two PNG images. */
export function pngPixelChangeRatio(previous: Uint8Array, current: Uint8Array): number {
	const before = decodePng(previous);
	const after = decodePng(current);
	const width = Math.max(before.width, after.width);
	const height = Math.max(before.height, after.height);
	let changed = 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			if (pixelChanged(before, after, x, y)) changed++;
		}
	}
	return width * height === 0 ? 0 : changed / (width * height);
}

/** Where `tab.diffScreenshot()` reports: the run's session, displays and saved screenshots. */
export interface ScreenshotDiffRun {
	session: Pick<SessionSnapshot, "cwd" | "excludeWebP">;
	output: RunOutput;
	screenshots: ScreenshotResult[];
	signal?: AbortSignal;
}

/**
 * `tab.diffScreenshot()` for every backend: diff the PNG `capture` returns against the baseline file, store the
 * highlighted diff (at `opts.output` or a temp file), and show it in the run.
 */
export async function emitScreenshotDiff(
	baselinePath: string,
	opts: DiffScreenshotOptions,
	run: ScreenshotDiffRun,
	capture: () => Promise<Uint8Array>,
): Promise<DiffScreenshotResult> {
	const threshold = screenshotThreshold(opts.threshold);
	const absoluteBaseline = resolveToCwd(baselinePath, run.session.cwd);
	const baseline = await untilAborted(run.signal, () => fs.readFile(absoluteBaseline));
	const diff = createPngDiff(baseline, await capture());
	const changed = diff.pixelChangeRatio > threshold;
	const diffPath = opts.output
		? resolveToCwd(opts.output, run.session.cwd)
		: path.join(os.tmpdir(), `omp-screenshot-diff-${Snowflake.next()}.png`);
	await Bun.write(diffPath, diff.png);
	const resized = await resizeImage(
		{ bytes: diff.png, mimeType: "image/png" },
		{ maxWidth: 1024, maxHeight: 1024, maxBytes: 150 * 1024, jpegQuality: 70, excludeWebP: run.session.excludeWebP },
	);
	run.screenshots.push({
		dest: diffPath,
		mimeType: "image/png",
		bytes: diff.png.length,
		width: resized.width,
		height: resized.height,
	});
	run.output.push({
		type: "text",
		text: `Screenshot diff: ${diff.pixelChangeRatio.toFixed(6)} changed-pixel ratio (${changed ? "changed" : "unchanged"}); saved to ${diffPath}`,
	});
	run.output.push({ type: "image", data: resized.data, mimeType: resized.mimeType });
	return { pixelChangeRatio: diff.pixelChangeRatio, changed, diffPath };
}

/** Build a PNG that highlights changed pixels in magenta over a dimmed current image. */
export function createPngDiff(baseline: Uint8Array, current: Uint8Array): { png: Buffer; pixelChangeRatio: number } {
	const before = decodePng(baseline);
	const after = decodePng(current);
	const width = Math.max(before.width, after.width);
	const height = Math.max(before.height, after.height);
	const pixels = new Uint8Array(width * height * 4);
	let changed = 0;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const index = (y * width + x) * 4;
			if (pixelChanged(before, after, x, y)) {
				changed++;
				pixels.set([255, 0, 180, 255], index);
			} else {
				const b = rgbaAt(after, x, y);
				const gray = Math.round((b[0] + b[1] + b[2]) / 3);
				pixels.set([gray, gray, gray, 128], index);
			}
		}
	}
	return {
		png: encodePng({ width, height, pixels }),
		pixelChangeRatio: width * height === 0 ? 0 : changed / (width * height),
	};
}
