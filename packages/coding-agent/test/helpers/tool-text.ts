/**
 * Plain text of a tool call's transcript card: one {@link ToolCall} driven to
 * a final (or partial) result and painted once through {@link ToolBlock}.
 */
import { RunTrace, Shell } from "@oh-my-pi/pi-natives";
import { createRoot, isUiNode, type UiNode } from "@oh-my-pi/pi-tui";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { isShellTrace } from "@oh-my-pi/pi-wire";
import "../../src/ui/styles/tools";
import "../../src/ui/tools";
import { printRows } from "../../src/ui/print-rows";
import type { BashOutputTerm } from "../../src/ui/tools/bash-output/output";
import { ToolBlock, ToolCall, type ToolCallResult } from "../../src/ui/transcript/tool-block";

export interface ToolTextInput {
	readonly name: string;
	readonly args: unknown;
	readonly result?: ToolCallResult;
	/** The result is still streaming. */
	readonly partial?: boolean;
	readonly expanded?: boolean;
	readonly width?: number;
	/** Host render context (badge settings, job state). */
	readonly renderContext?: Readonly<Record<string, unknown>>;
}

/** The rows an output node styles for the terminal, if any. */
export function termRows(node: UiNode | undefined): BashOutputTerm["rows"] | undefined {
	const props: unknown = node?.props();
	if (typeof props !== "object" || props === null || !("term" in props)) return undefined;
	// Only `BashRunOutput` sets `term` on an output node.
	const term = props.term as BashOutputTerm | undefined;
	return term?.rows;
}

/** The {@link ToolCall} for `input`, args complete and its result (if any) applied. */
export function toolCall(input: ToolTextInput): ToolCall {
	const call = new ToolCall({
		id: "call-1",
		name: input.name,
		args: input.args,
	});
	call.setArgsComplete();
	call.setExecutionStarted();
	if (input.result) call.updateResult(input.result, input.partial === true);
	if (input.expanded) call.setExpanded(true);
	if (input.renderContext) call.setRenderContext(input.renderContext);
	return call;
}

/** `check` on `call`'s transcript card, mounted for the duration of the check. */
export function withToolBlock<T>(call: ToolCall, check: (tree: UiNode) => T): T {
	return createRoot(dispose => {
		try {
			const tree = ToolBlock({ call });
			if (!isUiNode(tree)) throw new Error("expected a transcript tool node");
			return check(tree);
		} finally {
			dispose();
		}
	});
}

/** The card's rows for `call` at `width`, ANSI stripped. */
export function toolCallText(call: ToolCall, width = 120): string {
	return Bun.stripANSI(printRows(() => ToolBlock({ call }), width).join("\n"));
}

/** The card's rows for `input`, ANSI stripped. */
export function toolText(input: ToolTextInput): string {
	return toolCallText(toolCall(input), input.width);
}

/** `command` run by the embedded shell in `cwd`: what it printed, its validated trace and its exit code. */
export async function runTraced(command: string, cwd: string) {
	const trace = new RunTrace(command);
	let text = "";
	const result = await new Shell().run({ command, cwd, trace }, (_err, chunk) => {
		text += chunk;
	});
	const snapshot: unknown = JSON.parse(trace.snapshot());
	if (!isShellTrace(snapshot)) throw new Error("invalid native trace");
	return { text, snapshot, exitCode: result.exitCode };
}

const darkTheme = loadThemeSync("dark");

/** The colors of `text`'s cells in the first painted row whose plain text includes `row` (dark theme). */
export function textColors(rows: readonly string[], text: string, row = text): string[] {
	const line = rows.find(painted => Bun.stripANSI(painted).includes(row));
	if (line === undefined) throw new Error(`missing row: ${row}`);
	const start = Bun.stripANSI(line).indexOf(text);
	return cellRow(line)
		.slice(start, start + text.length)
		.map(cell => cell.fg);
}

/** The color the dark theme gives `token`. */
export function tokenColor(token: string): string {
	return cellRow(darkTheme.fg(token, "x"))[0]!.fg;
}
