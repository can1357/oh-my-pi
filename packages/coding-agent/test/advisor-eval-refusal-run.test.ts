import { afterEach, expect, spyOn, test } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { judgedRule } from "./helpers/ttsr-judged-rules";

let kit: LeanSessionKit | undefined;

afterEach(async () => {
	await kit?.[Symbol.asyncDispose]();
	kit = undefined;
});

test("refusals of the calls an advisor's eval cell makes stop its review, not the session", async () => {
	kit = new LeanSessionKit("pi-advisor-eval-refusals-", { keys: ["openai"] });
	await Bun.write(kit.dir.join("WATCHDOG.yml"), "advisors:\n  - name: Reviewer\n    tools: [eval]\n");
	const settings = Settings.isolated({
		"advisor.enabled": true,
		"tools.approvalMode": "yolo",
		"ttsr.judge": "off",
	});
	settings.setModelRole("advisor", "openai/gpt-4o-mini");
	const session = await kit.start({
		settings,
		toolNames: ["bash", "eval"],
		rules: [
			judgedRule("no-bash", {
				gate: "before",
				question: "Does it run a command?",
				scope: ["tool:bash"],
				onJudgeError: "block",
			}),
		],
	});
	const advisor = session.getAdvisorAgent()!;
	const code = `let refused = 0;
for (let i = 0; i < 20; i++) await tool.bash({ command: "true" }).catch(error => { if (String(error).includes("no-bash guidance")) refused++; });
print("refused " + refused);`;
	const cell = { type: "toolCall" as const, id: "cell-1", name: "eval", arguments: { language: "js", code } };
	advisor.streamFn = createMockModel({
		provider: "openai",
		responses: [{ content: [cell] }, { content: ["done"] }],
	}).stream;
	const sessionAbort = spyOn(session, "abort");
	const advisorAbort = spyOn(advisor, "abort");

	await advisor.prompt("Review the change.");

	expect(sessionAbort).not.toHaveBeenCalled();
	expect(advisorAbort.mock.calls.map(([reason]) => String(reason))).toEqual([
		"Error: The tool guard refused 20 tool calls in this run; the run stopped.",
	]);
});
