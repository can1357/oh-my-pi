import { afterEach, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { enterPlanTools, leavePlanTools } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-tools";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createTestSession, disposeTestSessions, type TestSession } from "../helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const BUILT_INS = ["ask", "read", "bash", "task"];

function fakeTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `Fake ${name}`,
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
	};
}

// Plan mode leaves this roster unchanged (no `write`, `propose` runs as a tool command), so only the
// plan-dependent `task` description differs between the plan head and the one after leaving.
it("sends tool descriptions rendered outside plan mode after leaving it, even with an unchanged roster", async () => {
	const toolRegistry = new Map<string, AgentTool>(BUILT_INS.map(name => [name, fakeTool(name)]));
	toolRegistry.set("propose", fakeTool("propose"));
	toolRegistry.set("task", {
		...fakeTool("task"),
		get description() {
			return harness.session.getPlanModeState()?.enabled ? "task while planning" : "task";
		},
	});
	const harness: TestSession = createTestSession({
		mock: { responses: [], handler: { content: ["ok"] } },
		tools: ["read", "task", "bash"].map(name => toolRegistry.get(name)!),
		agent: { convertToLlm },
		config: {
			toolRegistry,
			builtInToolNames: BUILT_INS,
			toolCommands: {
				tools: toolRegistry,
				mountedNames: new Set<string>(),
				builtInNames: new Set(BUILT_INS),
				isActive: name => harness.session.agent.state.tools.some(tool => tool.name === name),
			},
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
		},
	});
	const { session, mock } = harness;
	const sentTaskDescription = async (text: string) => {
		await session.prompt(text);
		await session.waitForIdle();
		return mock.calls.at(-1)?.context.tools?.find(tool => tool.name === "task")?.description;
	};

	const snapshot = await enterPlanTools(session, { enabled: true, planFilePath: "local://PLAN.md" });
	expect(await sentTaskDescription("plan")).toBe("task while planning");
	await leavePlanTools(session, snapshot);
	expect(await sentTaskDescription("build")).toBe("task");
});
