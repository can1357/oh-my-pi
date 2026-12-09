/** Skill invocations (`card` `omp.skill`): a callout box or an inline chip in the user bubble, the skill prompt when expanded. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext, type ToggleTarget } from "@oh-my-pi/pi-tui/term/paint";
import { visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { RichTextTermChip } from "../../../atoms";
import { fillRow, propsOf, termOf } from "./fill";
import { fileLink } from "../tools/file-common";
import { bubbleMarkdown } from "./user";

interface SkillTerm {
	label: string;
	/** The skill's SKILL.md: the pill links to it. */
	path?: string;
	lines?: string;
	leading: boolean;
	draft: string;
	chips: readonly RichTextTermChip[];
	prompt: string;
	promptChips?: readonly RichTextTermChip[];
	expanded: boolean;
}

const BG = "userMessageBg";

function paintSkill(node: UiNode, cx: PaintContext): Block {
	const theme = cx.theme;
	const term = termOf<SkillTerm>(node);
	const width = cx.width;
	const boxWidth = Math.max(1, width - 1);
	const inner = Math.max(1, boxWidth - 2);
	const pill = fileLink(
		cx,
		theme.bg("customMessageBg", theme.fg("customMessageLabel", `\x1b[1m${term.label ?? ""}\x1b[22m`)),
		term.path,
		1,
	);
	const header = term.lines ? `${pill}  ${theme.fg("muted", term.lines)}` : pill;
	const headerRows = wrap(header, inner);
	const content: string[] = [...headerRows];
	if (term.leading && term.draft)
		content.push("", ...bubbleMarkdown(theme, term.draft, inner, { chips: term.chips, hyperlinks: cx.hyperlinks }));
	let promptLabelRow: number | undefined;
	if (term.expanded && term.prompt) {
		const rows = bubbleMarkdown(theme, term.prompt, inner, { chips: term.promptChips, hyperlinks: cx.hyperlinks });
		content.push("");
		promptLabelRow = content.length;
		content.push(theme.fg("muted", "prompt"), "", ...rows);
	}
	const rail = theme.bg(BG, theme.fg("customMessageLabel", theme.symbols.symbol("skill.rail")));
	const callout = ["", ...content, ""].map(row => rail + fillRow(theme, BG, row === "" ? "" : ` ${row}`, boxWidth));
	const promptNode = node
		.children()
		.find(child => child.kind === "section" && propsOf<{ role?: string }>(child).role === "omp.skill.prompt");
	const cardProps = propsOf<{ collapsible?: boolean; collapsed?: boolean }>(node);
	const toggleNode = promptNode ?? (cardProps.collapsible ? node : undefined);
	const collapsed = promptNode
		? propsOf<{ collapsed?: boolean }>(promptNode).collapsed === true
		: cardProps.collapsed !== undefined
			? cardProps.collapsed === true
			: !term.expanded;
	const toggles: ToggleTarget[] = [];
	const headWidth = Math.min(cx.width, visibleWidth(rail) + 1 + visibleWidth(pill));
	const pushCalloutToggles = (offset: number): void => {
		if (!toggleNode) return;
		if (headerRows.length > 0) {
			toggles.push({
				row: offset + 1,
				height: 1,
				col: 0,
				width: headWidth,
				node: toggleNode,
				collapsed: !collapsed,
			});
		}
		if (promptLabelRow !== undefined) {
			toggles.push({ row: offset + 1 + promptLabelRow, height: 1, node: toggleNode, collapsed: true });
		}
	};
	if (term.leading) {
		pushCalloutToggles(0);
		return { rows: callout, ...(toggleNode ? { toggles } : {}) };
	}
	const bubble = term.draft
		? bubbleMarkdown(theme, term.draft, width, {
				chips: term.chips,
				padding: 1,
				hyperlinks: cx.hyperlinks,
			}).map(row => fillRow(theme, BG, row, width))
		: [];
	if (term.expanded) pushCalloutToggles(bubble.length);
	return {
		rows: term.expanded ? [...bubble, ...callout] : bubble,
		...(toggleNode ? { toggles } : {}),
	};
}

defineRolePainter("card", "omp.skill", paintSkill);
