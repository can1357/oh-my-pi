/** `omp.overlay.console`: the interactive console, a box with the status head, the PTY screen and the Force kill key or question. */
import { type Block, defineRolePainter } from "@oh-my-pi/pi-tui/term/paint";
import { padTo, replaceTabs, truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import { canonicalKeyId } from "../../../config/keybindings/key-id";
import { appConsoleKillKeys } from "../../../config/keybindings/matchers";
import { keyLabel } from "../../keys/hints";
import type { KillAnswer, PtyConsoleState } from "../../overlays/panels/pty-console";
import { styleReplayedRow } from "../../transcript/pty-replay";
import { bindingGlyph, termOf } from "./common";

/** What the console's box draws. */
export type PtyConsoleTerm = {
	readonly command: string;
	readonly state: PtyConsoleState;
	readonly exitCode: number | undefined;
	/** The visible PTY rows (SGR kept). */
	readonly screen: readonly string[];
	/** The force-kill question's highlighted answer while it is asked. */
	readonly killQuestion: KillAnswer | undefined;
};

/** How a run's state reads, and the color it reads in. */
export function consoleStateLabel(
	state: PtyConsoleState,
	exitCode: number | undefined,
): { readonly tone: string; readonly text: string } {
	if (state === "running") return { tone: "warning", text: "running" };
	if (state === "timed_out") return { tone: "warning", text: "timed out" };
	if (state === "killed") return { tone: "warning", text: "killed" };
	if (exitCode === 0) return { tone: "success", text: "exit 0" };
	if (exitCode === undefined) return { tone: "warning", text: "exited" };
	return { tone: "error", text: `exit ${exitCode}` };
}

/** The first of `lines` that fits `width`, else the last. */
function firstFitting(lines: readonly string[], width: number): string {
	return lines.find(line => visibleWidth(line) <= width) ?? lines.at(-1)!;
}

/** Says that Escape is the program's; undefined where the user made it a Force kill key. */
export function escapeHint(): string | undefined {
	return appConsoleKillKeys().some(key => canonicalKeyId(key) === "escape") ? undefined : "Esc goes to the program";
}

/** The running console's foot: the key that asks to force-kill, and where Escape goes. */
function killHint(theme: Theme, width: number): string {
	const key = `${theme.fg("warning", keyLabel(theme, appConsoleKillKeys()[0]!))} Force kill`;
	const escape = escapeHint();
	return escape === undefined ? key : firstFitting([`${key}${theme.fg("dim", ` · ${escape}`)}`, key], width);
}

/** The force-kill question in the foot's place; Enter picks the bracketed answer (alone on a narrow row). */
function killQuestionLine(theme: Theme, answer: KillAnswer, width: number): string {
	const enter = bindingGlyph("tui.select.confirm", "enter", theme);
	const question = theme.fg("warning", "Force kill?");
	const answers = (keep: string): string =>
		theme.fg(
			"dim",
			answer === "keep"
				? `  [${enter} ${keep}]  ${bindingGlyph("tui.select.down", "down", theme)} force kill`
				: `  ${bindingGlyph("tui.select.up", "up", theme)} ${keep}  [${enter} force kill]`,
		);
	const picked = `[${enter} ${answer === "keep" ? "keep running" : "force kill"}]`;
	return firstFitting([`${question}${answers("keep running")}`, `${question}${answers("keep")}`, picked], width);
}

defineRolePainter("col", "omp.overlay.console", (node, cx): Block => {
	const theme = cx.theme;
	const term = termOf<PtyConsoleTerm>(node);
	const state = term.state ?? "running";
	const inner = Math.max(1, Math.max(20, cx.width) - 2);
	const symbol = (key: string, color: string): string => theme.fg(color, theme.symbols.symbol(key));
	const icon =
		state === "running"
			? symbol("status.running", "accent")
			: state === "complete" && term.exitCode === 0
				? symbol("tool.bash", "accent")
				: symbol("status.warning", "warning");
	const label = consoleStateLabel(state, term.exitCode);
	const prefix = `${icon} ${theme.fg("accent", "Console")} `;
	const suffix = ` ${symbol("format.bracketLeft", "dim")}${theme.fg(label.tone, label.text)}${symbol("format.bracketRight", "dim")}`;
	const command = truncate(
		theme.fg("muted", replaceTabs(term.command ?? "")),
		Math.max(1, inner - visibleWidth(prefix) - visibleWidth(suffix)),
	);
	const footer =
		state === "running"
			? term.killQuestion === undefined
				? killHint(theme, inner)
				: killQuestionLine(theme, term.killQuestion, inner)
			: theme.fg("dim", "session finished");
	const output = theme.fg("toolOutput", "\u0000").split("\u0000")[0] ?? "";
	const screen = (term.screen ?? []).map(row => truncate(styleReplayedRow(row, output), inner));
	const box = theme.symbols.box;
	const edge = theme.fg("border", box.vertical);
	const rule = theme.fg("border", box.horizontal.repeat(inner));
	const line = (text: string): string => `${edge}${padTo(truncate(text, inner), inner)}${edge}`;
	return {
		rows: [
			`${theme.fg("border", box.topLeft)}${rule}${theme.fg("border", box.topRight)}`,
			line(`${prefix}${command}${suffix}`),
			...(screen.length > 0 ? screen : [""]).map(line),
			line(footer),
			`${theme.fg("border", box.bottomLeft)}${rule}${theme.fg("border", box.bottomRight)}`,
		],
	};
});
