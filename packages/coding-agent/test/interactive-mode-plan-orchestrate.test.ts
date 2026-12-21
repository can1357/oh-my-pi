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

	/** The latest `mode_change` journal entry. */
	function lastModeChange() {
		const entry = session.sessionManager
			.getEntries()
			.filter(candidate => candidate.type === "mode_change")
			.at(-1);
		if (entry?.type !== "mode_change") throw new Error("expected a mode_change entry");
		return entry;
	}

	/** A second `InteractiveMode` over the same session, as resuming a persisted session builds one. */
	function resumeMode(): InteractiveMode {
		mode.stop();
		return new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
	}

	async function approvePlan(target: InteractiveMode = mode): Promise<string> {
		const planFilePath = "local://PLAN.md";
		const resolved = resolveLocalUrlToPath(planFilePath, {
			getArtifactsDir: () => session.sessionManager.getArtifactsDir(),
			getSessionId: () => session.sessionManager.getSessionId(),
		});
		await Bun.write(resolved, "# Plan\n\nBuild it.");
		vi.spyOn(session, "getContextUsage").mockReturnValue(undefined);
		vi.spyOn(target, "showPlanReview").mockResolvedValue("keep");
		const prompt = vi.spyOn(session, "prompt").mockResolvedValue(undefined as never);
		await target.handlePlanApproval({ planFilePath, planExists: true, title: "PLAN" });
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

			const approval = lastModeChange();
			expect(approval.mode).toBe("none");
			expect(approval.data?.approvedPlanOrchestrate === true).toBe(contract);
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

	it("journals the in-place upgrade as a plan entry that carries the flag", async () => {
		await createHarness(["read", "task"]);
		await mode.handlePlanModeCommand();
		expect(lastModeChange().data?.planOrchestrate).toBeUndefined();

		await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true });

		const upgrade = lastModeChange();
		expect(upgrade.mode).toBe("plan");
		expect(upgrade.data?.planOrchestrate).toBe(true);
	});

	it("refuses the in-place upgrade without the task tool and keeps the plain plan", async () => {
		await createHarness(["read"]);
		await mode.handlePlanModeCommand();
		expect(mode.planModeEnabled).toBe(true);
		const showWarning = vi.spyOn(mode, "showWarning").mockImplementation(() => {});

		expect(await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true })).toBe(false);
		expect(mode.planModeEnabled).toBe(true);
		expect(session.getPlanModeState()?.orchestrate).not.toBe(true);
		expect(showWarning).toHaveBeenCalledTimes(1);
		// Inside plan mode `/plan` toggles it off, so the refusal must not send the user there.
		expect(showWarning.mock.calls[0]![0]).not.toContain("Use /plan");
	});

	it("restores orchestrated plan mode on resume from the session journal", async () => {
		await createHarness(["read", "task"]);
		await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true });
		expect(session.getPlanModeState()?.orchestrate).toBe(true);

		const resumed = resumeMode();
		try {
			await resumed.init({ suppressWelcomeIntro: true });
			expect(resumed.planModeEnabled).toBe(true);
			expect(session.getPlanModeState()?.orchestrate).toBe(true);
			expect(resumed.statusLine.facts().planOrchestrate).toBe(true);
		} finally {
			resumed.stop();
		}
	});

	it("resumes an orchestrated plan as a plain plan without the task tool and approves it without the contract", async () => {
		await createHarness(["read", "task"]);
		await mode.handlePlanModeCommand(undefined, undefined, { orchestrate: true });
		await session.setActiveToolsByName(["read"]);

		const resumed = resumeMode();
		const showWarning = vi.spyOn(resumed, "showWarning").mockImplementation(() => {});
		try {
			await resumed.init({ suppressWelcomeIntro: true });
			expect(resumed.planModeEnabled).toBe(true);
			expect(showWarning).toHaveBeenCalledTimes(1);
			// The stored flag survives for a later resume with `task`; this session plans and approves plain.
			expect(session.getPlanModeState()?.orchestrate).toBe(true);
			expect(session.isPlanOrchestrateActive()).toBe(false);
			expect(resumed.statusLine.facts().plan).toBe(true);
			expect(resumed.statusLine.facts().planOrchestrate).toBeUndefined();

			expect(await approvePlan(resumed)).not.toContain(CONTRACT);
			expect(lastModeChange().data?.approvedPlanOrchestrate).toBeUndefined();
		} finally {
			resumed.stop();
		}
	});
});
