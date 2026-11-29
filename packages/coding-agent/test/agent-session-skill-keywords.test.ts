import { expect, it } from "bun:test";
import { renderWorkflowNotice } from "@oh-my-pi/pi-coding-agent/modes/magic-keywords";
import { SKILL_PROMPT_MESSAGE_TYPE, type SkillPromptDetails } from "@oh-my-pi/pi-coding-agent/session/messages";
import { stubTool, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

it("injects magic keyword notices and turn budgets from user-authored skill args", async () => {
	const { session, mock } = h.create({
		// Workflowz requires active `task` and `eval` tools.
		tools: [stubTool("task"), stubTool("eval")],
		settings: {
			"compaction.enabled": false,
			"eval.py": false,
			"eval.js": true,
			"eval.workpool.freshAgents": true,
			"eval.tools.enabled": true,
		},
	});
	const skillPath = h.dir.join("deep-research.md");
	const details: SkillPromptDetails = {
		name: "deep-research",
		path: skillPath,
		args: "workflowz +500k! compare these approaches",
		lineCount: 1,
	};
	const content = `Skill body\n\n---\n\nSkill: ${skillPath}\nUser: ${details.args}`;
	await session.promptCustomMessage({
		customType: SKILL_PROMPT_MESSAGE_TYPE,
		content,
		display: true,
		details,
		attribution: "user",
	});

	expect(mock.calls).toHaveLength(1);
	const request = JSON.stringify(mock.calls[0].context.messages);
	expect(request).toContain(JSON.stringify(content));
	const notice = renderWorkflowNotice({
		scoutAvailable: true,
		evalTools: true,
		py: false,
		js: true,
		freshAgents: true,
		perCallModel: false,
	});
	expect(request).toContain(JSON.stringify(notice).slice(1, -1));
	expect(session.sessionManager.getTurnBudget()).toEqual({ total: 500_000, spent: 0, hard: true });
});
