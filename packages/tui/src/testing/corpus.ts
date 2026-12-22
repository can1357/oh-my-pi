/**
 * Test paint environment and native (TSP) tree inspection helpers.
 */
import type { UiNode } from "../node";
import { untrack } from "../reactive";
import { type PaintEnvironment, paintNode, type StaticEnvironment, staticEnvironment } from "../term/paint";
import { loadThemeSync } from "../theme/loader";
import { setCurrentTheme } from "../theme/runtime";
import "../term/painters";

/** Fixed test clock (ms since epoch) for deterministic spinner/elapsed rendering. */
export const CORPUS_NOW = 1_700_000_000_000;

/**
 * A deterministic paint environment with a built-in theme (`dark`/`light`)
 * and pinned clock. Also publishes the theme as `currentTheme`.
 */
export function corpusEnvironment(themeName: string): StaticEnvironment {
	const theme = loadThemeSync(themeName);
	setCurrentTheme(theme);
	return staticEnvironment(theme, { now: CORPUS_NOW });
}

function clean(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(clean);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const v = (value as Record<string, unknown>)[key];
			if (v === undefined || typeof v === "function") continue;
			out[key] = clean(v);
		}
		return out;
	}
	return value;
}

/**
 * The native (TSP) tree a node describes to: `{ k, key?, p?, c? }` with props
 * sorted and undefined/function values dropped, without terminal-only props;
 * `canvas` becomes a `rows` node painted at `cols`.
 */
export function describeTree(node: UiNode, env: PaintEnvironment, cols = 80): unknown {
	return untrack(() => {
		if (node.kind === "canvas") {
			return { k: "rows", p: { cols, lines: [...paintNode(env, node, cols).rows] } };
		}
		const out: Record<string, unknown> = { k: node.kind };
		const key = node.key();
		if (key !== undefined) out.key = key;
		const { term: _term, prepared: _prepared, ...wire } = node.props() as Record<string, unknown>;
		const props = clean(wire) as Record<string, unknown>;
		if (Object.keys(props).length > 0) out.p = props;
		const reveal = node.reveal();
		if (reveal !== undefined) out.reveal = clean(reveal);
		const scroll = node.scroll();
		if (scroll !== undefined) out.scroll = clean(scroll);
		const children = node.children();
		if (children.length > 0) out.c = children.map(child => describeTree(child, env, cols));
		return out;
	});
}

/** A readable first difference between two JSON values, or null when equal. */
export function firstDiff(expected: unknown, actual: unknown, at = "$"): string | null {
	if (Object.is(expected, actual)) return null;
	if (typeof expected !== typeof actual || expected === null || actual === null || typeof expected !== "object") {
		return `${at}: expected ${JSON.stringify(expected)?.slice(0, 300)} got ${JSON.stringify(actual)?.slice(0, 300)}`;
	}
	if (Array.isArray(expected) !== Array.isArray(actual)) return `${at}: array vs object`;
	const keys = new Set([...Object.keys(expected as object), ...Object.keys(actual as object)]);
	for (const key of keys) {
		const diff = firstDiff(
			(expected as Record<string, unknown>)[key],
			(actual as Record<string, unknown>)[key],
			`${at}.${key}`,
		);
		if (diff) return diff;
	}
	return null;
}
