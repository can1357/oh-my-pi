import { untilAborted } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import type { ElementHandle, Frame, Page } from "puppeteer-core";
import { isNavigatedContextError } from "./navigation";

/** Default computed-style properties returned by `tab.styles()`. */
const DEFAULT_STYLE_NAMES =
	"font-family font-size font-weight color background-color display visibility opacity position z-index width height margin padding";
export const DEFAULT_STYLE_PROPERTIES: readonly string[] = DEFAULT_STYLE_NAMES.split(" ");

/** JSON-safe element bounds in page coordinates (CSS pixels). */
export interface QueryBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** Read-only helpers attached to browser element handles. */
export interface ElementQueryHelpers {
	text(): Promise<string>;
	html(): Promise<string>;
	/** Current form value, or `null` when unsupported. */
	value(): Promise<string | null>;
	attr(name: string): Promise<string | null>;
	styles(props?: string[]): Promise<Record<string, string>>;
	isEnabled(): Promise<boolean>;
	isChecked(): Promise<boolean>;
}

/** Per-operation guard used to keep element query helpers abort-aware. */
export type ElementQueryGuard = <T>(label: string, fn: (signal: AbortSignal) => Promise<T>) => Promise<T>;

// Page-side readers: serialized into the page by `handle.evaluate`, so they must stay self-contained.
const readText = (element: Element): string =>
	((element as unknown as { innerText?: string }).innerText ?? element.textContent ?? "").trim();
const readHtml = (element: Element): string => element.innerHTML;
const readValue = (element: Element): string | null => {
	const candidate = element as Element & { value?: unknown };
	return "value" in candidate && candidate.value != null ? String(candidate.value) : null;
};
const readAttribute = (element: Element, attribute: string): string | null => element.getAttribute(attribute);
const readStyles = (element: Element, properties: string[]): Record<string, string> => {
	const computed = getComputedStyle(element) as unknown as { getPropertyValue(property: string): string };
	return Object.fromEntries(properties.map(property => [property, computed.getPropertyValue(property)]));
};
const readEnabled = (element: Element): boolean =>
	!element.matches(":disabled") && element.getAttribute("aria-disabled") !== "true";
const readChecked = (element: Element): boolean => {
	const candidate = element as Element & { checked?: unknown };
	return typeof candidate.checked === "boolean" ? candidate.checked : element.getAttribute("aria-checked") === "true";
};

/** Run `read` against the first element matching `selector`, or return `missing` when none does. */
async function withFirst<T, M>(
	page: Page,
	selector: string,
	signal: AbortSignal,
	missing: M,
	read: (handle: ElementHandle) => Promise<T>,
): Promise<T | M> {
	const handle = (await untilAborted(signal, () => page.$(selector))) as ElementHandle | null;
	if (!handle) return missing;
	try {
		return await untilAborted(signal, () => read(handle));
	} finally {
		await handle.dispose().catch(() => undefined);
	}
}

/** Return the first matching element's rendered text, or `null`. */
export function queryText(page: Page, selector: string, signal: AbortSignal): Promise<string | null> {
	return withFirst(page, selector, signal, null, handle => handle.evaluate(readText));
}

/** Return the first matching element's inner HTML, or `null`. */
export function queryHtml(page: Page, selector: string, signal: AbortSignal): Promise<string | null> {
	return withFirst(page, selector, signal, null, handle => handle.evaluate(readHtml));
}

/** Return the first matching form element's current value, or `null`. */
export function queryValue(page: Page, selector: string, signal: AbortSignal): Promise<string | null> {
	return withFirst(page, selector, signal, null, handle => handle.evaluate(readValue));
}

/** Return an attribute from the first matching element, or `null`. */
export function queryAttribute(
	page: Page,
	selector: string,
	name: string,
	signal: AbortSignal,
): Promise<string | null> {
	return withFirst(page, selector, signal, null, handle => handle.evaluate(readAttribute, name));
}

/** Count elements matching a selector. */
export async function queryCount(page: Page, selector: string, signal: AbortSignal): Promise<number> {
	const handles = (await untilAborted(signal, () => page.$$(selector))) as ElementHandle[];
	await Promise.all(handles.map(handle => handle.dispose().catch(() => undefined)));
	return handles.length;
}

/** Return the first matching element's bounds, or `null`. */
export function queryBox(page: Page, selector: string, signal: AbortSignal): Promise<QueryBox | null> {
	return withFirst(page, selector, signal, null, handle => handle.boundingBox());
}

/** Return computed styles for the first matching element, or `null`. */
export function queryStyles(
	page: Page,
	selector: string,
	props: string[] | undefined,
	signal: AbortSignal,
): Promise<Record<string, string> | null> {
	return withFirst(page, selector, signal, null, handle =>
		handle.evaluate(readStyles, props ?? [...DEFAULT_STYLE_PROPERTIES]),
	);
}

/** Report whether the first matching element is visible. */
export function queryVisible(page: Page, selector: string, signal: AbortSignal): Promise<boolean> {
	return withFirst(page, selector, signal, false, handle => handle.isVisible());
}

/** Report whether the first matching element is enabled. */
export function queryEnabled(page: Page, selector: string, signal: AbortSignal): Promise<boolean> {
	return withFirst(page, selector, signal, false, handle => handle.evaluate(readEnabled));
}

/** Report whether the first matching element is checked. */
export function queryChecked(page: Page, selector: string, signal: AbortSignal): Promise<boolean> {
	return withFirst(page, selector, signal, false, handle => handle.evaluate(readChecked));
}

/** Attach browser-tool query methods to a Puppeteer element handle. */
export function enrichElementQueries<T extends ElementHandle>(
	handle: T,
	guard: ElementQueryGuard,
): T & ElementQueryHelpers {
	const enriched = handle as T & ElementQueryHelpers;
	const run = <R>(label: string, read: () => Promise<R>): Promise<R> =>
		guard(label, signal => untilAborted(signal, read));
	enriched.text = () => run("handle.text()", () => handle.evaluate(readText));
	enriched.html = () => run("handle.html()", () => handle.evaluate(readHtml));
	enriched.value = () => run("handle.value()", () => handle.evaluate(readValue));
	enriched.attr = name => run("handle.attr()", () => handle.evaluate(readAttribute, name));
	enriched.styles = props =>
		run("handle.styles()", () => handle.evaluate(readStyles, props ?? [...DEFAULT_STYLE_PROPERTIES]));
	enriched.isEnabled = () => run("handle.isEnabled()", () => handle.evaluate(readEnabled));
	enriched.isChecked = () => run("handle.isChecked()", () => handle.evaluate(readChecked));
	return enriched;
}

/** Wait until text appears in the document body or a scoped element. */
export async function waitForPageText(
	page: Page,
	text: string,
	opts: { timeout: number; selector?: string; exact?: boolean; signal: AbortSignal },
): Promise<void> {
	const deadline = Date.now() + opts.timeout;
	const readBody = () =>
		page.evaluate(
			() =>
				(globalThis as unknown as { document: { body?: { innerText?: string } } }).document.body?.innerText ?? "",
		);
	while (Date.now() <= deadline) {
		let content: string | null;
		try {
			content = opts.selector
				? await queryText(page, opts.selector, opts.signal)
				: await untilAborted(opts.signal, readBody);
		} catch (error) {
			// The text may well be on the page a navigation is bringing in; read that one on the next poll.
			if (opts.signal.aborted || !isNavigatedContextError(error)) throw error;
			content = null;
		}
		if (content !== null) {
			const candidate = content.trim();
			if (opts.exact ? candidate === text : candidate.includes(text)) return;
		}
		await untilAborted(opts.signal, () => Bun.sleep(Math.min(100, Math.max(1, deadline - Date.now()))));
	}
	throw new ToolError(`tab.waitForText(${JSON.stringify(text)}) timed out after ${opts.timeout}ms`);
}

/** Options for {@link waitForPagePredicate}. */
export interface PagePredicateWaitOptions {
	/** Give up after this many ms. */
	timeout: number;
	/** Poll interval in ms (default 100, floor 10). */
	polling?: number;
	signal: AbortSignal;
}

/**
 * Poll a page-world predicate (a function, or an expression's source) in `frame`'s main world, where the
 * page's own globals live, until it returns a truthy value, and resolve with that value. Polls on a timer
 * rather than animation frames, which a background tab does not run; a predicate that throws fails the wait.
 */
export async function waitForPagePredicate(
	frame: Frame,
	label: string,
	predicate: unknown,
	opts: PagePredicateWaitOptions,
): Promise<unknown> {
	if (!isPagePredicate(predicate)) {
		throw new ToolError(`${label} expects a function or an expression string; got ${typeof predicate}`);
	}
	const interval = Math.max(10, opts.polling ?? 100);
	const deadline = Date.now() + opts.timeout;
	while (Date.now() <= deadline) {
		let value: unknown;
		try {
			value = await untilAborted(opts.signal, () => frame.mainRealm().evaluate(predicate));
		} catch (error) {
			// The condition may well hold on the page a navigation is bringing in; check that one on the next poll.
			if (opts.signal.aborted || !isNavigatedContextError(error)) throw error;
			value = undefined;
		}
		if (value) return value;
		await untilAborted(opts.signal, () => Bun.sleep(Math.min(interval, Math.max(1, deadline - Date.now()))));
	}
	throw new ToolError(`${label} timed out after ${opts.timeout}ms`);
}

function isPagePredicate(value: unknown): value is string | (() => unknown) {
	return typeof value === "string" || typeof value === "function";
}
