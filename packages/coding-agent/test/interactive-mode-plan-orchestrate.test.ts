import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { Effort } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { resolveLocalUrlToPath } from "../src/internal-urls";
import { InteractiveMode } from "../src/modes/interactive-mode";
import { renderOrchestrateNotice } from "../src/modes/magic-keywords";
import { createModeTerminal } from "./helpers/mode-terminal";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const CONTRACT = renderOrchestrateNotice({ tools: ["task"] }).split("\n")[1]!;

const ok = async () => ({ content: [{ type: "text" as const, text: "ok" }] });

function makeTool(name: string): AgentTool {
	return { name, label: name, description: `Fake ${name}`, parameters: type({}), execute: ok };
}

describe("InteractiveMode /plan-orchestrate", () => {
	let harness: ModeHarness | undefined;
	let mode: InteractiveMode;
	let session: AgentSession;

	afterEach(async () => {
		vi.restoreAllMocks();
		await harness?.dispose();
		harness = undefined;
	});

	async function createHarness(toolNames: readonly string[] = ["read", "task"]): Promise<void> {
		const tools = toolNames.map(makeTool);
		harness = await createModeHarness({
			setup: ({ authStorage }) => {
				cfgStartupQuiet.set(Settings.instance, true);
				authStorage.keys.setRuntime("anthropic", "test-key");
			},
			session: ({ modelRegistry }) => ({
				agent: new Agent({
					initialState: {
						model: modelRegistry.find("anthropic", "claude-sonnet-4-5"),
						systemPrompt: ["Test"],
						tools,
						messages: [],
						thinkingLevel: Effort.Medium,
					},
				}),
				settings: Settings.isolated({ "compaction.enabled": false }),
				toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
				builtInToolNames: new Set(["read"]),
				rebuildSystemPrompt: async () => ({ systemPrompt: ["Test"] }),
			}),
		});
		({ mode, session } = harness);
	}

	async function approvePlan(): Promise<string> {
		const planFilePath = "local://PLAN.md";
		const resolved = resolveLocalUrlToPath(planFilePath, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(resolved, "# Plan\n\nBuild it.");
		vi.spyOn(session, "getContextUsage").mockReturnValue(undefined);
		vi.spyOn(mode, "showPlanReview").mockResolvedValue("keep");
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(undefined as never);
		await mode.handlePlanApproval({ planFilePath, planExists: true, title: "PLAN" });
		return prompt.mock.calls[0]![0] as string;
	}

	it("refuses /plan-orchestrate without the task tool and stays out of plan mode", async () => {
		await createHarness(["read"]);
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});

		expect(await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true })).toBe(false);
		expect(mode.planModeEnabled).toBe(false);
		expect(showWarning).toHaveBeenCalledTimes(1);
		expect(showWarning.mock.calls[0]![0]).toContain("task tool");
	});

	it.each([
		{ options: { orchestrate: true }, contract: true },
		{ options: undefined, contract: false },
	] as const)(
		"approval prompt and journal carry the orchestrate contract only for /plan-orchestrate (options=$options)",
		async ({ options, contract }) => {
			await createHarness(["read", "task"]);
			await mode.handlePlanModeCommand(undefined, undefined, options);

			const prompt = await approvePlan();
			expect(prompt).toContain("Build it.");
			expect(prompt.includes(CONTRACT)).toBe(contract);

			const lastModeChange = session.sessionManager
				.getEntries()
				.filter(entry => entry.type === "mode_change")
				.at(-1);
			expect(lastModeChange?.type).toBe("mode_change");
			if (lastModeChange?.type !== "mode_change") throw new Error("expected a mode_change entry");
			expect(lastModeChange.mode).toBe("none");
			expect(lastModeChange.data?.approvedPlanFilePath).toBe("local://PLAN.md");
			expect(lastModeChange.data?.approvedPlanOrchestrate === true).toBe(contract);
		},
	);

	it("upgrades a plain plan to orchestrated in place, then /plan-orchestrate toggles it off", async () => {
		await createHarness(["read", "task"]);
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		expect(session.getPlanModeState()?.orchestrate).not.toBe(true);

		await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true });
		expect(mode.planModeEnabled).toBe(true);
		expect(session.getPlanModeState()?.orchestrate).toBe(true);

		vi.spyOn(mode, "showHookConfirm").mockResolvedValue(true);
		await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true });
		expect(mode.planModeEnabled).toBe(false);
	});

	it("restores orchestrated plan mode on resume from the session journal", async () => {
		await createHarness(["read", "task"]);
		await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true });
		expect(session.getPlanModeState()?.orchestrate).toBe(true);

		mode.stop();
		const resumed = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
		try {
			await resumed.init({ suppressWelcomeIntro: true });
			expect(resumed.planModeEnabled).toBe(true);
			expect(session.getPlanModeState()?.orchestrate).toBe(true);
		} finally {
			resumed.stop();
		}
	});
});
