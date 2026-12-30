import { sanitizeText, untilAborted } from "@oh-my-pi/pi-utils";
import type { ElementHandle, ElementScreenshotOptions, Frame, Page } from "puppeteer-core";
import { redactUrlForLog } from "../../utils/redact-url";
import { PREVIEW_LIMITS, shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { truncateToWidth } from "../../utils/text-width";
import { markHandled } from "../run-scope";
import { ToolError, throwIfAborted } from "../tool-errors";
import {
	type AriaSnapshotOptions,
	assertSelectorString,
	captureAriaSnapshot,
	parseAriaRefSelector,
	resolveAriaRefHandle,
} from "./aria/aria-snapshot";
import {
	clickElement,
	fillViaHandle,
	focusKeyTarget,
	pressKey,
	typeIntoElement,
	withLiveElement,
} from "./interactions";
import { readPageViewport } from "./launch";
import { urlMatcher } from "./network";
import { clickOpTimeout } from "./op-timeouts";
import { readBody } from "./navigation";
import { emitScreenshot, type ScreenshotRun, whileDrawing } from "./screenshot";
import { selectorWaitOptions, type SelectorWaitOptions, waitForDetached, waitForSelectorHandle } from "./selector-wait";
import {
	type AriaSnapshotBaseline,
	type AriaSnapshotDiffResult,
	ariaSnapshotBaselineKey,
	diffAriaSnapshot,
} from "./snapshot-plus";
import { optionalSelectorArgs, pressArgs } from "./tab-arguments";

/** JSON-safe metadata for one document frame. */
export interface BrowserFrameInfo {
	/** DevTools frame identifier. */
	id: string;
	/** Frame name or element id. */
	name: string;
	url: string;
	/** Parent frame identifier, or null for the main frame. */
	parentId: string | null;
	/** Best-effort selector for the owning frame element. */
	selector?: string;
}

/** A frame-scoped helper object exposed by `tab.frame()`; reads without a selector target the frame's `<body>`. */
export interface BrowserFrameApi {
	click(
		selector: string,
		options?: { button?: "left" | "right" | "middle" | "back" | "forward"; count?: number; waitUnobscured?: number },
	): Promise<void>;
	/** Resolves to the warning also printed when the field changed but nothing its form submits did. */
	fill(selector: string, value: string): Promise<string | undefined>;
	/** Resolves to the warning also printed when the field changed but nothing its form submits did. */
	type(selector: string, text: string): Promise<string | undefined>;
	/** Press a keyboard key, optionally after focusing `selector`. */
	press(key: string, options?: { selector?: string } | string): Promise<void>;
	text(selector?: string): Promise<string>;
	html(selector?: string): Promise<string>;
	value(selector: string): Promise<string>;
	attr(selector: string, name: string): Promise<string | null>;
	count(selector: string): Promise<number>;
	isVisible(selector: string): Promise<boolean>;
	/** Capture a Playwright-format ARIA snapshot inside this frame; `diff` returns a revisioned result. */
	ariaSnapshot(
		selector?: string | AriaSnapshotOptions,
		options?: AriaSnapshotOptions,
	): Promise<string | AriaSnapshotDiffResult>;
	evaluate<R, TArgs extends unknown[]>(fn: string | ((...args: TArgs) => R | Promise<R>), ...args: TArgs): Promise<R>;
	/** Wait for a selector and report whether it appeared. */
	waitFor(selector: string, options?: SelectorWaitOptions): Promise<boolean>;
	waitForSelector(selector: string, options?: SelectorWaitOptions): Promise<boolean>;
	/** Capture a matching element inside this frame; without a selector, the whole frame. */
	screenshot(selector?: string): Promise<string>;
}

/** Per-operation guard supplied by the tab worker. */
export type FrameOperation = <T>(
	label: string,
	deadlineMs: number,
	operation: (signal: AbortSignal) => Promise<T>,
	selectorOptions?: { selector?: string; zeroMatchAfterMs?: number },
) => Promise<T>;

/** Worker hooks needed to build a frame-scoped helper without coupling it to WorkerCore. */
export interface FrameApiHooks {
	quickOpMs: number;
	actionOpMs: number;
	/** Zero-match fast-fail deadline. */
	zeroMatchAfterMs: number;
	normalizeSelector(selector: string): string;
	/** Resolve an explicit wait timeout against the active cell budget. */
	waitMs(timeout?: number): number;
	/** How long a read may still wait for the frame's `<body>`, from what is left of the cell. */
	bodyWaitMs(): number;
	/** Run a named, abort-aware operation. */
	op: FrameOperation;
	/** Run an input action like {@link op}, so the tab's next look waits for its effects. */
	act: FrameOperation;
	captureScreenshot(frame: Frame, selector: string | undefined, signal: AbortSignal): Promise<string>;
	/** Show the caller `text` (a fill's warning, or that the page formatted its value) at once. */
	notice(text: string): void;
}

/** Run `use` on `handle`, then dispose it whatever happened. */
async function withHandle<T>(handle: ElementHandle, use: (handle: ElementHandle) => Promise<T>): Promise<T> {
	try {
		return await use(handle);
	} finally {
		await handle.dispose().catch(() => undefined);
	}
}

/** A frame's DevTools identifier, the id CDP events name it by. */
export function devtoolsFrameId(frame: Frame): string {
	// Puppeteer keeps the DevTools id on an internal field its public types omit.
	return (frame as unknown as { _id: string })._id;
}

/** List the page's current main and child frames with stable DevTools identifiers. */
export async function listFrames(page: Page, signal?: AbortSignal): Promise<BrowserFrameInfo[]> {
	const result: BrowserFrameInfo[] = [];
	for (const frame of page.frames()) {
		const parent = frame.parentFrame();
		const info: BrowserFrameInfo = {
			id: devtoolsFrameId(frame),
			name: frame.name(),
			url: frame.url(),
			parentId: parent ? devtoolsFrameId(parent) : null,
		};
		if (parent) {
			try {
				const element = await untilAborted(signal, () => frame.frameElement());
				if (element) {
					const { tag, id, name } = await withHandle(element, handle =>
						untilAborted(signal, () =>
							handle.evaluate(node => {
								const frameElement = node as unknown as {
									localName: string;
									getAttribute(name: string): string | null;
								};
								const attr = (name: string) => frameElement.getAttribute(name);
								return { tag: frameElement.localName, id: attr("id"), name: attr("name") };
							}),
						),
					);
					if (id) info.selector = `${tag}[id=${JSON.stringify(id)}]`;
					else if (name) info.selector = `${tag}[name=${JSON.stringify(name)}]`;
				}
			} catch {
				// Detached or cross-process frame elements may disappear while enumerating.
			}
		}
		result.push(info);
	}
	return result;
}

/** The refusal of a `tab.frame(query)` that matched no frame, listing the page's child frames. */
export function noFrameError(query: string, children: readonly Pick<BrowserFrameInfo, "name" | "url">[]): ToolError {
	const quoted = JSON.stringify(query);
	if (children.length === 0) return new ToolError(`tab.frame(${quoted}) found no frame: the page has no child frames`);
	return new ToolError(
		`tab.frame(${quoted}) matched no <iframe> selector, frame name, or part of a frame URL; the page's child frames:\n${frameList(children)}`,
	);
}

/**
 * The child frame `tab.frame(query)` names once no `<iframe>` selector or exact name or URL matched it: the one
 * whose URL contains `query` or matches its `*` glob, as `tab.waitForUrl()` reads it. Several matches, or none,
 * throw a {@link ToolError} listing the frames it could have meant.
 */
export function pickFrame<T extends Pick<BrowserFrameInfo, "name" | "url">>(children: readonly T[], query: string): T {
	const matches = typeof query === "string" && query.trim() ? urlMatcher(query) : undefined;
	const found = matches ? children.filter(frame => matches(frame.url)) : [];
	if (found.length === 1) return found[0]!;
	if (found.length > 1) {
		throw new ToolError(
			`tab.frame(${JSON.stringify(query)}) matches ${found.length} frame URLs; pass more of the URL, the frame name, or its <iframe> selector:\n${frameList(found)}`,
		);
	}
	throw noFrameError(query, children);
}

/** Frames as a refusal lists them: each URL without credentials, query or fragment, which can carry tokens. */
function frameList(frames: readonly Pick<BrowserFrameInfo, "name" | "url">[]): string {
	let shortened = frames.length > PREVIEW_LIMITS.COLLAPSED_ITEMS;
	const lines = frames.slice(0, PREVIEW_LIMITS.COLLAPSED_ITEMS).map(frame => {
		const redacted = redactUrlForLog(frame.url, "omit");
		// A decoded path, or a URL too malformed to parse, holds whatever the page wrote: drop controls and cap its
		// code units, since zero-width characters take no display width.
		const location = redacted.startsWith("file:") ? shortenPath(filePathOf(redacted)) : redacted;
		const label = sanitizeText(location.slice(0, TRUNCATE_LENGTHS.LINE)).replace(/[\t\n]/g, " ");
		// A page sets the name: cap its code units first, since zero-width characters take no display width.
		const quotedName = frame.name ? JSON.stringify(frame.name.slice(0, TRUNCATE_LENGTHS.SHORT)) : "";
		const name = truncateToWidth(quotedName, TRUNCATE_LENGTHS.SHORT);
		const row = `- ${name ? `name ${name}, ` : ""}${label}`;
		const shown = truncateToWidth(row, TRUNCATE_LENGTHS.LINE);
		if (label !== frame.url || name !== quotedName || frame.name.length > TRUNCATE_LENGTHS.SHORT || shown !== row) {
			shortened = true;
		}
		return shown;
	});
	if (frames.length > PREVIEW_LIMITS.COLLAPSED_ITEMS)
		lines.push(`- and ${frames.length - PREVIEW_LIMITS.COLLAPSED_ITEMS} more`);
	if (shortened) lines.push("tab.frames() lists every frame with its full name and URL.");
	return lines.join("\n");
}

/** The path a `file:` URL names, or the URL itself when it names none here (a remote host on POSIX). */
function filePathOf(url: string): string {
	try {
		return Bun.fileURLToPath(url);
	} catch {
		return url;
	}
}

/** Resolve a frame by owning-element selector, exact frame name or URL, else as {@link pickFrame} reads a URL. */
export async function resolveFrame(
	page: Page,
	selectorOrNameOrUrl: string,
	normalizeSelector: (selector: string) => string,
	signal?: AbortSignal,
): Promise<Frame> {
	let element: ElementHandle | null = null;
	try {
		const selector = normalizeSelector(selectorOrNameOrUrl);
		element = await untilAborted(signal, () => page.$(selector));
		if (element) {
			const frame = await untilAborted(signal, () => element!.contentFrame());
			// The document root can match a URL fragment like "html", but it owns no child frame.
			if (frame && frame !== page.mainFrame()) return frame;
		}
	} catch (error) {
		throwIfAborted(signal);
		if (element) throw error;
		// URL-like and name strings are often not valid CSS selectors; match them below.
	} finally {
		await element?.dispose().catch(() => undefined);
	}
	const frames = page.frames();
	const exact = frames.find(
		candidate => candidate.name() === selectorOrNameOrUrl || candidate.url() === selectorOrNameOrUrl,
	);
	if (exact) return exact;
	const mainFrame = page.mainFrame();
	const children = frames
		.filter(frame => frame !== mainFrame)
		.map(frame => ({ frame, name: frame.name(), url: frame.url() }));
	return pickFrame(children, selectorOrNameOrUrl).frame;
}

/** `frame.ariaSnapshot({ diff: true })` baselines, per frame for the frame's lifetime. */
const frameAriaBaselines = new WeakMap<Frame, Map<string, AriaSnapshotBaseline>>();

/** Build the scoped operations for one already-resolved Puppeteer frame. */
export function createFrameApi(frame: Frame, hooks: FrameApiHooks): BrowserFrameApi {
	const call = (method: string, ...args: unknown[]): string =>
		`frame.${method}(${args.map(arg => JSON.stringify(arg) ?? "undefined").join(", ")})`;
	const matchOptions = (selector: string) => ({ selector, zeroMatchAfterMs: hooks.zeroMatchAfterMs });
	const first = (selector: string, signal: AbortSignal) =>
		untilAborted(signal, () => frame.$(hooks.normalizeSelector(selector)));
	/** A quick read of the first match of `selector`, evaluated in the page with the supplied arguments. */
	const evalFirst = <T>(
		label: string,
		selector: string,
		read: (element: Element, ...args: string[]) => T,
		...args: string[]
	) =>
		hooks.op(
			label,
			hooks.quickOpMs,
			signal => untilAborted(signal, () => frame.$eval(hooks.normalizeSelector(selector), read, ...args)),
			matchOptions(selector),
		);
	/**
	 * {@link evalFirst} for the frame's content: a read of its `<body>` waits while the document may still get one. That
	 * wait takes no {@link matchOptions}, whose fast-fail and timeout hint count matches in the top document.
	 */
	const evalContent = (label: string, selector: string, read: (element: Element) => string) =>
		selector !== "body"
			? evalFirst(label, selector, read)
			: hooks.op(label, hooks.quickOpMs, async signal => {
					const wait = { label, signal, remainingMs: hooks.bodyWaitMs };
					const content = await readBody(frame, wait, async () => {
						const body = await first(selector, signal);
						return body && (await withHandle(body, found => untilAborted(signal, () => found.evaluate(read))));
					});
					// A document that ended without one gets `$eval`'s own refusal, as any selector without a match.
					return content ?? (await untilAborted(signal, () => frame.$eval(selector, read)));
				});
	/** An input action on the handle `resolve` finds for `selector`, disposed afterwards. */
	const actOn = <T>(
		label: string,
		selector: string,
		resolve: (signal: AbortSignal) => Promise<ElementHandle>,
		run: (handle: ElementHandle, signal: AbortSignal) => Promise<T>,
	) =>
		hooks.act(
			label,
			hooks.actionOpMs,
			async signal => await withHandle(await resolve(signal), handle => run(handle, signal)),
			matchOptions(selector),
		);
	/**
	 * Wait for an actionable match without Puppeteer's `Locator` preconditions: those wait on animation-frame and
	 * IntersectionObserver callbacks a backgrounded headless tab never delivers (#12892).
	 */
	const actionHandle = async (label: string, selector: string, signal: AbortSignal): Promise<ElementHandle> => {
		const handle = await untilAborted(signal, () =>
			frame.waitForSelector(hooks.normalizeSelector(selector), { timeout: hooks.actionOpMs, visible: true, signal }),
		);
		if (!handle) throw new ToolError(`${label} matched no visible element`);
		return handle;
	};
	const waitForSelector = (selector: string, options?: SelectorWaitOptions): Promise<boolean> => {
		try {
			options = selectorWaitOptions(options);
		} catch (error) {
			return markHandled(Promise.reject(error));
		}
		const deadline = hooks.waitMs(options?.timeout);
		return hooks.op(
			call("waitForSelector", selector),
			deadline,
			async signal => {
				const ref = parseAriaRefSelector(selector);
				let handle: ElementHandle | null;
				if (ref !== null) {
					handle = await waitForSelectorHandle(() => resolveAriaRefHandle(frame, ref), options, signal);
				} else if (options?.state === "detached") {
					const normalized = hooks.normalizeSelector(selector);
					await waitForDetached(() => frame.$(normalized), signal);
					return true;
				} else {
					handle = await untilAborted(signal, () =>
						frame.waitForSelector(hooks.normalizeSelector(selector), {
							timeout: deadline,
							visible: options?.visible,
							hidden: options?.hidden,
							signal,
						}),
					);
				}
				await handle?.dispose().catch(() => undefined);
				return true;
			},
			{
				selector,
				// As the tab's wait: `hidden` and an explicit timeout keep only the parse check.
				zeroMatchAfterMs:
					options?.state === "detached"
						? undefined
						: options?.timeout === undefined && !options?.hidden
							? hooks.zeroMatchAfterMs
							: Number.POSITIVE_INFINITY,
			},
		);
	};
	return {
		click: async (selector, options) => {
			const label = call("click", selector);
			return await hooks.act(
				label,
				clickOpTimeout({ actionOpMs: hooks.actionOpMs, budgetBound: hooks.waitMs() }, options?.waitUnobscured),
				signal =>
					withLiveElement(
						() => actionHandle(label, selector, signal),
						handle =>
							withHandle(handle, live =>
								clickElement(live, label, signal, {
									button: options?.button,
									count: options?.count,
									waitUnobscured: options?.waitUnobscured,
								}),
							),
						signal,
					),
				matchOptions(selector),
			);
		},
		fill: (selector, value) => {
			const label = call("fill", selector);
			return actOn(
				label,
				selector,
				signal => actionHandle(label, selector, signal),
				async (handle, signal) => {
					const warning = await fillViaHandle(handle, value, label, signal, hooks.notice);
					if (warning) hooks.notice(warning);
					return warning;
				},
			);
		},
		type: (selector, text) => {
			const label = call("type", selector);
			return actOn(
				label,
				selector,
				async signal => {
					const handle = await first(selector, signal);
					if (!handle) throw new ToolError(`${label} matched no element`);
					return handle;
				},
				async (handle, signal) => {
					const warning = await typeIntoElement(handle, text, label, signal, undefined, hooks.notice);
					if (warning) hooks.notice(warning);
					return warning;
				},
			);
		},
		press: (keyArg, optionsArg) => {
			const { key, opts: options } = pressArgs(keyArg, optionsArg);
			return hooks.act(call("press", key), hooks.actionOpMs, async signal => {
				if (options?.selector) {
					const selector = hooks.normalizeSelector(options.selector);
					const handle = await untilAborted(signal, () => frame.$(selector));
					if (!handle) throw new ToolError(`No element found for selector: ${selector}`);
					const label = `frame.press(${JSON.stringify(key)}, { selector: ${JSON.stringify(options.selector)} })`;
					await withHandle(handle, target => focusKeyTarget(target, label, signal));
				}
				await pressKey(frame.page(), key, undefined, signal);
			});
		},
		// Without a selector, the frame's `<body>`; any value passed, `null` included, is still checked as a selector.
		text: (selector = "body") =>
			evalContent(call("text", selector), selector, element => {
				const rendered = "innerText" in element ? element.innerText : undefined;
				return (typeof rendered === "string" ? rendered : (element.textContent ?? "")).trim();
			}),
		html: (selector = "body") => evalContent(call("html", selector), selector, element => element.innerHTML),
		value: selector =>
			evalFirst(call("value", selector), selector, element => (element as unknown as { value: string }).value),
		attr: (selector, name) =>
			evalFirst(
				call("attr", selector, name),
				selector,
				(element, attribute) => element.getAttribute(attribute),
				name,
			),
		count: selector =>
			hooks.op(call("count", selector), hooks.quickOpMs, signal =>
				untilAborted(signal, () => frame.$$eval(hooks.normalizeSelector(selector), elements => elements.length)),
			),
		isVisible: selector =>
			hooks.op(call("isVisible", selector), hooks.quickOpMs, async signal => {
				const handle = await first(selector, signal);
				return handle ? await withHandle(handle, found => untilAborted(signal, () => found.isVisible())) : false;
			}),
		ariaSnapshot: (selectorArg, optionsArg) => {
			const { selector, opts: options } = optionalSelectorArgs(selectorArg, optionsArg);
			if (selector !== undefined) assertSelectorString(selector);
			return hooks.op("frame.ariaSnapshot()", hooks.quickOpMs, async signal => {
				let snapshot: string;
				if (!selector) snapshot = await untilAborted(signal, () => captureAriaSnapshot(frame, null, options));
				else {
					const root = await first(selector, signal);
					if (!root) throw new ToolError(`frame.ariaSnapshot: selector ${selector} matched no element`);
					snapshot = await withHandle(root, found =>
						untilAborted(signal, () => captureAriaSnapshot(frame, found, options)),
					);
				}
				if (!options?.diff) return snapshot;
				let baselines = frameAriaBaselines.get(frame);
				if (!baselines) frameAriaBaselines.set(frame, (baselines = new Map()));
				return diffAriaSnapshot(baselines, ariaSnapshotBaselineKey(selector, options), frame.url(), snapshot);
			});
		},
		evaluate: ((fn: string | ((...args: unknown[]) => unknown), ...args: unknown[]) =>
			hooks.op("frame.evaluate()", Number.POSITIVE_INFINITY, signal =>
				untilAborted(signal, () => frame.evaluate(fn as never, ...args)),
			)) as BrowserFrameApi["evaluate"],
		waitFor: waitForSelector,
		waitForSelector,
		screenshot: selector =>
			hooks.op(
				selector === undefined ? "frame.screenshot()" : call("screenshot", selector),
				hooks.quickOpMs,
				signal => hooks.captureScreenshot(frame, selector, signal),
				selector === undefined ? undefined : matchOptions(selector),
			),
	};
}

/**
 * Persist a frame-scoped element screenshot and emit the normal Eval image output. Without a selector the frame's
 * own `<iframe>` element is captured, which shows the whole frame.
 */
export async function captureFrameScreenshot(
	frame: Frame,
	selector: string | undefined,
	signal: AbortSignal,
	normalizeSelector: (selector: string) => string,
	run: ScreenshotRun,
): Promise<string> {
	const handle = await untilAborted(signal, () =>
		selector === undefined ? frame.frameElement() : frame.$(normalizeSelector(selector)),
	);
	if (!handle) {
		throw new ToolError(
			selector === undefined
				? "frame.screenshot(): the main frame has no frame element; use tab.screenshot()"
				: `frame.screenshot(${JSON.stringify(selector)}) matched no element`,
		);
	}
	const page = frame.page();
	const { bytes, scale } = await withHandle(handle, async element => {
		await untilAborted(signal, () =>
			element.evaluate(node => {
				const target = node as unknown as {
					scrollIntoView(options: { behavior: string; block: string; inline: string }): void;
				};
				target.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
			}),
		).catch(() => undefined);
		const scale = (await readPageViewport(page, signal)).deviceScaleFactor ?? 1;
		const options: ElementScreenshotOptions = { type: "png", scrollIntoView: false };
		const bytes = (await whileDrawing(page, signal, () =>
			untilAborted(signal, () => element.screenshot(options)),
		)) as Buffer;
		return { bytes, scale };
	});
	return await emitScreenshot({ bytes, mimeType: "image/png", area: "element", scale, inFrame: true }, run, signal);
}
