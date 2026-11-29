/**
 * Computer use's act helpers: `win.act(intent)` and `win.expect(condition)`, over a window's AX tree.
 *
 * The judge picks the element (`../act/decide`); this module reads the window's `ax()` text, names its controls
 * (the roles the native layer marks interactable, and anything listing `actions=`), and acts on the pick through its
 * ref: an AX press, or `type`/`setValue` into it.
 */
import type { ToolSession } from "../index";
import { loadImageInput } from "../../utils/image-loading";
import { type ActCandidate, type ActNode, actCandidates, type ActRoles, nestIndentedLines } from "../act/candidates";
import { type ActDecision, type ExpectVerdict, judgeCondition, pickTarget } from "../act/decide";
import { ToolError } from "../tool-errors";
import type { ComputerCallStep } from "./call";

/** Roles the native AX layer treats as interactable on every platform, plus the ones whose own action is a press. */
const AX_CONTROL_ROLES: Readonly<Record<string, true>> = {
	button: true,
	checkbox: true,
	radio: true,
	textfield: true,
	textarea: true,
	link: true,
	menuitem: true,
	menubaritem: true,
	menubutton: true,
	popupbutton: true,
	tab: true,
	slider: true,
	combobox: true,
	listitem: true,
	outlineitem: true,
	cell: true,
	disclosuretriangle: true,
};

/** Rows of lists, tables and outlines: a control here, but around a button its button is the one to press. */
const AX_WRAPPER_ROLES: Readonly<Record<string, true>> = { cell: true, listitem: true, outlineitem: true };

const WINDOW_ROLES: ActRoles = {
	control: node =>
		AX_CONTROL_ROLES[node.role] === true || node.attributes.some(attribute => attribute.startsWith("actions=")),
	wrapper: node => AX_WRAPPER_ROLES[node.role] === true,
};

/** A quoted AX string at the start of `rest` (`"…"` with `\"` and `\\` escapes) and what follows it. */
function readQuoted(rest: string): [string, string] | undefined {
	if (!rest.startsWith('"')) return undefined;
	let text = "";
	for (let at = 1; at < rest.length; at++) {
		const char = rest[at]!;
		if (char === "\\" && at + 1 < rest.length) {
			text += rest[++at];
		} else if (char === '"') {
			// A long string goes on past the quote: `…`, then on macOS `(+N chars; (await computer.ref("eN")).value())`.
			const after = rest
				.slice(at + 1)
				.replace(/^…(?: \(\+[\d,]+ chars; \(await computer\.ref\("e\d+"\)\)\.\w+\(\)\))?/, "");
			return [text, after];
		} else {
			text += char;
		}
	}
	return undefined;
}

/** One `ax()` line: `- role "label" [ref=eN] app=App: "value" (disabled) (focused) actions=open,showMenu`. */
function parseAxLine(line: string): ActNode | undefined {
	const body = line.trimStart().replace(/^-[ \t]*/, "");
	const role = /^[a-z][\w-]*/i.exec(body)?.[0];
	if (!role) return undefined;
	let rest = body.slice(role.length);
	let name = "";
	if (rest.startsWith(' "')) {
		const quoted = readQuoted(rest.slice(1));
		if (!quoted) return undefined;
		[name, rest] = quoted;
	}
	const reference = /^ \[ref=(e\d+)\]/.exec(rest);
	if (!reference) return undefined;
	rest = rest.slice(reference[0].length);
	const attributes: string[] = [];
	const app = /^ app=(.*?)(?=: "| \(| actions=|$)/.exec(rest);
	if (app) {
		attributes.push(`app=${app[1]}`);
		rest = rest.slice(app[0].length);
	}
	let text = "";
	if (rest.startsWith(": ")) {
		const quoted = readQuoted(rest.slice(2));
		if (quoted) [text, rest] = quoted;
	}
	for (let state = /^ \((\w+)\)/.exec(rest); state; state = /^ \((\w+)\)/.exec(rest)) {
		attributes.push(state[1]!);
		rest = rest.slice(state[0].length);
	}
	const actions = /^ actions=(\S+)/.exec(rest);
	if (actions) attributes.push(`actions=${actions[1]}`);
	return { role: role.toLowerCase(), name, ref: reference[1]!, attributes, text, children: [] };
}

/** Every actionable element of a window's `ax()` text tree, in tree order. */
export function axCandidates(tree: string): ActCandidate[] {
	return actCandidates(nestIndentedLines(tree, parseAxLine), WINDOW_ROLES);
}

/** Runs one direct computer call (a window or element handle hop at most) and returns its value. */
export type ComputerCaller = (chain: ComputerCallStep[]) => Promise<unknown>;

/** What `win.act` does with the element it picks. */
export interface WindowActOptions {
	/** Type this text into the element instead of pressing it. */
	type?: string;
	/** Set the element's value (a field, slider, date) instead of pressing it. */
	setValue?: string;
	/** Confidence to act at; default `ACT_THRESHOLD`. */
	threshold?: number;
	/** Pick without acting, and never refuse. */
	dryRun?: boolean;
}

/** `{app, title}` of window `id`, what the judge reads as the screen. */
async function windowPage(call: ComputerCaller, id: string | number): Promise<Record<string, string>> {
	const snapshot = await call([{ method: "window", args: [id] }]);
	const app = snapshot && typeof snapshot === "object" && "app" in snapshot ? String(snapshot.app ?? "") : "";
	const title = snapshot && typeof snapshot === "object" && "title" in snapshot ? String(snapshot.title ?? "") : "";
	return { app, title };
}

/**
 * Pick the element of window `id` that carries out `intent`, and press it, type into it or set its value.
 * @throws {ToolError} when the window gives no AX tree, or as {@link pickTarget} refuses.
 */
export async function actInWindow(
	session: ToolSession,
	call: ComputerCaller,
	id: string | number,
	intent: string,
	options: WindowActOptions,
	signal?: AbortSignal,
): Promise<ActDecision> {
	for (let attempt = 0; ; attempt++) {
		const tree = await call([
			{ method: "window", args: [id] },
			{ method: "ax", args: [] },
		]);
		if (typeof tree !== "string") throw new ToolError("win.act() needs the window's AX tree");
		const decision = await pickTarget(
			session,
			{
				intent,
				page: await windowPage(call, id),
				candidates: axCandidates(tree),
				handle: "win",
				verb: "press",
				...(options.threshold === undefined ? {} : { threshold: options.threshold }),
				...(options.dryRun ? { dryRun: true } : {}),
			},
			signal,
		);
		if (options.dryRun) return decision;
		const element: ComputerCallStep = { method: "ref", args: [decision.ref] };
		try {
			if (options.type !== undefined) {
				await call([element, { method: "type", args: [options.type] }]);
				return { ...decision, acted: "type" };
			}
			if (options.setValue !== undefined) {
				await call([element, { method: "setValue", args: [options.setValue] }]);
				return { ...decision, acted: "setValue" };
			}
			await call([element, { method: "press", args: [] }]);
			return { ...decision, acted: "press" };
		} catch (error) {
			// An app that rebuilds its tree between the read and the press (a settings pane still loading) leaves the
			// pick's ref stale. `StaleRef` sends nothing, so one fresh read and pick is safe; anything else may have landed.
			if (attempt > 0 || !(error instanceof ToolError) || !error.message.startsWith("StaleRef:")) throw error;
		}
	}
}

/**
 * Judge whether window `id` satisfies `condition`, from its app, title and a screenshot.
 * @throws {ToolError} when the screenshot cannot be taken or loaded.
 */
export async function expectInWindow(
	session: ToolSession,
	call: ComputerCaller,
	id: string | number,
	condition: string,
	options: { threshold?: number },
	signal?: AbortSignal,
): Promise<ExpectVerdict> {
	const shot = await call([
		{ method: "window", args: [id] },
		{ method: "screenshot", args: [{ silent: true }] },
	]);
	const path = shot && typeof shot === "object" && "path" in shot ? shot.path : undefined;
	if (typeof path !== "string") throw new ToolError("win.expect() could not take a screenshot of the window");
	const loaded = await loadImageInput({ path, cwd: session.cwd, autoResize: false });
	if (!loaded) throw new ToolError(`win.expect() could not load its screenshot ${path}`);
	return await judgeCondition(
		session,
		{
			condition,
			page: await windowPage(call, id),
			image: { type: "image", data: loaded.data, mimeType: loaded.mimeType },
			...(options.threshold === undefined ? {} : { threshold: options.threshold }),
		},
		signal,
	);
}
