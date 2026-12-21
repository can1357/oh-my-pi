import { afterEach, describe, expect, test, vi } from "bun:test";
import { generateBranchSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { completeSimple, type Context, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as builtins from "@oh-my-pi/pi-ai/providers/register-builtins";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { textReply } from "./helpers/tagent2";

// Antigravity CLI retains a host and its conversation files for any session id,
// including one minted when a call omits `sessionId`. One-off summaries skip
// that minted id so their finished host is disposed, while ordinary calls keep
// it so the next turn can reopen the saved conversation instead of replaying it.

afterEach(() => {
	vi.restoreAllMocks();
});

function antigravityModel(): Model<"antigravity-acp"> {
	const spec: ModelSpec<"antigravity-acp"> = {
		id: "test-model",
		name: "Test Model",
		api: "antigravity-acp",
		provider: "antigravity-cli",
		baseUrl: "https://antigravity.invalid",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 400_000,
		maxTokens: 128_000,
	};
	return buildModel(spec);
}

const userTurn = (text: string) => ({
	role: "user" as const,
	content: [{ type: "text" as const, text }],
	timestamp: Date.now(),
});

describe("antigravity-cli one-off session ids", () => {
	test("does not mint an antigravity session id for a branch summary", async () => {
		const seen: SimpleStreamOptions[] = [];
		vi.spyOn(builtins, "streamAntigravityCli").mockImplementation(((
			_model: Model,
			_context: Context,
			options: SimpleStreamOptions,
		) => {
			seen.push(options);
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: textReply("branch summary") });
			return stream;
		}) as never);
		const result = await generateBranchSummary(
			[
				{
					type: "message",
					id: "entry-0",
					parentId: null,
					timestamp: new Date(0).toISOString(),
					message: userTurn("branch fact"),
				},
			],
			{ model: antigravityModel(), apiKey: "test-token", signal: new AbortController().signal },
		);

		expect(result).toMatchObject({ summary: expect.stringContaining("branch summary") });
		expect(seen).toHaveLength(1);
		expect(seen[0]?.sessionId).toBeUndefined();
	});

	test("still mints a session id for an ordinary antigravity call that has none", async () => {
		// Without an id the provider deletes the saved conversation when the turn
		// ends, so the next turn has to replay it and fails once that exceeds
		// 150,000 bytes. An ordinary call must keep the minted id that retains it.
		const seen: SimpleStreamOptions[] = [];
		vi.spyOn(builtins, "streamAntigravityCli").mockImplementation(((
			_model: Model,
			_context: Context,
			options: SimpleStreamOptions,
		) => {
			seen.push(options);
			const stream = new AssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: textReply("answer") });
			return stream;
		}) as never);
		const message = await completeSimple(
			antigravityModel(),
			{ messages: [userTurn("hello")] },
			{ apiKey: "test-token" },
		);

		expect(message.stopReason).toBe("stop");
		expect(seen).toHaveLength(1);
		expect(seen[0]?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(seen[0]?.providerSessionState).toBeUndefined();
	});
});
