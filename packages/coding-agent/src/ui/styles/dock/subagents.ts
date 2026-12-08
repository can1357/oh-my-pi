/**
 * Terminal look of the subagents HUD (`col` `omp.hud.subagents`): a blank
 * row; inset `Subagents` (bold accent) ` · 2 running` (dim) with the
 * hub key dim at the right edge; then the agents as a dim tree, one cell
 * further in: `⟳ Id: description` in accent (the `⟳` muted while the agent
 * only waits on its own agents or jobs; the id bold, a dim `⟦type⟧`
 * badge, a model badge ahead of the id), or the id and a muted assignment
 * preview; a preview row under it (`└ grep: pattern`, the tool muted while
 * live, dim with its ✔/✘ once done, `· 6.2s` in warning past five seconds);
 * then the dim expander. Every row is cut to the width. Clicks on an agent's
 * rows send `subagents.focus=<id>`, on the expander `subagents.toggle`.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, EMPTY_BLOCK, type Hit, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { terminalPaddingX } from "../terminal-padding";
import { FEED_MODEL_BADGE_WIDTH, previewLine } from "../../../utils/render-utils";
import { keyLabel } from "../../keys/hints";
import { type SubagentCall, type SubagentEntry, type SubagentHudModel, subagentLayout } from "../../dock/subagents";
import { hoverHighlight } from "../hover";
import { termOf } from "../messages/fill";
import { styledModelBadge } from "../tools/agent-common";

/** A running call earns an elapsed marker past this, ms. */
const ELAPSED_MIN_MS = 5000;
/** Narrowest detail worth showing after a tool name. */
const MIN_DETAIL = 8;
/** Widest detail. */
const MAX_DETAIL = 40;

/** `label` is the entry's own id segment; nesting is drawn by the tree. */
function headLine(theme: Theme, entry: SubagentEntry, width: number, label: string): string {
	const accent = (text: string): string => theme.fg("accent", text);
	const dot = theme.fg(entry.waiting ? "muted" : "accent", theme.symbols.symbol("status.running"));
	const id = truncate(label, Math.max(0, width - 2));
	const type = entry.agent?.trim();
	const badge =
		type && type !== "task"
			? truncate(
					` ${theme.fg("dim", `${theme.symbols.symbol("format.bracketLeft")}${type}${theme.symbols.symbol("format.bracketRight")}`)}`,
					Math.max(0, width - 2 - visibleWidth(id)),
				)
			: "";
	const titleRoom = Math.max(0, width - 2 - visibleWidth(id) - visibleWidth(badge));
	const model = entry.model
		? styledModelBadge(theme, entry.model, Math.min(FEED_MODEL_BADGE_WIDTH, titleRoom - 1))
		: "";
	let line = `${dot} ${model ? `${model} ` : ""}${theme.style("strong", accent(id))}${badge}`;
	if (entry.description) {
		const room = width - visibleWidth(line) - 2;
		if (room > 0) line += `${accent(":")} ${accent(truncate(entry.description, room))}`;
	} else if (entry.preview) {
		const room = width - visibleWidth(line) - 1;
		if (room > 0) line += ` ${theme.fg("muted", truncate(entry.preview, room))}`;
	}
	return truncate(line, width, "");
}

interface SubagentTreeNode {
	readonly label: string;
	entry?: SubagentEntry;
	children: SubagentTreeNode[];
}

/** Builds a first-seen ordered forest from raw ids; missing parents remain inert placeholders. */
function buildSubagentForest(entries: readonly SubagentEntry[]): SubagentTreeNode[] {
	const roots: SubagentTreeNode[] = [];
	const byId = new Map<string, SubagentTreeNode>();
	for (const entry of entries) {
		let parent: SubagentTreeNode | undefined;
		let segmentStart = 0;
		for (;;) {
			const separator = entry.id.indexOf(".", segmentStart);
			const segmentEnd = separator === -1 ? entry.id.length : separator;
			const id = entry.id.slice(0, segmentEnd);
			let branch = byId.get(id);
			if (!branch) {
				branch = { label: sanitizeText(entry.id.slice(segmentStart, segmentEnd)), children: [] };
				byId.set(id, branch);
				(parent ? parent.children : roots).push(branch);
			}
			parent = branch;
			if (separator === -1) break;
			segmentStart = separator + 1;
		}
		if (parent) parent.entry = entry;
	}
	return roots;
}

/** Keeps a preorder prefix while counting only active entries, not their missing ancestors. */
function limitSubagentForest(
	nodes: SubagentTreeNode[],
	limit: number,
	state: { items: number; live: boolean },
	preview: boolean,
): void {
	let visible = 0;
	for (const branch of nodes) {
		if (state.items >= limit) break;
		if (branch.entry) {
			state.items++;
			if (preview && branch.entry.call?.live && branch.entry.call.startedAt !== undefined) state.live = true;
		}
		limitSubagentForest(branch.children, limit, state, preview);
		if (branch.entry || branch.children.length > 0) nodes[visible++] = branch;
	}
	nodes.length = visible;
}

function callLine(theme: Theme, call: SubagentCall, width: number, now: number): string {
	const elapsed = call.live && call.startedAt ? now - call.startedAt : 0;
	const marker =
		elapsed > ELAPSED_MIN_MS
			? `${theme.symbols.symbol("sep.dot")}${theme.fg("warning", formatDuration(elapsed))}`
			: "";
	const hook = `${theme.fg("dim", theme.symbols.symbol("tree.hook"))} `;
	const status = call.live
		? ""
		: `${call.error ? theme.fg("error", theme.symbols.symbol("status.error")) : theme.fg("success", theme.symbols.symbol("status.success"))} `;
	const lead = visibleWidth(hook) + visibleWidth(status);
	const tool = truncate(call.tool, Math.max(0, width - lead - visibleWidth(marker)), "");
	let line = `${hook}${status}${theme.fg(call.live ? "muted" : "dim", tool)}`;
	const room = width - lead - visibleWidth(tool) - visibleWidth(marker) - 2;
	if (call.detail && room >= MIN_DETAIL)
		line += `: ${theme.fg("dim", previewLine(call.detail, Math.min(MAX_DETAIL, room)))}`;
	return truncate(`${line}${marker}`, width, "");
}

function paintSubagents(node: UiNode, cx: PaintContext): Block {
	const model = termOf<{ subagents: SubagentHudModel }>(node).subagents;
	const entries = model?.entries() ?? [];
	if (!model || entries.length === 0) return EMPTY_BLOCK;
	const theme = cx.theme;
	const dim = (text: string): string => theme.fg("dim", text);
	const symbols = theme.symbols;
	const paddingX = terminalPaddingX();
	const pad = " ".repeat(paddingX);
	const content = Math.max(0, cx.width - 2 * paddingX);
	const layout = subagentLayout(entries.length, model.expanded());
	const preview = model.livePreview();
	const title = truncate(
		`${theme.style("strong", theme.fg("accent", "Subagents"))}${dim(`${symbols.symbol("sep.dot")}${entries.length} running`)}`,
		content,
	);
	const hubKey = model.hubKey();
	const hint = hubKey ? dim(keyLabel(theme, hubKey)) : "";
	const gap = content - visibleWidth(title) - visibleWidth(hint);
	const rows = ["", `${pad}${hint && gap >= 2 ? `${title}${" ".repeat(gap)}${hint}` : title}`];
	const hits: Hit[] = [];
	const hoveredAct = cx.hovered(node)?.act;
	const forest = buildSubagentForest(entries);
	const treeState = { items: 0, live: false };
	limitSubagentForest(forest, layout.items, treeState, preview);
	const now = treeState.live ? cx.now() : 0;
	const vertical = dim(symbols.symbol("tree.vertical"));
	const guideWidth = visibleWidth(vertical) + 2;
	const blankGuide = " ".repeat(guideWidth);
	const verticalGuide = `${vertical}  `;
	const walk = (siblings: readonly SubagentTreeNode[], guides: string): void => {
		siblings.forEach((branch, index) => {
			const last = index === siblings.length - 1;
			const lead = ` ${guides}${dim(symbols.symbol(last ? "tree.last" : "tree.branch"))} `;
			const top = rows.length;
			const nextGuides = `${guides}${last ? blankGuide : verticalGuide}`;
			if (branch.entry) {
				const act = `subagents.focus=${branch.entry.id}`;
				const hovered = hoveredAct === act;
				const line = headLine(theme, branch.entry, Math.max(0, content - visibleWidth(lead)), branch.label);
				const head = truncate(`${lead}${line}`, content, "");
				rows.push(`${pad}${hovered ? hoverHighlight(theme, head) : head}`);
				if (preview && branch.entry.call) {
					const callLead = ` ${nextGuides}${branch.children.length > 0 ? `${vertical} ` : ""}`;
					const callWidth = Math.max(0, content - visibleWidth(callLead));
					const detail = truncate(`${callLead}${callLine(theme, branch.entry.call, callWidth, now)}`, content, "");
					rows.push(`${pad}${hovered ? hoverHighlight(theme, detail) : detail}`);
				}
				hits.push({
					row: top,
					col: 0,
					width: cx.width,
					height: rows.length - top,
					node,
					act,
				});
			} else {
				const mark = `${dim(symbols.symbol("status.pending"))} `;
				const label = truncate(branch.label, Math.max(0, content - visibleWidth(lead) - visibleWidth(mark)), "");
				rows.push(`${pad}${truncate(`${lead}${mark}${dim(label)}`, content, "")}`);
			}
			if (branch.children.length > 0) {
				walk(branch.children, nextGuides);
			}
		});
	};
	walk(forest, "");
	if (layout.toggle) {
		const label = layout.toggle === "expand" ? `… ${entries.length - layout.items} more — expand` : "… show less";
		const hovered = hoveredAct === "subagents.toggle";
		const line = truncate(` ${dim(label)}`, content, "");
		hits.push({
			row: rows.length,
			col: 0,
			width: cx.width,
			height: 1,
			node,
			act: "subagents.toggle",
		});
		rows.push(`${pad}${hovered ? hoverHighlight(theme, line) : line}`);
	}
	return {
		rows,
		hits: cx.pointer
			? [{ row: 1, col: 0, width: cx.width, height: rows.length - 1, node, item: "panel" }, ...hits]
			: hits,
	};
}

defineRolePainter("col", "omp.hud.subagents", paintSubagents);
