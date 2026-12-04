/** Skill invocations (`card` `omp.skill`): a callout box or an inline chip in the user bubble, the skill prompt when expanded. */
import type { UiNode } from "@oh-my-pi/pi-tui";
import { type Block, defineRolePainter, type PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { insetCopyRow, stack } from "@oh-my-pi/pi-tui/term/painters/layout";
import { visibleWidth, wrap } from "@oh-my-pi/pi-tui/text/width";
import type { RichTextTermChip } from "../../../atoms";
import { fillRow, termOf } from "./fill";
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
	const omit = { skip: 0, omit: true };
	const blank = { rows: [""], copyRows: [omit] };
	const content: Block[] = [blank, { rows: wrap(header, inner) }];
	if (term.leading && term.draft)
		content.push(blank, bubbleMarkdown(theme, term.draft, inner, { chips: term.chips, hyperlinks: cx.hyperlinks }));
	if (term.expanded && term.prompt) {
		const prompt = bubbleMarkdown(theme, term.prompt, inner, { chips: term.promptChips, hyperlinks: cx.hyperlinks });
		content.push(blank, { rows: [theme.fg("muted", "prompt")] }, blank, prompt);
	}
	content.push(blank);
	const rail = theme.bg(BG, theme.fg("customMessageLabel", theme.symbols.symbol("skill.rail")));
	const body = stack(content, 0);
	const callout = {
		rows: body.rows.map(row => rail + fillRow(theme, BG, row === "" ? "" : ` ${row}`, boxWidth)),
		copyRows: body.rows.map((_, i) => insetCopyRow(body.copyRows?.[i], visibleWidth(rail) + 1)),
	};
	if (term.leading) return callout;
	const frame = bubbleMarkdown(theme, term.draft ?? "", width, {
		chips: term.chips,
		padding: 1,
		hyperlinks: cx.hyperlinks,
	});
	const bubble: Block = {
		rows: frame.rows.map(row => fillRow(theme, BG, row, width)),
		copyRows: frame.rows.map((_, i) => (i === 0 || i === frame.rows.length - 1 ? omit : frame.copyRows?.[i])),
	};
	return term.expanded ? stack([bubble, callout], 0) : bubble;
}

defineRolePainter("card", "omp.skill", paintSkill);
