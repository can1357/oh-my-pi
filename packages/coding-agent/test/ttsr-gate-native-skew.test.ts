/**
 * The edit tool's gate hooks read native `editInspect` fields the loaded addon may
 * predate: the upstream npm prebuilt of the same release stamp has no `sections`.
 * Gating such an edit must judge the whole call, never throw out of the gate.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as natives from "@oh-my-pi/pi-natives";
import { fakeJudge, judgedRule, setup } from "./helpers/ttsr-judged-rules";

// An addon without `EditInspection.sections`, as the npm 19.2.1 prebuilt reports.
const { editInspect } = natives;
beforeEach(() => {
	vi.spyOn(natives, "editInspect").mockImplementation((mode, argsJson) => {
		const { sections: _dropped, ...rest } = editInspect(mode, argsJson);
		return rest as natives.EditInspection;
	});
});
afterEach(() => {
	vi.restoreAllMocks();
});

const QUESTION = "Does this call change a file?";

function hashlineEdit(): AgentTool {
	return new EditTool(
		{ cwd: "/work", settings: Settings.isolated() } as unknown as ToolSession,
		"hashline",
	) as AgentTool;
}

const TWO_FILES = { input: "[a.ts#7E51]\nPUT 1.=1:\n+const a = 1;\n[b.ts#C93F]\nPUT >1:\n+const b = 2;\n" };

describe("TTSR gate with an addon lacking edit sections", () => {
	it("reports no sections instead of throwing", () => {
		const edit = hashlineEdit();
		expect(edit.matcherSections?.(TWO_FILES)).toBeUndefined();
		expect(edit.matcherEntries?.(TWO_FILES)?.map(entry => entry.path)).toEqual(["a.ts", "b.ts"]);
	});

	it("judges a multi-file hashline edit as one call", async () => {
		const edit = hashlineEdit();
		const { judge, requests } = fakeJudge({ [QUESTION]: 0.9 });
		const rule = judgedRule("no-change", { gate: "before", question: QUESTION, scope: ["tool:edit"] });
		const { coordinator } = setup([rule], judge, Settings.isolated(), [edit]);

		const verdict = await coordinator.gateToolCall({ tool: edit, args: TWO_FILES, toolCallId: "call-1" });

		expect(verdict.refusal).toContain("no-change guidance");
		expect(requests.length).toBeGreaterThan(0);
	});

	it("gates on the raw arguments and warns the session when a matcher hook throws", async () => {
		const edit = hashlineEdit();
		const broken = {
			name: edit.name,
			label: edit.label,
			description: edit.description,
			parameters: edit.parameters,
			execute: edit.execute.bind(edit),
			matcherPaths: (args: unknown) => edit.matcherPaths?.(args),
			matcherEntries: (args: unknown) => edit.matcherEntries?.(args),
			matcherSections: () => {
				throw new TypeError("undefined is not an object (evaluating 't.length')");
			},
		} as AgentTool;
		const { judge } = fakeJudge({ [QUESTION]: 0.9 });
		const rule = judgedRule("no-change", { gate: "before", question: QUESTION, scope: ["tool:edit"] });
		const { coordinator, events } = setup([rule], judge, Settings.isolated(), [broken]);

		const first = await coordinator.gateToolCall({ tool: broken, args: TWO_FILES, toolCallId: "call-1" });
		await coordinator.gateToolCall({ tool: broken, args: { ...TWO_FILES }, toolCallId: "call-2" });

		expect(first.refusal).toContain("no-change guidance");
		const notices = events.filter(event => event.type === "notice");
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatchObject({ level: "warning", source: "ttsr" });
	});
});
