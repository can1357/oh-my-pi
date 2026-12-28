import { describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { resolveCodexResponsesUrl } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { CODEX_BASE_URL } from "@oh-my-pi/pi-catalog/wire/codex";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { searchCodex } from "@oh-my-pi/pi-coding-agent/web/search/providers/codex";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const sseEvents = [
	{ type: "response.web_search_call.completed", item_id: "ws_test" },
	{
		type: "response.output_item.done",
		item: {
			type: "message",
			content: [
				{
					type: "output_text",
					text: "Broker-backed Codex answer",
					annotations: [{ type: "url_citation", url: "https://example.com/broker", title: "Broker" }],
				},
			],
		},
	},
	{ type: "response.completed", response: { id: "resp_codex_broker", model: "selected-codex-grounding" } },
];

describe("Codex web search broker auth", () => {
	it("uses the selected Codex model while preserving broker-refreshed token and account metadata", async () => {
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, undefined, {
			ignoreLocalModelConfig: true,
			cacheDbPath: ":memory:",
		});
		const model = buildModel({
			id: "selected-codex-grounding",
			name: "Selected Codex Grounding",
			api: "openai-codex-responses",
			provider: "openai-codex",
			baseUrl: CODEX_BASE_URL,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 16_384,
		});
		const token = "broker-refreshed-access-token";
		const getOAuthAccess = vi
			.spyOn(authStorage.oauth, "access")
			.mockResolvedValue({ accessToken: token, accountId: "broker-account-id" });
		const openSpy = vi.spyOn(AgentStorage, "open");
		const seen: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
		const fetch: FetchImpl = async (url, init) => {
			seen.url = String(url);
			seen.headers = new Headers(init?.headers);
			seen.body = JSON.parse(String(init?.body));
			const body = sseEvents.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
			return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
		};

		try {
			const result = await searchCodex({
				query: "broker codex search",
				systemPrompt: "Use web search.",
				authStorage,
				modelRegistry,
				model,
				sessionId: "codex-broker-session",
				fetch,
			});
			expect(result.provider).toBe("codex");
			expect(getOAuthAccess).toHaveBeenCalledWith(model.provider, "codex-broker-session", { signal: undefined });
			expect(seen.url).toBe(resolveCodexResponsesUrl(model.baseUrl));
			expect(seen.body?.model).toBe(model.id);
			expect(seen.headers?.get("authorization")).toBe(`Bearer ${token}`);
			expect(seen.headers?.get("chatgpt-account-id")).toBe("broker-account-id");
			expect(openSpy).not.toHaveBeenCalled();
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
		}
	});
});
