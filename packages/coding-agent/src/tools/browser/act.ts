/**
 * Browser use's act helpers: `tab.act(intent)` and `tab.expect(condition)`, over the tab's ARIA snapshot.
 *
 * The judge picks the element (`../act/decide`); this module reads the tab, names its controls (interactive roles,
 * and pointer-cursor elements that hold none, plus the items of closed menus), and acts on the pick through
 * `tab.ref()`, opening a closed menu's items first.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../../sdk";
import { loadImageInput } from "../../utils/image-loading";
import { type ActCandidate, actCandidates, type ActRoles, MENU_SEPARATOR } from "../act/candidates";
import {
	type ActDecision,
	type ExpectVerdict,
	judgeCondition,
	type PickScreen,
	pickTarget,
	seesScreens,
} from "../act/decide";
import { ToolError } from "../tool-errors";
import {
	HIDDEN_MENU_ITEMS,
	type HiddenMenuItem,
	MENU_TAG_ATTRIBUTE,
	type MenuOpener,
	pageMenuScan,
	pageWaitShown,
} from "./menu-path";
import { INTERACTIVE_ROLES, parseAriaSnapshot } from "./snapshot-plus";
import type { TabCallStep } from "./tab-call";
import { runInTab } from "./tab-supervisor";

const TAB_ROLES: ActRoles = {
	control: node => INTERACTIVE_ROLES[node.role] === true,
	clickable: node => node.attributes.includes("cursor=pointer"),
};

/** Every actionable element of a tab's ARIA snapshot (Playwright YAML with `[ref=eN]` ids), in document order. */
export function snapshotCandidates(snapshot: string): ActCandidate[] {
	return actCandidates(parseAriaSnapshot(snapshot), TAB_ROLES);
}

/** How long one opened menu level gets to show its next level. */
const REVEAL_MS = 1500;

/** Selector of an element {@link pageMenuScan} tagged. */
const taggedSelector = (tag: string): string => `[${MENU_TAG_ATTRIBUTE}="${tag}"]`;

function readOpener(value: unknown): MenuOpener | undefined {
	if (!isRecord(value)) return undefined;
	const { tag, label, click } = value;
	if (typeof tag !== "string" || typeof label !== "string" || typeof click !== "boolean") return undefined;
	return { tag, label, click };
}

/** The hidden menu items of a {@link pageMenuScan} result read back from the tab; malformed entries are dropped. */
export function readHiddenMenuItems(scan: unknown): HiddenMenuItem[] {
	if (!isRecord(scan) || !Array.isArray(scan.items)) return [];
	const items: HiddenMenuItem[] = [];
	for (const entry of scan.items) {
		if (!isRecord(entry)) continue;
		const { tag, role, label, url, path, reveal } = entry;
		if (typeof tag !== "string" || typeof role !== "string" || typeof label !== "string") continue;
		if (!Array.isArray(path) || !Array.isArray(reveal)) continue;
		const openers = reveal.map(readOpener);
		if (openers.length === 0 || openers.some(opener => opener === undefined)) continue;
		items.push({
			tag,
			role,
			label,
			...(typeof url === "string" ? { url } : {}),
			path: path.filter(level => typeof level === "string"),
			reveal: openers.filter(opener => opener !== undefined),
		});
	}
	return items;
}

/** A closed menu's item as a candidate: its ref is its tag (`hN`), its `menu` the levels above it. */
export function hiddenMenuCandidate(item: HiddenMenuItem): ActCandidate {
	return {
		ref: item.tag,
		role: item.role,
		label: item.label,
		hidden: true,
		...(item.path.length > 0 ? { menu: item.path.join(MENU_SEPARATOR) } : {}),
		...(item.url === undefined ? {} : { url: item.url }),
	};
}

/**
 * Open the menus above a hidden item, outermost first, until it shows: hover each opener, then focus it (keyboard
 * menus), then click it when that opens rather than navigates.
 * @throws {ToolError} naming the menu that did not open.
 */
async function revealMenuItem(
	call: (callChain: TabCallStep[]) => Promise<unknown>,
	item: HiddenMenuItem,
	intent: string,
): Promise<void> {
	const shows = async (tag: string): Promise<boolean> =>
		(await call([
			{
				method: "evaluate",
				args: [`(${pageWaitShown})(${JSON.stringify(taggedSelector(tag))}, ${REVEAL_MS})`],
			},
		])) === true;
	for (const [index, opener] of item.reveal.entries()) {
		const next = item.reveal[index + 1]?.tag ?? item.tag;
		const selector = taggedSelector(opener.tag);
		await call([{ method: "hover", args: [selector] }]);
		if (await shows(next)) continue;
		await call([{ method: "focus", args: [selector] }]);
		if (await shows(next)) continue;
		if (opener.click) {
			await call([{ method: "click", args: [selector] }]);
			if (await shows(next)) continue;
		}
		throw new ToolError(
			`tab.act(${JSON.stringify(intent)}) picked ${item.role} ${JSON.stringify(item.label)} in menu ${item.path.join(MENU_SEPARATOR)}, but hovering ${JSON.stringify(opener.label)} did not show it; open the menu yourself and act on it.`,
		);
	}
}

/** What `tab.act` does with the element it picks. */
export interface TabActOptions {
	/** Fill the element with this text instead of clicking it. */
	fill?: string;
	/** Choose this `<select>` option instead of clicking. */
	select?: string;
	/** Confidence to act at; default `ACT_THRESHOLD`. */
	threshold?: number;
	/** Pick without acting, and never refuse. */
	dryRun?: boolean;
}

/** Budget-sharing runner for the tab calls one helper makes. */
function tabCaller(
	session: ToolSession,
	name: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	onNotice?: (text: string) => void,
) {
	const deadline = Date.now() + timeoutMs;
	return async (callChain: TabCallStep[], settle?: boolean): Promise<unknown> => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new ToolError(`Tab helper timed out after ${timeoutMs}ms`);
		const run = await runInTab(name, { callChain, timeoutMs: remaining, signal, session, settle, onNotice });
		return run.returnValue;
	};
}

/**
 * A screenshot of the tab's viewport, and each candidate's snapshot box as fractions of it (`[box=…]` is in
 * viewport CSS pixels).
 */
async function tabScreen(
	session: ToolSession,
	call: (callChain: TabCallStep[]) => Promise<unknown>,
	viewport: { width: number; height: number },
): Promise<PickScreen | undefined> {
	const shot = await call([{ method: "screenshot", args: [{ silent: true }] }]);
	if (typeof shot !== "string") return undefined;
	const loaded = await loadImageInput({ path: shot, cwd: session.cwd, autoResize: false });
	if (!loaded) return undefined;
	return {
		image: { type: "image", data: loaded.data, mimeType: loaded.mimeType },
		rectOf: async ({ ref, box }) => {
			if (!box) return undefined;
			const live = await call([
				{ method: "ref", args: [ref] },
				{ method: "boundingBox", args: [] },
			]);
			if (!live || typeof live !== "object" || !("x" in live && "y" in live && "width" in live && "height" in live))
				return undefined;
			const { x, y, width, height } = live;
			if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number")
				return undefined;
			// A screenshot from a different layout cannot corroborate the snapshot's reference.
			if (
				Math.abs(x - box.x) > 1 ||
				Math.abs(y - box.y) > 1 ||
				Math.abs(width - box.width) > 1 ||
				Math.abs(height - box.height) > 1
			)
				return undefined;
			return {
				left: x / viewport.width,
				top: y / viewport.height,
				right: (x + width) / viewport.width,
				bottom: (y + height) / viewport.height,
			};
		},
	};
}

/**
 * Pick the element of tab `name` that carries out `intent`, and click, fill or select it.
 * @throws {ToolError} when the tab gives no snapshot, or as {@link pickTarget} refuses.
 */
export async function actInTab(
	session: ToolSession,
	name: string,
	intent: string,
	options: TabActOptions,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<ActDecision> {
	const call = tabCaller(session, name, timeoutMs, signal);
	const snapshot = await call([{ method: "ariaSnapshot", args: [{ boxes: true }] }]);
	if (typeof snapshot !== "string") throw new ToolError("tab.act() needs a text ARIA snapshot of the tab");
	const page = await call([
		{
			method: "evaluate",
			args: ["({ url: location.href, title: document.title, width: innerWidth, height: innerHeight })"],
		},
	]);
	if (
		!page ||
		typeof page !== "object" ||
		!("url" in page && "title" in page && "width" in page && "height" in page)
	) {
		throw new ToolError("tab.act() could not read the tab's URL and viewport");
	}
	const hidden = readHiddenMenuItems(
		await call([
			{
				method: "evaluate",
				args: [`(${pageMenuScan})(null, ${HIDDEN_MENU_ITEMS}, ${JSON.stringify(MENU_TAG_ATTRIBUTE)})`],
			},
		]),
	);
	const { url, title, width, height } = page;
	const screen =
		typeof width === "number" && width > 0 && typeof height === "number" && height > 0 && seesScreens(session)
			? () => tabScreen(session, call, { width, height })
			: undefined;
	const decision = await pickTarget(
		session,
		{
			intent,
			page: { url: String(url), title: String(title) },
			candidates: [...snapshotCandidates(snapshot), ...hidden.map(hiddenMenuCandidate)],
			handle: "tab",
			verb: "click",
			...(options.threshold === undefined ? {} : { threshold: options.threshold }),
			...(options.dryRun ? { dryRun: true } : {}),
			...(screen ? { screen } : {}),
		},
		signal,
	);
	if (options.dryRun) return decision;
	const menuItem = hidden.find(item => item.tag === decision.ref);
	if (menuItem) {
		await revealMenuItem(call, menuItem, intent);
		const selector = taggedSelector(menuItem.tag);
		if (options.fill !== undefined) {
			await call([{ method: "fill", args: [selector, options.fill] }]);
			return { ...decision, acted: "fill" };
		}
		if (options.select !== undefined) {
			await call([{ method: "select", args: [selector, options.select] }]);
			return { ...decision, acted: "select" };
		}
		await call([{ method: "click", args: [selector] }]);
		return { ...decision, acted: "click" };
	}
	const handle: TabCallStep = { method: "ref", args: [decision.ref] };
	if (options.fill !== undefined) {
		await call([handle, { method: "fill", args: [options.fill] }]);
		return { ...decision, acted: "fill" };
	}
	if (options.select !== undefined) {
		await call([handle, { method: "select", args: [options.select] }]);
		return { ...decision, acted: "select" };
	}
	await call([handle, { method: "click", args: [] }]);
	return { ...decision, acted: "click" };
}

/**
 * Judge whether tab `name` satisfies `condition`, from its URL, title and a viewport screenshot. `onNotice` hears what
 * the tab raised meanwhile, such as a dialog the step before opened.
 * @throws {ToolError} when the screenshot cannot be taken or loaded.
 */
export async function expectInTab(
	session: ToolSession,
	name: string,
	condition: string,
	options: { threshold?: number },
	timeoutMs: number,
	signal?: AbortSignal,
	onNotice?: (text: string) => void,
): Promise<ExpectVerdict> {
	const call = tabCaller(session, name, timeoutMs, signal, onNotice);
	// The title first: it waits for a navigation the step asked for, which `url()` does not.
	const readPage = async (settle?: boolean) => ({
		title: String(await call([{ method: "title", args: [] }], settle)),
		url: String(await call([{ method: "url", args: [] }])),
	});
	const shoot = () => call([{ method: "screenshot", args: [{ silent: true }] }]);
	let page = await readPage(true);
	let shot = await shoot();
	const after = await readPage();
	// A page that changed meanwhile may be the one in the screenshot.
	if (after.url !== page.url || after.title !== page.title) {
		page = after;
		shot = await shoot();
	}
	if (typeof shot !== "string") throw new ToolError("tab.expect() could not take a screenshot of the tab");
	const loaded = await loadImageInput({ path: shot, cwd: session.cwd, autoResize: false });
	if (!loaded) throw new ToolError(`tab.expect() could not load its screenshot ${shot}`);
	return await judgeCondition(
		session,
		{
			condition,
			page,
			image: { type: "image", data: loaded.data, mimeType: loaded.mimeType },
			...(options.threshold === undefined ? {} : { threshold: options.threshold }),
		},
		signal,
	);
}
