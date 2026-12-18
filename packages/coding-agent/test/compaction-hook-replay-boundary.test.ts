import { afterAll, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { CompactionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMsg } from "./utilities";

const authStorage = await AuthStorage.create(":memory:");
authStorage.keys.setRuntime("anthropic", "test-key");
afterAll(() => authStorage.close());

// A hook-supplied native compaction covering only the history before the kept tail must persist its
// replay boundary, or the rebuilt context drops the tail instead of replaying it after the native history.
it("persists and returns the boundary a session_before_compact hook reports", async () => {
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "first request", timestamp: 1 });
	sessionManager.appendMessage(assistantMsg("first answer"));
	sessionManager.appendMessage({ role: "user", content: "second request", timestamp: 3 });
	sessionManager.appendMessage(assistantMsg("second answer"));

	let boundary: string | undefined;
	const extensionRunner = {
		hasHandlers: (type: string) => type === "session_before_compact",
		emit: async (event: { type: string; preparation?: CompactionPreparation }) => {
			if (event.type !== "session_before_compact" || !event.preparation) return undefined;
			boundary = event.preparation.lastSummarizedEntryId;
			return {
				compaction: {
					summary: "compacted",
					shortSummary: undefined,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					preserveData: {
						openaiRemoteCompaction: {
							provider: "openai",
							replacementHistory: [{ type: "compaction", encrypted_content: "enc" }],
						},
					},
					providerReplayThroughEntryId: boundary,
				},
			};
		},
		emitBeforeAgentStart: async () => undefined,
	};
	const session = new AgentSession({
		agent: new Agent({
			initialState: {
				model: getBundledModel("anthropic", "claude-sonnet-4-5")!,
				systemPrompt: ["Test"],
				tools: [],
				messages: [],
			},
		}),
		sessionManager,
		settings: Settings.isolated({ "compaction.keepRecentTokens": 1 }),
		modelRegistry: new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" }),
		extensionRunner: extensionRunner as never,
	});
	try {
		const result = await session.compact();
		expect(boundary).toBeDefined();
		expect(result.providerReplayThroughEntryId).toBe(boundary);
		const entry = sessionManager.getBranch().findLast((c): c is CompactionEntry => c.type === "compaction");
		expect(entry?.providerReplayThroughEntryId).toBe(boundary);
	} finally {
		await session.dispose();
	}
});
