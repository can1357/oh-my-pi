import { describe, expect, it } from "bun:test";
import { prompt } from "@oh-my-pi/pi-utils";
import planModeActivePrompt from "../../src/prompts/system/plan-mode-active.md" with { type: "text" };

const BASE = {
	planFilePath: "local://old-feature-plan.md",
	askToolName: "ask",
	writeToolName: "write",
	editToolName: "edit",
	isHashlineEditMode: false,
	iterative: false,
	askAvailable: true,
	taskAvailable: true,
	waitAvailable: true,
	scoutAvailable: true,
	reentry: false,
	planExists: true,
} as const;

type Overrides = Partial<Record<keyof typeof BASE, boolean | string>>;

function render(overrides: Overrides = {}): string {
	return prompt.render(planModeActivePrompt, { ...BASE, ...overrides });
}

describe("plan-mode re-entry prompt", () => {
	it("only emits the Re-entry section when re-entering", () => {
		expect(render({ reentry: false })).not.toContain("## Re-entry");
		expect(render({ reentry: true })).toContain("## Re-entry");
	});
});

describe("plan-mode-active tool availability", () => {
	it("omits ask-tool directives when ask is unavailable", () => {
		const withoutAsk = render({ askAvailable: false, iterative: true });
		expect(withoutAsk).not.toContain("`ask`: 2–4 mutually exclusive options");
		expect(withoutAsk).not.toContain("`ask` only for preferences/tradeoffs");
		expect(withoutAsk).not.toContain("Using `ask` to gather requirements");

		const withAsk = render({ askAvailable: true, iterative: true });
		expect(withAsk).toContain("`ask`: 2–4 mutually exclusive options");
		expect(withAsk).toContain("`ask` only for preferences/tradeoffs");
		expect(withoutAsk).toContain("Record as Assumptions with a recommended default");
		expect(withoutAsk).toContain("record preferences/tradeoffs as Assumptions");

		const parallelWithoutAsk = render({ askAvailable: false, iterative: false });
		expect(parallelWithoutAsk).toContain(
			"record remaining preference questions as Assumptions with a recommended default",
		);
		// A prose question cannot end the turn in plan mode — no prose-terminal option.
		expect(parallelWithoutAsk).not.toContain("Presenting a choice between approaches");
	});

	it("omits scout-via-task dispatch when the task tool is unavailable", () => {
		const withoutTask = render({ taskAvailable: false, scoutAvailable: true });
		expect(withoutTask).not.toContain("(via `task`)");

		const withTask = render({ taskAvailable: true, scoutAvailable: true });
		expect(withTask).toContain("(via `task`)");
	});

	it("omits the wait mention when the wait tool is unavailable", () => {
		const withoutWait = render({ waitAvailable: false });
		expect(withoutWait).not.toContain("collect their results with `wait`");
		expect(withoutWait).toContain("cancel them before submitting");

		const withWait = render({ waitAvailable: true });
		expect(withWait).toContain("collect their results with `wait` or cancel them before submitting");
	});
});
