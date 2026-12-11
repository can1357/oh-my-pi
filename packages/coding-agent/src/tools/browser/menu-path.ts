/**
 * Where an element sits among a page's menus: the menu items, headings and named regions above it, read from the DOM.
 *
 * One page-side function, {@link pageMenuScan}, serves both `tab.observe()` (a `path` for elements whose names
 * collide or that sit in a menu) and `tab.act()` (menu items a closed menu hides, with the menu items to hover to
 * reveal them). It is self-contained: it runs serialized in the page.
 */

/** Attribute `tab.act()` tags hidden menu items (`hN`) and the menu items revealing them (`tN`) with. */
export const MENU_TAG_ATTRIBUTE = "data-omp-act";

/** Most hidden menu items one scan lists. */
export const HIDDEN_MENU_ITEMS = 200;

/** A menu item that opens the next level of a hidden item's menu. */
export interface MenuOpener {
	/** {@link MENU_TAG_ATTRIBUTE} value: `tN`. */
	tag: string;
	label: string;
	/** Clicking it opens its menu instead of navigating: a button, a `javascript:`/`#` link, a disclosure. */
	click: boolean;
}

/** A menu item a closed menu hides, and how to reveal it. */
export interface HiddenMenuItem {
	/** {@link MENU_TAG_ATTRIBUTE} value: `hN`. */
	tag: string;
	role: string;
	label: string;
	/** Its `href` as written, `javascript:void(0)` included. */
	url?: string;
	/** Menu items, headings and named regions above it, outermost first. */
	path: string[];
	/** Menu items to hover in order, outermost first, until it shows. */
	reveal: MenuOpener[];
}

/** What {@link pageMenuScan} reads: one element's ancestry, or the page's hidden menu items. */
export interface MenuScan {
	path: string[];
	items: HiddenMenuItem[];
}

/** The DOM element surface {@link pageMenuScan} uses. */
interface PageNode {
	readonly tagName: string;
	readonly id: string;
	readonly textContent: string | null;
	readonly parentElement: PageNode | null;
	readonly previousElementSibling: PageNode | null;
	getAttribute(name: string): string | null;
	setAttribute(name: string, value: string): void;
	removeAttribute(name: string): void;
	matches(selector: string): boolean;
	closest(selector: string): PageNode | null;
	contains(other: PageNode): boolean;
	querySelector(selector: string): PageNode | null;
	querySelectorAll(selector: string): Iterable<PageNode> & { readonly length: number };
	checkVisibility?(options: Record<string, boolean>): boolean;
}

/**
 * Page-side: with a `target`, its ancestry (`path`: menu items, headings and named regions above it, outermost
 * first). Without, every hidden menu item of the document (up to `limit`) that a visible menu item reveals,
 * each tagged `attribute="hN"` and its openers `attribute="tN"`; earlier tags are cleared first.
 */
export function pageMenuScan(target: unknown, limit: number, attribute: string): MenuScan {
	const start = target as PageNode | null;
	const page = globalThis as unknown as {
		document: PageNode & { body: PageNode | null; getElementById(id: string): PageNode | null };
		CSS: { escape(value: string): string };
	};
	const doc = page.document;
	const TRIGGER =
		"a[href],a[onclick],button,summary,[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=button],[role=link],[role=tab],[aria-haspopup]:not([aria-haspopup=false]),[aria-expanded]";
	const HEADING = "h1,h2,h3,h4,h5,h6,[role=heading]";
	const REGION =
		"nav,aside,section,form,dialog,[role=navigation],[role=region],[role=menu],[role=menubar],[role=dialog],[role=complementary],[role=tablist],[role=group]";
	const ITEM =
		"a[href],a[onclick],button,[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=link],[role=button]";
	const SAFE_CLICK = "button,summary,[aria-expanded],[aria-haspopup]:not([aria-haspopup=false])";
	const clip = (value: string): string => (value.length <= 80 ? value : `${value.slice(0, 79).trimEnd()}…`);
	const textOf = (node: PageNode): string => (node.textContent ?? "").replace(/\s+/g, " ").trim();
	const nameOf = (node: PageNode, own: boolean): string => {
		const label = node.getAttribute("aria-label")?.trim();
		if (label) return clip(label);
		const labelledBy = node.getAttribute("aria-labelledby");
		if (labelledBy) {
			const parts: string[] = [];
			for (const id of labelledBy.split(/\s+/)) {
				const labeller = id ? doc.getElementById(id) : null;
				const text = labeller ? textOf(labeller) : "";
				if (text) parts.push(text);
			}
			if (parts.length > 0) return clip(parts.join(" "));
		}
		if (!own) return "";
		return clip(textOf(node) || (node.getAttribute("title") ?? "").trim());
	};
	const shown = (node: PageNode): boolean =>
		node.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) ?? true;
	const hidden = (node: PageNode): boolean => !shown(node) || node.closest('[aria-hidden="true"]') !== null;
	const opensMenu = (node: PageNode): boolean =>
		node.matches(SAFE_CLICK) ||
		!node.matches("a[href]") ||
		/^\s*(?:#|javascript:|$)/i.test(node.getAttribute("href") ?? "");
	interface Level {
		node: PageNode;
		text: string;
		opener: boolean;
	}
	/** The item or heading just before `branch` that names the submenu `branch` is; `holder` holds both. */
	const openerOf = (branch: PageNode, holder: PageNode, element: PageNode): Level | undefined => {
		if (branch.matches(TRIGGER)) return undefined;
		const level = (node: PageNode, opener: boolean): Level | undefined => {
			const text = nameOf(node, true);
			return text ? { node, text, opener } : undefined;
		};
		if (branch.id) {
			const control = doc.querySelector(`[aria-controls~="${page.CSS.escape(branch.id)}"]`);
			if (control && !control.contains(element)) return level(control, true);
		}
		if (branch.matches("li,[role=listitem]")) return undefined;
		const inItem = holder.matches("li,[role=menuitem],[role=none],[role=presentation]");
		let sibling = branch.previousElementSibling;
		for (let step = 0; sibling && step < 3; step++, sibling = sibling.previousElementSibling) {
			if (sibling.matches(HEADING)) return level(sibling, false);
			if (sibling.matches(TRIGGER)) return level(sibling, true);
			if (inItem) {
				const triggers = sibling.querySelectorAll(TRIGGER).length;
				const trigger = triggers === 1 ? sibling.querySelector(TRIGGER) : null;
				if (trigger) return level(trigger, true);
				if (triggers === 0) {
					const heading = sibling.querySelector(HEADING);
					if (heading) return level(heading, false);
					if (textOf(sibling)) return level(sibling, true);
				}
			}
			if (textOf(sibling)) return undefined;
		}
		return undefined;
	};
	/** Levels above `element`, outermost first. */
	const ancestry = (element: PageNode): Level[] => {
		const levels: Level[] = [];
		let branch = element;
		for (let holder = element.parentElement; holder && holder !== doc.body; holder = holder.parentElement) {
			const opener = branch === element ? undefined : openerOf(branch, holder, element);
			if (opener && levels.at(-1)?.text !== opener.text) levels.push(opener);
			if (holder.matches(REGION)) {
				const text = nameOf(holder, false);
				if (text && levels.at(-1)?.text !== text) levels.push({ node: holder, text, opener: false });
			}
			branch = holder;
		}
		return levels.reverse();
	};
	if (start) return { path: ancestry(start).map(level => level.text), items: [] };

	for (const tagged of doc.querySelectorAll(`[${attribute}]`)) tagged.removeAttribute(attribute);
	const items: HiddenMenuItem[] = [];
	const openerTags = new Map<PageNode, string>();
	for (const node of doc.body?.querySelectorAll(ITEM) ?? []) {
		if (items.length >= limit) break;
		if (!hidden(node)) continue;
		const label = nameOf(node, true);
		if (!label) continue;
		const levels = ancestry(node);
		const openers = levels.filter(level => level.opener);
		// The outermost opener must be on screen to hover; a closed menu inside a hidden page part is not a menu.
		if (openers.length === 0 || hidden(openers[0]!.node)) continue;
		const tag = `h${items.length + 1}`;
		node.setAttribute(attribute, tag);
		const reveal: MenuOpener[] = openers.map(level => {
			let openerTag = openerTags.get(level.node);
			if (!openerTag) {
				openerTag = `t${openerTags.size + 1}`;
				openerTags.set(level.node, openerTag);
				level.node.setAttribute(attribute, openerTag);
			}
			return { tag: openerTag, label: level.text, click: opensMenu(level.node) };
		});
		const role =
			node.getAttribute("role") ??
			(node.tagName === "A" ? "link" : node.tagName === "BUTTON" ? "button" : "generic");
		const href = node.getAttribute("href");
		items.push({
			tag,
			role,
			label,
			...(href === null ? {} : { url: href }),
			path: levels.map(level => level.text),
			reveal,
		});
	}
	return { path: [], items };
}

/** Page-side: resolve once `selector` matches a shown element, `false` after `timeoutMs`. */
export function pageWaitShown(selector: string, timeoutMs: number): Promise<boolean> {
	const page = globalThis as unknown as {
		document: { querySelector(selector: string): PageNode | null };
		setTimeout(callback: () => void, ms: number): number;
	};
	const deadline = Date.now() + timeoutMs;
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const check = (): void => {
		const node = page.document.querySelector(selector);
		if (node?.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) ?? false) resolve(true);
		else if (Date.now() >= deadline) resolve(false);
		else page.setTimeout(check, 50);
	};
	check();
	return promise;
}
