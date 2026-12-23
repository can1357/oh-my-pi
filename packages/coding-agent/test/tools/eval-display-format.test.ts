import { afterAll, beforeAll, expect, it } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalStatusRecord, EvalToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { isSettled } from "@oh-my-pi/pi-tui/surface";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ToolCall } from "../../src/ui/transcript/tool-block";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { toolCallText, toolText } from "../helpers/tool-text";

const restoreTheme = currentTheme();
beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true, cwd: process.cwd() });
});
afterAll(() => {
	resetSettingsForTest();
	setCurrentTheme(restoreTheme);
});

type EvalCell = NonNullable<EvalToolDetails["cells"]>[number];

function evalDetails(language: "js" | "python", code: string, extra: Partial<EvalCell>): EvalToolDetails {
	const cell: EvalCell = { index: 0, code, language, output: "", status: "complete", ...extra };
	return { language, languages: [language], cells: [cell] };
}

const source = "if (ready) {run();finish();}";
const pendingText = (code: string): string => {
	const call = new ToolCall({ id: "call-1", name: "eval", args: { language: "js", code } });
	call.setExpanded(true);
	return toolCallText(call, 120);
};

it("expands compact source for display only, in pending and completed previews, leaving percent commands intact", () => {
	expect(pendingText("%bun add csv-parse@5")).toContain("%bun add csv-parse@5");
	const completed = toolText({
		name: "eval",
		args: { language: "js", code: source },
		result: { content: [{ type: "text", text: "" }], details: evalDetails("js", source, {}) },
		expanded: true,
	});
	for (const rendered of [pendingText(source), completed]) {
		expect(rendered).toContain("run();");
		expect(rendered).toContain("finish();");
		expect(rendered).not.toContain("run();finish();");
	}
});

it("stays live across agent-progress churn while partial and settles once the result is final", () => {
	const component = createInteractiveModeContext().presentToolCall({
		id: "eval-1",
		name: "eval",
		args: { code: "parallel([...])", language: "python" },
		tool: undefined,
		cwd: process.cwd(),
	});
	const a1 = { op: "agent", id: "a1", status: "running" } as const;
	const progress: EvalStatusRecord[][] = [
		[{ ...a1, currentTool: "read" }],
		[a1, { ...a1, id: "a2", currentTool: "bash" }],
	];
	for (const statusEvents of progress) {
		const details = evalDetails("python", "parallel([...])", { status: "running", statusEvents });
		component.updateResult({ content: [{ type: "text" as const, text: "" }], details }, true, "eval-1");
		expect(isSettled(component.block.node)).toBe(false);
	}
	component.updateResult({ content: [{ type: "text" as const, text: "done\n" }] }, false, "eval-1");
	expect(isSettled(component.block.node)).toBe(true);
});
