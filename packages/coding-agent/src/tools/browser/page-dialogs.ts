import type { Page } from "puppeteer-core";

/** An in-page dialog the page shows now: a modal, an ARIA dialog or an open `<dialog>`. */
export interface PageDialog {
	/** CSS selector for the dialog element, unique in its document. */
	selector: string;
	/** Its visible text, whitespace collapsed (at most 1000 characters). */
	text: string;
	/** Labels of the visible buttons inside it, in document order. */
	buttons: string[];
	/** URL of the same-origin frame holding it; absent for the main frame. */
	frame?: string;
}

/** A {@link PageDialog} with the identity the page gave its element, kept while the document lives. */
interface ShownDialog extends PageDialog {
	id: string;
}

/**
 * Page script: the in-page dialogs shown in the document and its same-origin frames, outermost only. Each element gets
 * an id under a symbol key, so one dialog shown across several looks is told from a new one; the id starts with the
 * top document's time origin, so a navigation never reuses one.
 */
const SHOWN_DIALOGS_SOURCE = `(() => {
	const SHOWN = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], .modal.in, .modal.show, dialog[open]';
	const BUTTONS = 'button, [role="button"], input[type="button"], input[type="submit"], input[type="reset"], a.btn';
	const counter = Symbol.for("omp.pageDialogCounter");
	const tag = Symbol.for("omp.pageDialogId");
	if (!window[counter]) Object.defineProperty(window, counter, { value: { next: 0, origin: String(performance.timeOrigin) } });
	const ids = window[counter];
	const flat = (text, max) => {
		const collapsed = String(text ?? "").replace(/\\s+/g, " ").trim();
		return collapsed.length > max ? collapsed.slice(0, max - 1) + "\\u2026" : collapsed;
	};
	const shown = element => {
		const visible = element.checkVisibility
			? element.checkVisibility({ opacityProperty: true, visibilityProperty: true })
			: element.getClientRects().length > 0;
		if (!visible) return false;
		const rect = element.getBoundingClientRect();
		return rect.width >= 1 && rect.height >= 1;
	};
	const unique = (doc, selector) => {
		try {
			return doc.querySelectorAll(selector).length === 1;
		} catch {
			return false;
		}
	};
	const selectorOf = (element, doc) => {
		const byId = element.id ? "#" + CSS.escape(element.id) : "";
		if (byId && unique(doc, byId)) return byId;
		const role = element.getAttribute("role");
		const own =
			element.localName +
			Array.from(element.classList).slice(0, 3).map(name => "." + CSS.escape(name)).join("") +
			(role ? "[role=" + JSON.stringify(role) + "]" : "");
		if (unique(doc, own)) return own;
		const parts = [];
		for (let node = element; node.parentElement; node = node.parentElement) {
			const nodeId = node.id ? "#" + CSS.escape(node.id) : "";
			if (nodeId && unique(doc, nodeId)) {
				parts.unshift(nodeId);
				break;
			}
			const same = Array.from(node.parentElement.children).filter(child => child.localName === node.localName);
			parts.unshift(same.length > 1 ? node.localName + ":nth-of-type(" + (same.indexOf(node) + 1) + ")" : node.localName);
		}
		return parts.join(" > ");
	};
	const found = [];
	const visit = (doc, frame, depth) => {
		for (const element of doc.querySelectorAll(SHOWN)) {
			if (!shown(element)) continue;
			const outer = element.parentElement?.closest(SHOWN);
			if (outer && shown(outer)) continue;
			if (!element[tag]) Object.defineProperty(element, tag, { value: ids.origin + ":" + ids.next++ });
			const id = element[tag];
			const buttons = [];
			for (const button of element.querySelectorAll(BUTTONS)) {
				if (!shown(button)) continue;
				const label = flat(button.innerText || button.value || button.getAttribute("aria-label") || button.title, 60);
				if (label && !buttons.includes(label)) buttons.push(label);
				if (buttons.length >= 10) break;
			}
			const dialog = { id, selector: selectorOf(element, doc), text: flat(element.innerText, 1000), buttons };
			if (frame) dialog.frame = frame;
			found.push(dialog);
		}
		if (depth >= 3) return;
		for (const child of doc.querySelectorAll("iframe, frame")) {
			let inner = null;
			try {
				inner = child.contentDocument;
			} catch {}
			if (inner && shown(child)) visit(inner, inner.location.href, depth + 1);
		}
	};
	visit(document, undefined, 0);
	return found;
})()`;

/** Page expression for the dialogs shown now, without their ids: `tab.pageDialogs()` on any backend that evaluates. */
export const PAGE_DIALOGS_EXPRESSION = `${SHOWN_DIALOGS_SOURCE}.map(({ id, ...dialog }) => dialog)`;

/**
 * The value of `expression` in `page`'s main frame. Puppeteer's `evaluate` runs with a user gesture, which renews the
 * page's transient user activation (and DevTools may run it between two statements of a page handler); a look at the
 * page must not hand it an activation the user never gave, so this evaluates without one.
 */
async function evaluateWithoutGesture(page: Page, expression: string): Promise<unknown> {
	const { result, exceptionDetails } = await page
		.mainFrame()
		.client.send("Runtime.evaluate", { expression, returnByValue: true });
	if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
	return result.value;
}

/** The in-page dialogs `page` shows now, in its main frame and same-origin frames. */
export async function listPageDialogs(page: Page): Promise<PageDialog[]> {
	return (await evaluateWithoutGesture(page, PAGE_DIALOGS_EXPRESSION)) as PageDialog[];
}

/** The notice for a dialog the page showed: what it says, where it is, and what it offers. */
export function pageDialogNotice(dialog: PageDialog): string {
	const text = dialog.text.length > 200 ? `${dialog.text.slice(0, 199)}…` : dialog.text;
	const where = dialog.frame ? `${dialog.selector} in frame ${dialog.frame}` : dialog.selector;
	const buttons = dialog.buttons.length > 0 ? `; buttons: ${dialog.buttons.join(", ")}` : "";
	return text
		? `the page opened a dialog: "${text}" (${where}${buttons})`
		: `the page opened a dialog with no text (${where}${buttons})`;
}

/** A dialog shown again this soon after it was reported is the same appearance flickering, not a new one. */
const REPORT_AGAIN_AFTER_MS = 5_000;
/** How long a look may take before the watcher stops waiting on it; a busy or stopped page answers late. */
const LOOK_TIMEOUT_MS = 2_000;

/**
 * Watches a page for in-page dialogs it shows ({@link PageDialog}) while runs are in flight, by looking at the page
 * on an interval: a page evaluation, which works through the relay and across navigations. `onShown` gets each dialog
 * once per appearance: one that stays shown across looks and calls is reported once, and one that hides and shows again
 * within {@link REPORT_AGAIN_AFTER_MS} is not reported again.
 */
export class PageDialogWatcher {
	readonly #page: Page;
	readonly #onShown: (dialog: PageDialog) => void;
	/** Whether the page cannot answer an evaluation now, as while a JavaScript dialog holds it. */
	readonly #blocked: () => boolean;
	/** Ids shown at the last look. */
	#shown = new Set<string>();
	#reportedAt = new Map<string, number>();
	#look?: Promise<void>;
	#timer?: NodeJS.Timeout;

	constructor(page: Page, onShown: (dialog: PageDialog) => void, blocked: () => boolean) {
		this.#page = page;
		this.#onShown = onShown;
		this.#blocked = blocked;
	}

	/** Look now, then every `intervalMs` until {@link stop}. */
	start(intervalMs = 500): void {
		this.stop();
		void this.look();
		this.#timer = setInterval(() => void this.look(), intervalMs);
	}

	stop(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/**
	 * Look at the page once and report what it newly shows; a look still running is joined, not repeated. Resolves
	 * after `waitMs` at the latest, leaving a slow look running.
	 */
	async look(waitMs = LOOK_TIMEOUT_MS): Promise<void> {
		if (!this.#look) {
			if (this.#blocked() || this.#page.isClosed()) return;
			this.#look = this.#lookOnce().finally(() => {
				this.#look = undefined;
			});
		}
		const { promise, resolve } = Promise.withResolvers<void>();
		const timer = setTimeout(resolve, waitMs);
		try {
			await Promise.race([this.#look, promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	async #lookOnce(): Promise<void> {
		let dialogs: ShownDialog[];
		try {
			dialogs = (await evaluateWithoutGesture(this.#page, SHOWN_DIALOGS_SOURCE)) as ShownDialog[];
		} catch {
			// Mid-navigation or a closed page: the next look sees the new document.
			return;
		}
		const now = Date.now();
		const shown = new Set<string>();
		for (const { id, ...dialog } of dialogs) {
			shown.add(id);
			if (this.#shown.has(id)) continue;
			const reported = this.#reportedAt.get(id);
			if (reported !== undefined && now - reported < REPORT_AGAIN_AFTER_MS) continue;
			this.#reportedAt.set(id, now);
			this.#onShown(dialog);
		}
		this.#shown = shown;
		for (const [id, at] of this.#reportedAt) {
			if (!shown.has(id) && now - at >= REPORT_AGAIN_AFTER_MS) this.#reportedAt.delete(id);
		}
	}
}
