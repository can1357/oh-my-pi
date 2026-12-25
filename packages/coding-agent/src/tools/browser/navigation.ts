import { untilAborted, withTimeout } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import type { Frame, Page, WaitForOptions } from "puppeteer-core";
import { puppeteerTimeoutError } from "./launch";
import { urlPattern } from "./network";

/** Whether `requested` is the address `current` already shows (`https://a.test` is `https://a.test/`). */
export function sameAddress(requested: string, current: string): boolean {
	if (requested === current) return true;
	try {
		return new URL(requested).href === new URL(current).href;
	} catch {
		return false;
	}
}

/**
 * `tab.waitForUrl()`'s pattern as every backend tests it ({@link urlPattern}): a RegExp, a `*` glob compiled to one,
 * or a substring. A predicate function, among others, is refused with a {@link ToolError} before anything waits.
 */
export function parseUrlPattern(pattern: unknown): string | RegExp {
	if (typeof pattern === "string" || pattern instanceof RegExp) return urlPattern(pattern);
	const given = pattern === null ? "null" : typeof pattern === "function" ? "a function" : typeof pattern;
	throw new ToolError(
		`tab.waitForUrl() takes a string the URL contains, a glob with * (**/path), or a RegExp it matches, not ${given}`,
	);
}

declare module "puppeteer-core" {
	interface Frame {
		/** CDP lifecycle events the frame's current document has reached (`@internal` upstream, stripped from published types). */
		readonly _lifecycleEvents: ReadonlySet<string>;
	}
}

/** Navigation lifecycle accepted by history traversal and reload helpers. */
export type NavigationWaitUntil = "load" | "domcontentloaded" | "networkidle0" | "networkidle2";

/** CDP lifecycle event behind each `waitUntil` that is read from the main frame alone. */
const MAIN_FRAME_LIFECYCLE_EVENTS = { load: "load", domcontentloaded: "DOMContentLoaded" } as const;
/** How often the document waits here look at the page again. */
const MAIN_FRAME_POLL_MS = 50;
const NAVIGATED_CONTEXT_ERROR =
	/Execution context was destroyed|Cannot find context with specified id|should belong to the same JavaScript world/;

interface PageNavigationGlobal {
	next?: { router?: { push?: (target: string) => unknown } };
	history: {
		back(): void;
		forward(): void;
		pushState(data: unknown, unused: string, url: string): void;
		readonly state: unknown;
	};
	location: {
		readonly href: string;
		reload(): void;
	};
	document: {
		readonly readyState: string;
		readonly documentElement: { readonly outerHTML: string } | null;
		querySelector(selector: string): unknown;
	};
	dispatchEvent(event: unknown): boolean;
	Event: new (type: string) => unknown;
	PopStateEvent: new (type: string, init: { state: unknown }) => unknown;
}

/** Invoke `history.back()` inside a browser page. */
export function historyBackInPage(): void {
	(globalThis as unknown as PageNavigationGlobal).history.back();
}

/** Invoke `history.forward()` inside a browser page. */
export function historyForwardInPage(): void {
	(globalThis as unknown as PageNavigationGlobal).history.forward();
}

/** Invoke `location.reload()` inside a browser page. */
export function reloadInPage(): void {
	(globalThis as unknown as PageNavigationGlobal).location.reload();
}

/** Read `location.href` inside a browser page. */
export function locationHrefInPage(): string {
	return (globalThis as unknown as PageNavigationGlobal).location.href;
}

/** Read `document.readyState` inside a browser page. */
export function readyStateInPage(): string {
	return (globalThis as unknown as PageNavigationGlobal).document.readyState;
}

/** The document's HTML, or `null` while it is being parsed and has no `<body>` yet. Runs inside a browser page. */
export function parsedHtmlInPage(): string | null {
	const { document } = globalThis as unknown as PageNavigationGlobal;
	if (document.readyState === "loading" && !document.querySelector("body")) return null;
	return document.documentElement?.outerHTML ?? "";
}

/** Whether the document was parsed without a `<body>` (XML, a frameset, a script removed it). Runs inside a browser page. */
export function endedWithoutBodyInPage(): boolean {
	const { document } = globalThis as unknown as PageNavigationGlobal;
	return document.readyState !== "loading" && !document.querySelector("body");
}

/** How a whole-page read waits for the `<body>` of a document still arriving. */
export interface BodyWait {
	/** The call its timeout error names. */
	label: string;
	signal: AbortSignal;
	/** How long the wait may last from now, asked once the first look found no `<body>`. */
	remainingMs(): number;
}

/**
 * Repeat `look` while it answers `undefined`: a document still being parsed that has no `<body>` yet. Only the looks
 * after the first are bounded by {@link BodyWait.remainingMs}, so a page that is there is read however little of the
 * cell is left. A navigation that takes the document during the wait is one more look.
 */
export async function awaitBody<T>(wait: BodyWait, look: () => Promise<T | undefined>): Promise<T> {
	let value = await look();
	if (value !== undefined) return value;
	const timeoutMs = wait.remainingMs();
	const deadline = Date.now() + timeoutMs;
	const expired = new ToolError(`${wait.label} timed out after ${timeoutMs}ms`);
	for (;;) {
		await untilAborted(wait.signal, () =>
			Bun.sleep(Math.min(MAIN_FRAME_POLL_MS, Math.max(0, deadline - Date.now()))),
		);
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw expired;
		try {
			value = await withTimeout(look(), remaining, expired, wait.signal);
		} catch (error) {
			if (!isNavigatedContextError(error)) throw error;
		}
		if (value !== undefined) return value;
	}
}

/** {@link awaitBody} for a `read` that answers `null` without a `<body>`; `null` only from a document that ended so. */
export function readBody<T>(target: Page | Frame, wait: BodyWait, read: () => Promise<T | null>): Promise<T | null> {
	return awaitBody(wait, async () => {
		const value = await read();
		if (value !== null) return value;
		return (await untilAborted(wait.signal, () => target.evaluate(endedWithoutBodyInPage))) ? null : undefined;
	});
}

/**
 * Whether one of our own page evaluations failed because a navigation replaced the document whose execution context
 * it targeted: the context was destroyed, was already gone, or a handle belongs to the replaced document's world.
 */
export function isNavigatedContextError(error: unknown): boolean {
	return error instanceof Error && NAVIGATED_CONTEXT_ERROR.test(error.message);
}

/**
 * Wait, at most `timeoutMs`, for a main-frame navigation in flight to replace the document and for the new document
 * to finish parsing. Returns at once when `navigating()` is false, unless `contextLost` says a navigation already
 * took the document an evaluation targeted. Returns false when the wait ran out with `navigating()` still true; a
 * wait that runs out otherwise, or a page that stops answering (a dialog), leaves the page as it is.
 */
export async function waitForMainFrameDocument(
	page: Page,
	navigating: () => boolean,
	timeoutMs: number,
	signal: AbortSignal,
	contextLost = false,
): Promise<boolean> {
	if (!contextLost && !navigating()) return true;
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		let remaining = deadline - Date.now();
		if (navigating()) {
			if (remaining <= 0) return false;
			await untilAborted(signal, () => Bun.sleep(Math.min(MAIN_FRAME_POLL_MS, remaining)));
			continue;
		}
		if (remaining <= 0) return true;
		let state: string;
		try {
			state = await withTimeout(
				page.evaluate(readyStateInPage),
				remaining,
				"document state probe timed out",
				signal,
			);
		} catch (error) {
			if (signal.aborted) throw error;
			if (!isNavigatedContextError(error)) return true;
			state = "loading";
		}
		remaining = deadline - Date.now();
		if (state !== "loading" && !navigating()) return true;
		if (remaining <= 0) return !navigating();
		await untilAborted(signal, () => Bun.sleep(Math.min(MAIN_FRAME_POLL_MS, remaining)));
	}
}

/** Perform Next.js or History API navigation inside a browser page. */
export async function pushStateInPage(destination: string): Promise<string> {
	const root = globalThis as unknown as PageNavigationGlobal;
	const routerPush = root.next?.router?.push;
	if (typeof routerPush === "function") {
		await routerPush.call(root.next?.router, destination);
	} else {
		root.history.pushState({}, "", destination);
		root.dispatchEvent(new root.PopStateEvent("popstate", { state: root.history.state }));
		root.dispatchEvent(new root.Event("navigate"));
	}
	return root.location.href;
}

/**
 * Run `navigate` and wait for the main document to reach `waitUntil`.
 *
 * Puppeteer's `load` and `domcontentloaded` also wait for that event in every child frame
 * that started loading, so one iframe that never finishes (ad, chat widget, challenge) times
 * out a page whose own document is ready. Puppeteer therefore only waits for the commit, and
 * the main frame's lifecycle events, which Puppeteer's own wait reads too, decide the rest.
 * Any other `waitUntil` (`networkidle*`, arrays, invalid values) keeps Puppeteer's own wait,
 * which also validates the value.
 */
export async function navigateMainFrame(
	page: Page,
	waitUntil: NonNullable<WaitForOptions["waitUntil"]>,
	timeout: number,
	signal: AbortSignal | undefined,
	navigate: (options: WaitForOptions) => Promise<unknown>,
): Promise<void> {
	if (waitUntil !== "load" && waitUntil !== "domcontentloaded") {
		await untilAborted(signal, () => navigate({ waitUntil, timeout }));
		return;
	}
	const deadline = Date.now() + timeout;
	await untilAborted(signal, () => navigate({ waitUntil: [], timeout }));
	const event = MAIN_FRAME_LIFECYCLE_EVENTS[waitUntil];
	for (;;) {
		if (page.isClosed() || !page.browser().connected || page.mainFrame().detached) {
			throw new Error("Navigating frame was detached");
		}
		if (page.mainFrame()._lifecycleEvents.has(event)) return;
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw puppeteerTimeoutError(`Navigation timeout of ${timeout} ms exceeded`);
		// The last read lands on the deadline, so an event that arrives after it is a timeout.
		await untilAborted(signal, () => Bun.sleep(Math.min(MAIN_FRAME_POLL_MS, remaining)));
	}
}

/** Navigate through session history and return the resulting page URL. */
export async function traverseHistory(
	page: Page,
	direction: "back" | "forward",
	waitUntil: NavigationWaitUntil,
	timeout: number,
	signal?: AbortSignal,
): Promise<string> {
	const navigate = direction === "back" ? page.goBack.bind(page) : page.goForward.bind(page);
	await navigateMainFrame(page, waitUntil, timeout, signal, navigate);
	return page.url();
}

/** Reload the current document and return the resulting page URL. */
export async function reloadPage(
	page: Page,
	waitUntil: NavigationWaitUntil,
	timeout: number,
	signal?: AbortSignal,
): Promise<string> {
	await navigateMainFrame(page, waitUntil, timeout, signal, options => page.reload(options));
	return page.url();
}

/** Perform client-side navigation through Next.js when available, otherwise the History API. */
export async function pushState(page: Page, url: string, signal?: AbortSignal): Promise<string> {
	return await untilAborted(signal, () => page.evaluate(pushStateInPage, url));
}
