import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEvalJs } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { cfgTaskSteps } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgToolsMaxTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

// Gemini renders every tool's description and parameters into the system prompt, while the wire schema
// follows live settings. A setting that reshapes a tool mid-session must re-render that catalog, or the
// model keeps sending the shape the tool no longer takes.
describe("tool catalog after a mid-session settings change", () => {
	const gemini = getBundledModel("google", "gemini-3-pro-preview");
	const gpt = getBundledModel("openai", "gpt-4o-mini");
	const kit = new LeanSessionKit("pi-tool-catalog-settings-", { keys: ["google", "openai"] });
	afterAll(() => kit[Symbol.asyncDispose]());
	afterEach(async () => {
		await kit.disposeSessions();
		vi.restoreAllMocks();
	});

	const start = (settings: Settings, options: Partial<CreateAgentSessionOptions> = {}) => {
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [{ name: "task", description: "Task worker", systemPrompt: "Worker", source: "bundled" }],
			projectAgentsDir: null,
		});
		return kit.start({ settings, model: gemini, toolNames: ["bash", "task"], ...options });
	};

	/** Lets the coalesced settings watchers run, then waits for the prompt rebuild they queued. */
	async function settle(session: AgentSession): Promise<void> {
		await Promise.resolve();
		await session.runToolRegistryMutation(async () => {});
	}

	/** The catalog's parameter declaration for `name`. */
	function declaration(session: AgentSession, name: string): string {
		const prompt = session.systemPrompt.join("\n");
		const start = prompt.indexOf(`type ${name} = (`);
		if (start < 0) throw new Error(`The catalog does not declare ${name}`);
		const end = prompt.indexOf("\n\n", start);
		return prompt.slice(start, end < 0 ? undefined : end);
	}

	it("swaps task's parameter when task.steps flips", async () => {
		const settings = Settings.isolated({ inlineToolDescriptors: "auto" });
		const session = await start(settings);
		expect(declaration(session, "task")).toMatch(/\btask: string\b/);

		cfgTaskSteps.set(settings, true);
		await settle(session);

		const task = declaration(session, "task");
		expect(task).toMatch(/\bsteps: string\[\]/);
		expect(task).not.toMatch(/\btask: string\b/);
	});

	it("names bash's timeout ceiling when tools.maxTimeout changes", async () => {
		const settings = Settings.isolated({ inlineToolDescriptors: "auto" });
		const session = await start(settings);
		expect(declaration(session, "bash")).not.toContain("configured tools.maxTimeout");

		cfgToolsMaxTimeout.set(settings, 30);
		await settle(session);

		expect(declaration(session, "bash")).toContain("configured tools.maxTimeout: 30s");
	});

	// Restricted sessions keep their roster and never reconcile tool gates, yet eval's schema still follows them.
	it("drops a disabled eval runtime from a restricted session's catalog without changing its tools", async () => {
		const settings = Settings.isolated({ inlineToolDescriptors: "auto" });
		const session = await start(settings, { toolNames: ["eval"], restrictToolNames: true });
		expect(declaration(session, "eval")).toContain('"js"');

		cfgEvalJs.set(settings, false);
		await settle(session);

		expect(declaration(session, "eval")).not.toContain('"js"');
		expect(session.getActiveToolNames()).toContain("eval");
	});

	it.each<[string, CreateAgentSessionOptions["model"], Partial<CreateAgentSessionOptions>, (s: Settings) => void]>([
		["a setting no rendered tool reads", gemini, {}, settings => cfgStartupQuiet.set(settings, true)],
		["a reshaped tool the prompt does not render", gpt, {}, settings => cfgToolsMaxTimeout.set(settings, 30)],
		[
			"a reshaped tool under a fixed prompt",
			gemini,
			{ systemPrompt: "Fixed agent instructions." },
			settings => cfgToolsMaxTimeout.set(settings, 30),
		],
	])("keeps the prompt for %s", async (_label, model, options, change) => {
		const settings = Settings.isolated({ inlineToolDescriptors: "auto" });
		const session = await start(settings, { model, ...options });
		const prompt = [...session.systemPrompt];

		change(settings);
		await settle(session);

		// Every effective change proposes a re-render; what matters is that the bytes do not move.
		expect(session.systemPrompt).toEqual(prompt);
	});
});
