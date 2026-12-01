import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { luna, mockResponsesWire, openMockSession } from "../helpers/Ucodingagen10";

interface Request {
	stage: string;
	provider: string;
	sessionId: string | undefined;
	key: unknown;
	system: unknown;
	tools: unknown;
	input: unknown;
}

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

it.each([
	["Muse automatic key", false, false],
	["model switched to Luna", true, false],
	["explicit Muse key", false, true],
	["explicit Luna key", true, true],
] as const)(
	"keeps primary, ephemeral, and handoff routing consistent for %s",
	async (_name, switchToLuna, explicit) => {
		using dir = TempDir.createSync("@omp-task-side-cache-");
		const auth = await AuthStorage.create(dir.join("auth.db"));
		auth.keys.setRuntime("muse-code", "test-key");
		auth.keys.setRuntime("openai-codex", "test-key");
		const requests: Request[] = [];
		let stage = "seed";
		mockResponsesWire("## Goal\nContinue the review.", ({ model, context, options, key, tools, input }) => {
			requests.push({
				stage,
				provider: model.provider,
				sessionId: options?.sessionId,
				key,
				system: context.systemPrompt,
				tools,
				input,
			});
		});
		const session = await openMockSession(dir, auth, {
			providerSessionId: "child-provider-session",
			providerPromptCacheKey: explicit ? "configured-cache" : undefined,
			taskPromptCacheKey: "parent:task",
			sessionManager: SessionManager.inMemory(dir.path()),
			settings: Settings.isolated({
				"async.enabled": false,
				"marketplace.autoUpdate": "off",
				"compaction.enabled": false,
				"compaction.keepRecentTokens": 1,
			}),
			systemPrompt: ["Review the supplied code."],
			toolNames: ["read"],
		});
		try {
			await session.prompt("Review the cache-key change.");
			expect(requests[0]?.key).toBe(explicit ? "configured-cache" : "parent:task");
			if (switchToLuna) session.agent.setModel(luna);
			if (explicit) session.agent.promptCacheKey = "live-explicit-cache";
			stage = "primary";
			await session.prompt("Check the next part.");
			stage = "ephemeral";
			await session.runEphemeralTurn({ promptText: "Summarize the current result." });
			stage = "handoff";
			await session.compact(undefined, { mode: "handoff" });
			const current = requests.slice(1);
			expect(current.map(r => r.stage)).toEqual(["primary", "ephemeral", "handoff"]);
			expect(current.map(r => r.provider)).toEqual(Array(3).fill(switchToLuna ? "openai-codex" : "muse-code"));
			const expected = explicit ? "live-explicit-cache" : switchToLuna ? "child-provider-session" : "parent:task";
			expect(current.map(r => r.key)).toEqual(Array(3).fill(expected));
			const primary = current[0];
			for (const side of current.slice(1)) {
				expect(side.system).toEqual(primary.system);
				expect(side.tools).toEqual(primary.tools);
				if (!Array.isArray(side.input) || !Array.isArray(primary.input)) {
					throw new Error("Expected Responses input arrays");
				}
				expect(side.input.slice(0, primary.input.length)).toEqual(primary.input);
				expect(side.sessionId).not.toBe(primary.sessionId);
			}
			expect(current[1]?.sessionId).not.toBe(current[2]?.sessionId);
		} finally {
			await session.dispose();
			auth.close();
		}
	},
);
