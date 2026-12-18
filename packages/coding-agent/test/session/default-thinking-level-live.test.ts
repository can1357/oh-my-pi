import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SelectorController } from "@oh-my-pi/pi-coding-agent/modes/controllers/selector-controller";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { cfgDefaultThinkingLevel } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { bareSessionOptions } from "../helpers/session-dirs-3";

// `defaultThinkingLevel` seeds new sessions. A later write that is not the user's in-process choice
// (config reload, another omp process, a parent session) must not re-steer a running session.
describe("defaultThinkingLevel on running sessions", () => {
	const dir = TempDir.createSync("pi-thinking-default-");
	const modelRegistryPromise = AuthStorage.create(":memory:").then(
		auth => new ModelRegistry(auth, undefined, { cacheDbPath: ":memory:" }),
	);
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});
	afterAll(async () => {
		(await modelRegistryPromise).authStorage.close();
		dir.removeSync();
	});

	async function start(settings: Settings, extra: Partial<CreateAgentSessionOptions>): Promise<AgentSession> {
		const { session } = await createAgentSession({
			...bareSessionOptions(dir.path()),
			modelRegistry: await modelRegistryPromise,
			settings,
			model: getBundledModel("anthropic", "claude-sonnet-4-5"),
			...extra,
		});
		sessions.push(session);
		return session;
	}

	it("keeps a subagent at its spawn-time level and default when the parent's default changes", async () => {
		const parent = Settings.isolated();
		cfgDefaultThinkingLevel.set(parent, Effort.High);
		const subagent = await start(createSubagentSettings(parent), {
			thinkingLevel: Effort.Low,
			taskDepth: 1,
			parentTaskPrefix: "0-Sub",
			agentId: "0-Sub",
		});
		cfgDefaultThinkingLevel.set(parent, Effort.Minimal);
		// Settings listeners are coalesced onto one microtask.
		await Promise.resolve();
		expect(subagent.thinkingLevel).toBe(Effort.Low);
		// What the subagent later seeds from its default (reloads, its own children) is not re-steered either.
		expect(cfgDefaultThinkingLevel.get(subagent.settings)).toBe(Effort.High);
		expect(cfgDefaultThinkingLevel.get(createSubagentSettings(subagent.settings))).toBe(Effort.High);
	});

	it("switches the main session only for a settings-panel change, not a plain settings write", async () => {
		const settings = Settings.isolated();
		const session = await start(settings, { thinkingLevel: Effort.Low });
		cfgDefaultThinkingLevel.set(settings, Effort.Minimal);
		await Promise.resolve();
		expect(session.thinkingLevel).toBe(Effort.Low);

		// The settings panel (and approved `cfg://` writes) apply the user's choice live.
		const controller = new SelectorController(createInteractiveModeContext({ session, settings }));
		cfgDefaultThinkingLevel.set(settings, Effort.Medium);
		controller.handleSettingChange(cfgDefaultThinkingLevel.id, Effort.Medium);
		expect(session.thinkingLevel).toBe(Effort.Medium);
	});
});
