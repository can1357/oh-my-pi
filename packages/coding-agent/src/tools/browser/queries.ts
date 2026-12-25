import { types } from "node:util";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tool-errors";
import type { ElementHandle, Page } from "puppeteer-core";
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

/**
 * Whether a {@link waitTextPattern} matches the trimmed text one of `elements` renders (the body when null).
 * `innerText` of an element that is not rendered is its `textContent`, hidden text and all, so such an element never
 * counts. Every backend tests this in the page, where a pattern that backtracks for long stalls the page, not omp.
 */
export function rendersText(elements: Element[] | null, source: string, flags: string): boolean {
	type PageNode = {
		nodeType: number;
		innerText?: string;
		textContent: string | null;
		assignedSlot?: PageNode | null;
		parentElement: PageNode | null;
		shadowRoot?: unknown;
		getRootNode(): { host?: PageNode };
	};
	const page = globalThis as unknown as {
		document: { body: PageNode | null };
		getComputedStyle(node: PageNode): { display: string };
	};
	const rendered = (target: PageNode) => {
		let node: PageNode | null = target;
		while (node) {
			// An xpath `text()` selector finds a Text node, which has no style of its own.
			if (node.nodeType === 1 && page.getComputedStyle(node).display === "none") return false;
			// A shadow host draws only the children its slots take.
			if (!node.assignedSlot && node.parentElement?.shadowRoot) return false;
			node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host ?? null;
		}
		return true;
	};
	const targets = (elements as unknown as PageNode[] | null) ?? (page.document.body ? [page.document.body] : []);
	return targets.some(target => {
		const text = target.innerText ?? target.textContent ?? "";
		return new RegExp(source, flags).test(text.trim()) && rendered(target);
	});
}

/**
 * What `tab.waitForText` looks for, as {@link rendersText} takes it: a string ignores case, or is all of the text with
 * `exact`.
 */
export function waitTextPattern(text: string | RegExp, exact = false): { source: string; flags: string } {
	if (types.isRegExp(text)) return { source: text.source, flags: text.flags };
	const literal = RegExp.escape(String(text));
	return exact ? { source: `^${literal}$`, flags: "" } : { source: literal, flags: "i" };
}

/** `tab.waitForText(…)` as its errors name it. */
export function waitTextLabel(text: string | RegExp): string {
	return `tab.waitForText(${types.isRegExp(text) ? String(text) : JSON.stringify(text)})`;
}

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
	text: string | RegExp,
	opts: { timeout: number; selector?: string; exact?: boolean; signal: AbortSignal },
): Promise<void> {
	const deadline = Date.now() + opts.timeout;
	const { selector, signal } = opts;
	const { source, flags } = waitTextPattern(text, opts.exact);
	while (Date.now() <= deadline) {
		try {
			const found = await untilAborted(signal, () =>
				selector
					? page.$$eval(selector, rendersText, source, flags)
					: page.evaluate(rendersText, null, source, flags),
			);
			if (found) return;
		} catch (error) {
			// The text may well be on the page a navigation is bringing in; read that one on the next poll.
			if (signal.aborted || !isNavigatedContextError(error)) throw error;
		}
		await untilAborted(signal, () => Bun.sleep(Math.min(100, Math.max(1, deadline - Date.now()))));
	}
	throw new ToolError(`${waitTextLabel(text)} timed out after ${opts.timeout}ms`);
}
