import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { bareSessionOptions } from "../helpers/session-dirs-3";

/** A Copilot Messages SSE reply: `text` (empty for an empty completion) billed `nano` nano-AIU. */
function copilotReply(text: string, nano: number): Response {
	const message = { id: `msg_${nano}`, type: "message", role: "assistant", content: [], stop_reason: null };
	const events = [
		{
			type: "message_start",
			message: { ...message, model: "claude-sonnet-4.5", usage: { input_tokens: 1_000, output_tokens: 0 } },
		},
		...(text
			? [
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
					{ type: "content_block_stop", index: 0 },
				]
			: []),
		{
			type: "message_delta",
			delta: { stop_reason: "end_turn" },
			usage: { output_tokens: text ? 20 : 0 },
			copilot_usage: { total_nano_aiu: nano },
		},
		{ type: "message_stop" },
	];
	const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

afterEach(() => vi.restoreAllMocks());

it("journals an empty completion the retry replaced, counting it and the delivered reply once each", async () => {
	using dir = TempDir.createSync("omp-stream-retry-journal-");
	// The fake Copilot token must not reach github.com through the background billing probe.
	const authStorage = await AuthStorage.create(path.join(dir.path(), "auth.db"), { copilotBillingProbe: false });
	authStorage.keys.setRuntime("github-copilot", "ghu_test");
	const replies = [copilotReply("", 100_000_000), copilotReply("done", 400_000_000)];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(input => {
			const url = input instanceof Request ? input.url : String(input);
			if (!url.endsWith("/v1/messages")) return new Response("not found", { status: 404 });
			return replies.shift() ?? Promise.reject(new Error("unexpected extra request"));
		}),
	);
	const { session } = await createAgentSession({
		...bareSessionOptions(dir.path()),
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"), {
			settings: Settings.isolated(),
		}),
		settings: Settings.isolated({ "compaction.enabled": false }),
		model: getBundledModel("github-copilot", "claude-sonnet-4.5"),
		cacheWarming: "off",
		workspaceTree: { rootPath: dir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	});
	try {
		await session.prompt("hi");

		expect(replies).toEqual([]);
		const entries = session.sessionManager.getEntries();
		const journaled = entries.flatMap(entry => (entry.type === "model_usage" ? [entry] : []));
		const delivered = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : [],
		);
		expect(journaled.map(entry => [entry.purpose, entry.usage.totalTokens])).toEqual([
			["stream-retry:empty-completion", 1_000],
		]);
		expect(delivered.map(message => message.usage.aiu?.nano)).toEqual([400_000_000]);
		const { cost } = session.sessionManager.getUsageStatistics();
		expect(cost).toBeCloseTo(journaled[0]!.usage.cost.total + delivered[0]!.usage.cost.total, 10);
		expect(cost).toBeGreaterThan(delivered[0]!.usage.cost.total);
		expect(session.getSessionStats().aiu).toEqual({ nano: 500_000_000, unknownCalls: 0 });
	} finally {
		await session.dispose();
		authStorage.close();
	}
});
