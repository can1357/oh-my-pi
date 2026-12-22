import { createRoot, isUiNode, type JSXNode, jsx, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { defineRolePainter, type PaintEnvironment, paintNode } from "@oh-my-pi/pi-tui/term/paint";
import { paintToolLook } from "../../../src/ui/styles/tools/block";
import "../../../src/ui/styles/tools";
import type { ToolView, ToolViewState } from "../../../src/ui/tools/contract";
import { ToolBlock, type ToolCall } from "../../../src/ui/transcript/tool-block";

const LOOK_ONLY_ROLE = "omp.test.tool-look";
defineRolePainter("tool", LOOK_ONLY_ROLE, paintToolLook);

/** The visible rows of a real transcript block, without ANSI styling or right padding. */
export function plainToolRows(call: ToolCall, env: PaintEnvironment, width = 100): string[] {
	return createRoot(dispose => {
		try {
			const node = ToolBlock({ call });
			if (!isUiNode(node)) throw new Error("Expected a transcript tool node");
			return paintNode(env, node, width).rows.map(row => Bun.stripANSI(row).trimEnd());
		} finally {
			dispose();
		}
	});
}

/** Body nodes of a view, built under a root the caller disposes. */
export function bodyNodes(body: JSXNode | undefined): readonly UiNode[] {
	return body === undefined ? [] : resolveChildren(body)();
}

/** The `tool` node the transcript's tool block builds for a view. */
export function toolNode(
	name: string,
	view: ToolView | undefined,
	body: readonly UiNode[],
	status: "pending" | "running" | "done" | "error",
	state: ToolViewState,
	inline?: boolean,
): UiNode {
	const head = view?.head;
	const collapsed = view?.open ? false : view?.folded ? true : !state.expanded;
	const node = jsx("tool", {
		name,
		role: LOOK_ONLY_ROLE,
		title: head?.title ?? view?.label ?? name,
		target: head?.target,
		targetKind: head?.targetKind,
		lang: head?.lang,
		command: head?.command,
		href: head?.href,
		meta: head?.meta,
		badges: head?.badges,
		note: head?.note,
		exit: head?.exit,
		status,
		age: status === "running" ? state.elapsedMs : undefined,
		took: status === "done" || status === "error" ? state.elapsedMs : undefined,
		frame: (view?.inline ?? inline) ? "inline" : "card",
		collapsible: true,
		collapsed,
		preview: view?.preview,
		tone: view?.tone,
		term: view?.term,
		children: [...body],
	});
	if (!isUiNode(node)) throw new Error("screens: tool node expected");
	return node;
}
