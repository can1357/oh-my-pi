import { prompt } from "@oh-my-pi/pi-utils";
import type { ElementHandle, Frame, JSHandle, Page } from "puppeteer-core";
import { ToolError } from "../../tool-errors";
import browserWaitSelectorTemplate from "../../../prompts/tools/browser-wait-selector.md" with { type: "text" };
import {
	type AriaHrefMap,
	collectAriaSnapshotRefs,
	postProcessAriaSnapshot,
	type SnapshotPostProcessOptions,
} from "../snapshot-plus";
import ariaBundle from "./aria-snapshot.bundle.txt" with { type: "text" };
// Generated, committed artifact: Playwright's pinned injected ARIA-snapshot sources (Apache-2.0)
// bundled to CJS. Not vendored — regenerate with `bun scripts/generate-aria-snapshot.ts`.

export interface AriaSnapshotOptions extends SnapshotPostProcessOptions {
	/** Maximum tree depth to render. */
	depth?: number;
	/** Append `[box=x,y,w,h]` bounding boxes to each node. */
	boxes?: boolean;
	/** Return a revisioned full, unchanged, or delta result. */
	diff?: boolean;
}

/** Raw snapshot text and resolved link destinations produced in a browser realm. */
export interface AriaSnapshotPayload {
	snapshot: string;
	hrefs: Record<string, string>;
}

/** Runs the CJS bundle in a throwaway module scope; nothing is installed on `window`. */
const BUNDLE_SCOPE = `var module = { exports: {} };\n${ariaBundle}\n`;

/** Page JS filling `hrefs` with the destinations of the link refs iterated by `refs`. */
const collectHrefs = (refs: string): string =>
	`var hrefs = {}; for (var ref of ${refs}) { var el = module.exports.resolveAriaRef(ref); if (el && el.tagName === "A" && el.href) hrefs[ref] = el.href; }`;

/**
 * Page-side evaluator built once in the worker, never inside the page, so page CSP never applies.
 * Our Puppeteer patch routes these unmarked functions through its isolated world, so capture and
 * ref resolution share one `_ariaRef` expando namespace hidden from page scripts. The cmux backend
 * evaluates its standalone script in the page world, so refs are backend-local.
 */
function buildEvaluator(params: string[], body: string): (...args: unknown[]) => unknown {
	return new Function(...params, `${BUNDLE_SCOPE}${body}`) as (...args: unknown[]) => unknown;
}

// Handles (root) must stay top-level args: Puppeteer only unwraps JSHandles
// passed positionally to page.evaluate, never ones nested inside an object.
const evaluateAriaSnapshot = buildEvaluator(["root", "request"], "return module.exports.ariaSnapshot(root, request);");
const evaluateResolveRef = buildEvaluator(["ref"], "return module.exports.resolveAriaRef(ref);");
const evaluateAriaHrefs = buildEvaluator(["refs"], `${collectHrefs("refs")} return hrefs;`);

const snapshotRequest = (options: AriaSnapshotOptions) => ({ depth: options.depth, boxes: options.boxes });

/**
 * Capture a Playwright-format ARIA snapshot of `root` (or the whole document when null) in `ai`
 * mode: every node carries a `[ref=eN]` id, renumbered from e1 per call and valid until the next.
 */
export async function captureAriaSnapshot(
	page: Page | Frame,
	root: ElementHandle | null,
	options: AriaSnapshotOptions = {},
): Promise<string> {
	const request = snapshotRequest(options);
	const snapshot = (await page.evaluate(evaluateAriaSnapshot as never, root as never, request as never)) as string;
	const hrefs = options.urls
		? ((await page.evaluate(evaluateAriaHrefs as never, collectAriaSnapshotRefs(snapshot) as never)) as AriaHrefMap)
		: {};
	return postProcessAriaSnapshot(snapshot, options, hrefs);
}

/** Resolve a `[ref=eN]` id from the latest snapshot to a live `ElementHandle`, or null when stale. */
export async function resolveAriaRefHandle(page: Page | Frame, ref: string): Promise<ElementHandle | null> {
	const handle = (await page.evaluateHandle(evaluateResolveRef as never, ref as never)) as JSHandle;
	const element = handle.asElement();
	if (!element) await handle.dispose().catch(() => undefined);
	return element as ElementHandle | null;
}

/**
 * Playwright-only selector engines/pseudos no backend can parse; matched to fail fast instead of
 * waiting out the action timeout. Skipped for query-handler prefixes ({@link SELECTOR_ENGINE_PREFIXES}).
 */
const PLAYWRIGHT_ONLY_SELECTOR_RE =
	/:has-text\(|:text\(|:text-is\(|:text-matches\(|:visible\b|:hidden\b|:nth-match\(|:near\(|:above\(|:below\(|:right-of\(|:left-of\(/;

function describeNonString(selector: unknown): string {
	if (selector === null || selector === undefined) return "no selector (null/undefined passed)";
	if (typeof selector === "number")
		return "a number (an observe() id goes through tab.id(n); to pause for milliseconds, sleep in the cell with await Bun.sleep(ms) or call wait(ms) inside tab.run)";
	if (typeof selector === "function")
		return "a function (to wait for a page condition, call tab.waitForFunction(fn, { timeout }), or use tab.waitForText/tab.waitForUrl)";
	if (typeof selector !== "object") return `a ${typeof selector}`;
	if ("then" in selector && typeof selector.then === "function") return "a Promise (missing await?)";
	const proto = Object.getPrototypeOf(selector);
	const plain = proto === Object.prototype || proto === null;
	return plain && !Object.values(selector).some(value => typeof value === "function")
		? "an options object (the selector comes first; to wait for time or a condition, use wait(ms | predicate) inside tab.run)"
		: "an element handle";
}

/**
 * Guard the selector funnels: `run` code often passes an ElementHandle (or its un-awaited Promise)
 * where a string belongs, which would otherwise throw the opaque `A.trim is not a function`.
 */
export function assertSelectorString(selector: unknown): asserts selector is string {
	if (typeof selector === "string") return;
	throw new ToolError(
		`Browser selector must be a string; got ${describeNonString(selector)}. ` +
			"tab.click/type/fill/waitFor take string selectors only — " +
			'call the element\'s own method instead (tab.id(n).click()) or pass a string like "aria-ref=eN".',
	);
}

/** Query-handler and legacy prefixes whose selectors are never Playwright syntax. */
const SELECTOR_ENGINE_PREFIXES = [
	"aria/",
	"text/",
	"xpath/",
	"pierce/",
	"label/",
	"placeholder/",
	"testid/",
	"alt/",
	"title/",
	"role/",
	"aria-ref=",
	"aria-ref/",
	"ariaref/",
	"p-",
] as const;

/** The retired `p-<engine>/` query-handler prefixes still accepted. */
const LEGACY_SELECTOR_PREFIXES = ["p-aria/", "p-text/", "p-xpath/", "p-pierce/"] as const;

/**
 * Guard a selector wait (`waitFor`, `waitForSelector`) by the call's name (`tab.waitFor`). A function or a
 * number there is a condition or a sleep the agent meant: name the helper that waits for that instead.
 */
export function assertWaitSelector(call: string, selector: unknown): asserts selector is string {
	const owner = call.slice(0, call.lastIndexOf("."));
	if (typeof selector === "function") {
		throw new ToolError(prompt.render(browserWaitSelectorTemplate, { call, owner, function: true }).trim());
	}
	if (typeof selector === "number") {
		throw new ToolError(prompt.render(browserWaitSelectorTemplate, { call, owner, selector }).trim());
	}
	assertSelectorString(selector);
}

/**
 * Reject a selector no backend parses: a non-string, Playwright-only syntax outside a query-handler
 * prefix, or an unknown `p-<engine>/` prefix. The puppeteer and Tern parsers share it so both refuse the same input.
 */
export function assertSupportedSelector(selector: unknown): asserts selector is string {
	assertSelectorString(selector);
	if (
		!SELECTOR_ENGINE_PREFIXES.some(prefix => selector.startsWith(prefix)) &&
		PLAYWRIGHT_ONLY_SELECTOR_RE.test(selector)
	) {
		throw new ToolError(
			`Playwright-only selector ${JSON.stringify(selector)} is not supported by the browser tool. ` +
				`Use a puppeteer text selector ("text/Allow all"), an aria selector ("aria/Name"), CSS, or "xpath/...".`,
		);
	}
	// Only an engine-shaped `p-<name>/` prefix is a retired query handler; `p-button` is a custom element (PrimeNG).
	if (/^p-[a-z]+\//.test(selector) && !LEGACY_SELECTOR_PREFIXES.some(prefix => selector.startsWith(prefix))) {
		throw new ToolError(
			`Unsupported selector prefix. Use CSS or puppeteer query handlers (aria/, text/, xpath/, pierce/). Got: ${selector}`,
		);
	}
}

/**
 * Recognize a snapshot-ref selector (`aria-ref=e5`, `aria-ref/e5`, `ariaref/e5`, bare `e5`/`@e5`)
 * and return the ref id, else null. Bare ids are safe to claim: agents copy them straight from the
 * YAML, an eN tag is not real HTML, and the tab-worker's observe ids are numeric.
 */
export function parseAriaRefSelector(selector: string): string | null {
	assertSelectorString(selector);
	return /^(?:(?:aria-ref=|aria-ref\/|ariaref\/)\s*|@?)(e\d+)$/.exec(selector.trim())?.[1] ?? null;
}

/**
 * Self-contained page expression for the cmux backend's script-string `browser.eval` RPC (no
 * ElementHandles): snapshots the CSS `selector` match or the document; `tail` sees `snapshot`.
 */
function pageSnapshotScript(selector: string | undefined, options: AriaSnapshotOptions, tail: string): string {
	const sel = selector ? JSON.stringify(selector) : "null";
	return `(function(){${BUNDLE_SCOPE}var __sel=${sel};var __root=__sel?document.querySelector(__sel):null;if(__sel&&!__root)throw new Error("tab.ariaSnapshot: selector "+__sel+" matched no element");var snapshot=module.exports.ariaSnapshot(__root,${JSON.stringify(snapshotRequest(options))});${tail}})()`;
}

/** Build the cmux page-world expression returning the ARIA snapshot YAML. */
export function buildAriaSnapshotScript(selector: string | undefined, options: AriaSnapshotOptions = {}): string {
	return pageSnapshotScript(selector, options, "return snapshot;");
}

/** Build the cmux page-world expression returning snapshot text plus link destinations. */
export function buildAriaSnapshotPayloadScript(
	selector: string | undefined,
	options: AriaSnapshotOptions = {},
): string {
	const refs = "Array.from(snapshot.matchAll(/\\[ref=(e\\d+)\\]/g),function(match){return match[1];})";
	const hrefs = options.urls === true ? collectHrefs(refs) : "var hrefs={};";
	return pageSnapshotScript(selector, options, `${hrefs}return {snapshot:snapshot,hrefs:hrefs};`);
}
