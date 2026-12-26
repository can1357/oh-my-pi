import { expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";
import { assistantMessage, useSessionHarness, userMessage } from "../helpers/agent-session-8";

const harness = useSessionHarness();

it("asks again for /compact spotlight after a cached refusal, which background rankings keep honoring", async () => {
	let granted = false;
	let asked = 0;
	using server = Bun.serve({
		port: 0,
		async fetch(request) {
			asked++;
			if (!granted) return Response.json({ error: "forbidden", message: "no pass" }, { status: 403 });
			const { items, questions } = (await request.json()) as { items: string[]; questions: Record<string, unknown> };
			const scores = items.map(() => 0.1);
			const answers = Object.fromEntries(Object.keys(questions).map(id => [id, { scores }]));
			return Response.json({ answers, usage: { input_tokens: 1 } });
		},
	});
	const url = `${server.url}v1/spotlight`;
	const sessionManager = SessionManager.inMemory(harness.cwd);
	sessionManager.appendMessage(userMessage("old task"));
	const call = { type: "toolCall" as const, id: "tc-1", name: "bash", arguments: { command: "list" } };
	sessionManager.appendMessage(assistantMessage([call], { stopReason: "toolUse" }));
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "tc-1",
		toolName: "bash",
		content: [{ type: "text", text: "old noisy log line ".repeat(600) }],
		isError: false,
		timestamp: Date.now(),
	});
	sessionManager.appendMessage(userMessage("protected tail ".repeat(3_000)));
	const { session } = harness.create({
		sessionManager,
		settings: {
			"spotlight.experiment.enabled": true,
			"spotlight.url": url,
			"compaction.spotlightTargetTokens": 200,
		},
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	const { authStorage } = harness.modelRegistry;
	await authStorage.credentials.set("stencil", [{ type: "api_key", key: "denial-recheck" }]);
	const client = new SpotlightClient({ url, timeoutMs: 2_000, credential: new StencilCredential(authStorage) });
	const background = () => client.rank({ state: {}, source: "test", items: ["line"], questions: { q: "probe" } });

	await expect(background()).rejects.toMatchObject({ code: "forbidden" });
	await expect(session.compact(undefined, { mode: "spotlight" })).rejects.toThrow("forbidden");
	expect(asked).toBe(2);
	await expect(background()).rejects.toMatchObject({ code: "forbidden" });
	expect(asked).toBe(2);

	granted = true;
	const result = await session.compact(undefined, { mode: "spotlight" });
	expect(result.details).toMatchObject({ method: "spotlight", usedSpotlight: true });
	expect((await background()).scores).toEqual({ q: [0.1] });
});
