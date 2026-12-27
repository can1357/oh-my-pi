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

/**
 * What `tab.waitForText` tests text with: a string matches in any case, or all of the text with `exact`. Only a plain
 * string is looked for `inShadow` roots: those texts are pieces of the page in no set order, which `exact`, an anchor
 * or a lookahead would misread.
 */
export function waitTextPattern(
	text: string | RegExp,
	exact = false,
): { source: string; flags: string; inShadow: boolean } {
	if (types.isRegExp(text)) return { source: text.source, flags: text.flags, inShadow: false };
	const literal = RegExp.escape(String(text));
	return exact
		? { source: `^${literal}$`, flags: "", inShadow: false }
		: { source: literal, flags: "i", inShadow: true };
}

/** `tab.waitForText(…)` as its errors name it. */
export function waitTextLabel(text: string | RegExp): string {
	return `tab.waitForText(${types.isRegExp(text) ? String(text) : JSON.stringify(text)})`;
}

/**
 * Page-side: whether a {@link waitTextPattern} matches the trimmed text of `element` (the body when null). The page
 * runs the pattern, so one that backtracks for long cannot stall omp. That text leaves out open shadow roots, so
 * `inShadow` then tries the `innerText` of the largest elements in them that hold no slot and no component: around
 * one, `innerText` runs together text that something is shown between. Getters come from the prototypes because a
 * form's own properties are its controls' names. Self-contained, so cmux embeds its source.
 */
export function textMatches(element: Element | null, source: string, flags: string, inShadow: boolean): boolean {
	type PageNode = { innerText?: string; textContent: string | null };
	type Walker = { nextNode(): PageNode | null; nextSibling(): PageNode | null; parentNode(): PageNode | null };
	// cmux runs this in the page's own world, where a page may have reused the name of a DOM class.
	type PageClass<T = object> = { new (): object; prototype?: Partial<T> } | undefined;
	const page = globalThis as unknown as {
		document: { body: PageNode | null };
		Document: PageClass<{ createTreeWalker(root: PageNode, show: number): Walker }>;
		Node: PageClass;
		Element: PageClass<{ getClientRects(): { length: number } }>;
		HTMLElement: PageClass;
	};
	const target: PageNode | null = element ?? page.document.body;
	const matches = (text: string) => new RegExp(source, flags).test(text.trim());
	if (matches(target?.innerText ?? target?.textContent ?? "")) return true;
	if (!inShadow || !target) return false;

	const getter = (type: PageClass, name: string) =>
		type?.prototype && Object.getOwnPropertyDescriptor(type.prototype, name)?.get;
	const shadowRoot = getter(page.Element, "shadowRoot");
	const localName = getter(page.Element, "localName");
	const parentNode = getter(page.Node, "parentNode");
	const innerText = getter(page.HTMLElement, "innerText");
	const getClientRects = page.Element?.prototype?.getClientRects;
	const createTreeWalker = page.Document?.prototype?.createTreeWalker;
	if (!page.Element || !shadowRoot || !localName || !getClientRects) return false;
	if (!page.HTMLElement || !innerText || !parentNode || !createTreeWalker) return false;
	const { Element: PageElement, HTMLElement: PageHtmlElement } = page;
	// An xpath `text()` selector finds a Text node, which holds no elements.
	if (!(target instanceof PageElement)) return false;

	const elementsIn = (root: PageNode) => createTreeWalker.call(page.document, root, 1);
	// Slots, components (a closed root cannot be seen, so any custom element counts), and every element around one.
	const interrupted = new Set<PageNode>();
	// Grows while it is walked: `target`, then every open root below it. No recursion, so depth cannot end the wait.
	const scopes: PageNode[] = [target];
	for (const scope of scopes) {
		const elements = elementsIn(scope);
		for (let node = scope === target ? target : elements.nextNode(); node; node = elements.nextNode()) {
			const root: PageNode | null = shadowRoot.call(node);
			const name: string = localName.call(node);
			if (root) scopes.push(root);
			if (!root && name !== "slot" && !name.includes("-")) continue;
			for (let up = node; up && !interrupted.has(up); up = parentNode.call(up)) interrupted.add(up);
		}
	}
	for (const root of scopes.slice(1)) {
		const elements = elementsIn(root);
		for (let node = elements.nextNode(); node;) {
			// The `innerText` of an element without a box (hidden, or taken in by no slot) is its `textContent`, hidden text
			// and all. `checkVisibility` would not do: WebKit has none before Safari 17.4, and calls an unslotted one visible.
			const whole =
				!interrupted.has(node) && node instanceof PageHtmlElement && getClientRects.call(node).length > 0;
			if (!whole) {
				node = elements.nextNode();
				continue;
			}
			if (matches(innerText.call(node))) return true;
			// On to the next element that is not inside this one.
			node = elements.nextSibling();
			while (!node && elements.parentNode()) node = elements.nextSibling();
		}
	}
	return false;
}

/** Wait until text appears in the document body or a scoped element. */
export async function waitForPageText(
	page: Page,
	text: string | RegExp,
	opts: { timeout: number; selector?: string; exact?: boolean; signal: AbortSignal },
): Promise<void> {
	const deadline = Date.now() + opts.timeout;
	const { selector, signal } = opts;
	const { source, flags, inShadow } = waitTextPattern(text, opts.exact);
	while (Date.now() <= deadline) {
		try {
			const found = selector
				? await withFirst(page, selector, signal, false, handle =>
						handle.evaluate(textMatches, source, flags, inShadow),
					)
				: await untilAborted(signal, () => page.evaluate(textMatches, null, source, flags, inShadow));
			if (found) return;
		} catch (error) {
			// The text may well be on the page a navigation is bringing in; read that one on the next poll.
			if (signal.aborted || !isNavigatedContextError(error)) throw error;
		}
		await untilAborted(signal, () => Bun.sleep(Math.min(100, Math.max(1, deadline - Date.now()))));
	}
	throw new ToolError(`${waitTextLabel(text)} timed out after ${opts.timeout}ms`);
}
