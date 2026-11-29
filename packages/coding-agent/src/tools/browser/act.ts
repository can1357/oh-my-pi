/**
 * Browser use's act helpers: `tab.act(intent)` and `tab.expect(condition)`, over the tab's ARIA snapshot.
 *
 * The judge picks the element (`../act/decide`); this module reads the tab, names its controls (interactive roles,
 * and pointer-cursor elements that hold none), and acts on the pick through `tab.ref()`.
 */
import type { ToolSession } from "../../sdk";
import { loadImageInput } from "../../utils/image-loading";
import { type ActCandidate, actCandidates, type ActRoles } from "../act/candidates";
import { type ActDecision, type ExpectVerdict, judgeCondition, pickTarget } from "../act/decide";
import { ToolError } from "../tool-errors";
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
function tabCaller(session: ToolSession, name: string, timeoutMs: number, signal: AbortSignal | undefined) {
	const deadline = Date.now() + timeoutMs;
	return async (callChain: TabCallStep[]): Promise<unknown> => {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new ToolError(`Tab helper timed out after ${timeoutMs}ms`);
		const { returnValue } = await runInTab(name, { callChain, timeoutMs: remaining, signal, session });
		return returnValue;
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
	const snapshot = await call([{ method: "ariaSnapshot", args: [] }]);
	if (typeof snapshot !== "string") throw new ToolError("tab.act() needs a text ARIA snapshot of the tab");
	const url = String(await call([{ method: "url", args: [] }]));
	const title = String(await call([{ method: "title", args: [] }]));
	const decision = await pickTarget(
		session,
		{
			intent,
			page: { url, title },
			candidates: snapshotCandidates(snapshot),
			handle: "tab",
			verb: "click",
			...(options.threshold === undefined ? {} : { threshold: options.threshold }),
			...(options.dryRun ? { dryRun: true } : {}),
		},
		signal,
	);
	if (options.dryRun) return decision;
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
 * Judge whether tab `name` satisfies `condition`, from its URL, title and a viewport screenshot.
 * @throws {ToolError} when the screenshot cannot be taken or loaded.
 */
export async function expectInTab(
	session: ToolSession,
	name: string,
	condition: string,
	options: { threshold?: number },
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<ExpectVerdict> {
	const call = tabCaller(session, name, timeoutMs, signal);
	const url = String(await call([{ method: "url", args: [] }]));
	const title = String(await call([{ method: "title", args: [] }]));
	const shot = await call([{ method: "screenshot", args: [{ silent: true }] }]);
	if (typeof shot !== "string") throw new ToolError("tab.expect() could not take a screenshot of the tab");
	const loaded = await loadImageInput({ path: shot, cwd: session.cwd, autoResize: false });
	if (!loaded) throw new ToolError(`tab.expect() could not load its screenshot ${shot}`);
	return await judgeCondition(
		session,
		{
			condition,
			page: { url, title },
			image: { type: "image", data: loaded.data, mimeType: loaded.mimeType },
			...(options.threshold === undefined ? {} : { threshold: options.threshold }),
		},
		signal,
	);
}
