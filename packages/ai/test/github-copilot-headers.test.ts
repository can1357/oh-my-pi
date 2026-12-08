import { afterEach, describe, expect, it } from "bun:test";
import {
	buildCopilotDynamicHeaders,
	clearCopilotIntegrationCache,
	getCachedCopilotIntegrationId,
	getCopilotIntegrationCacheKey,
	getCopilotInitiatorOverride,
	getCopilotPremiumMultiplier,
	hasCopilotVisionInput,
	inferCopilotInitiator,
	rememberCopilotWorkingIntegrationId,
	resolveCopilotIntegrationIdOverride,
	resolveCopilotRequestIdentity,
	wrapFetchForCopilotFallback,
} from "@oh-my-pi/pi-ai/providers/github-copilot-headers";
import type { Message } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { COPILOT_CHAT_INTEGRATION_ID as CHAT } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { captureFetch, jsonResponse } from "./helpers/tai10-copilot";

const CLI = "copilot-developer-cli";

afterEach(() => clearCopilotIntegrationCache());

describe("inferCopilotInitiator", () => {
	it.each([
		["no messages", [], "user"],
		[
			"assistant last",
			[
				{ role: "user", content: "hi" },
				{ role: "assistant", content: [] },
			],
			"agent",
		],
		["toolResult last", [{ role: "toolResult", content: [{ type: "text", text: "output" }] }], "agent"],
		["any other non-user role", [{ role: "tool", tool_call_id: "call_abc123", content: "tool output" }], "agent"],
		["user text", [{ role: "user", content: "what time is it?" }], "user"],
		["user text blocks", [{ role: "user", content: [{ type: "text", text: "explain" }] }], "user"],
		[
			"user ending in a tool_result block",
			[{ role: "user", content: [{ type: "tool_result", content: "done" }] }],
			"agent",
		],
		["agent attribution over user role", [{ role: "user", content: "reminder", attribution: "agent" }], "agent"],
		["user attribution over developer role", [{ role: "developer", content: "note", attribution: "user" }], "user"],
	] as const)("%s → %s", (_name, messages, expected) => {
		expect(inferCopilotInitiator([...messages])).toBe(expected);
	});
});

describe("getCopilotInitiatorOverride", () => {
	it("returns the last valid case-insensitive initiator value, ignoring invalid ones", () => {
		expect(getCopilotInitiatorOverride(undefined)).toBeUndefined();
		expect(getCopilotInitiatorOverride({})).toBeUndefined();
		expect(getCopilotInitiatorOverride({ "X-Initiator": "system" })).toBeUndefined();
		const headers = {
			"x-initiator": "agent",
			"X-Initiator": "user",
			"X-INITIATOR": "invalid",
			"x-InItIaToR": "agent",
		};
		expect(getCopilotInitiatorOverride(headers)).toBe("agent");
	});
});

describe("hasCopilotVisionInput", () => {
	const image = { type: "image", data: "abc123", mimeType: "image/png" } as const;
	const text = { type: "text", text: "describe this" } as const;
	it.each([
		["plain user text", [{ role: "user", content: "hello", timestamp: 0 }], false],
		["user text blocks", [{ role: "user", content: [text], timestamp: 0 }], false],
		["user image", [{ role: "user", content: [text, image], timestamp: 0 }], true],
		[
			"toolResult image",
			[
				{
					role: "toolResult",
					toolCallId: "tc_1",
					toolName: "screenshot",
					content: [image],
					isError: false,
					timestamp: 0,
				},
			],
			true,
		],
	] as const)("%s → %p", (_name, messages, expected) => {
		expect(hasCopilotVisionInput(messages as unknown as Message[])).toBe(expected);
	});
});

describe("buildCopilotDynamicHeaders", () => {
	it("uses Copilot CLI identity for user-initiated requests", () => {
		const { headers, premiumRequests } = buildCopilotDynamicHeaders({
			messages: [],
			hasImages: false,
			premiumMultiplier: 0.33,
		});
		expect(headers).toEqual({
			"User-Agent": "copilot/1.0.82",
			"Editor-Version": "copilot/1.0.82",
			"Copilot-Integration-Id": "copilot-chat",
			"Copilot-Harness-Id": "copilot-sdk",
			"Openai-Intent": "conversation-agent",
			"X-Initiator": "user",
			"X-Interaction-Type": "conversation-user",
		});
		expect(premiumRequests).toBe(0.33);
	});

	it("charges included (0x) models only on paid tiers; free, unknown, and missing tiers count 1x", () => {
		expect(getCopilotPremiumMultiplier(undefined, "paid")).toBe(1);
		expect(getCopilotPremiumMultiplier(undefined, "free")).toBe(1);
		for (const [planTier, expected] of [
			["paid", 0],
			["free", 1],
			[undefined, 1],
			["enterprise", 1],
		] as const) {
			expect(
				buildCopilotDynamicHeaders({ messages: [], hasImages: false, premiumMultiplier: 0, planTier })
					.premiumRequests,
			).toBe(expected);
		}
	});

	it("infers agent initiation with bundled model headers and charges agent turns nothing", () => {
		const { headers, premiumRequests } = buildCopilotDynamicHeaders({
			messages: [{ role: "tool", tool_call_id: "call_abc123", content: "done" }],
			hasImages: false,
			premiumMultiplier: 3,
			headers: getBundledModel("github-copilot", "gpt-4o").headers,
		});
		expect(headers["X-Initiator"]).toBe("agent");
		expect(headers["X-Interaction-Type"]).toBe("conversation-agent");
		expect(premiumRequests).toBe(0);
	});

	it("preserves an explicit initiator override over the inferred value", () => {
		const { headers, premiumRequests } = buildCopilotDynamicHeaders({
			messages: [{ role: "user", content: "Provide a compaction summary." }],
			hasImages: false,
			premiumMultiplier: 3,
			initiatorOverride: "agent",
		});
		expect(headers["X-Initiator"]).toBe("agent");
		expect(headers["Openai-Intent"]).toBe("conversation-agent");
		expect(headers["X-Interaction-Type"]).toBe("conversation-agent");
		expect(premiumRequests).toBe(0);
	});

	it("sets Copilot-Vision-Request when hasImages is true", () => {
		const { headers, premiumRequests } = buildCopilotDynamicHeaders({
			messages: [],
			hasImages: true,
			premiumMultiplier: 3,
		});
		expect(headers["X-Initiator"]).toBe("user");
		expect(headers["X-Interaction-Type"]).toBe("conversation-user");
		expect(headers["Copilot-Vision-Request"]).toBe("true");
		expect(premiumRequests).toBe(3);
	});

	it.each([
		["explicit id, even on Enterprise", { integrationId: "copilot-chat", enterpriseUrl: "ghe.example.com" }, CHAT],
		["Enterprise default", { enterpriseUrl: "ghe.example.com" }, CLI],
		["blank explicit id", { integrationId: "" }, CHAT],
		["header-injection explicit id", { integrationId: "chat\r\nX-Injected: 1" }, CHAT],
		["cached shape over default", { cachedIntegrationId: CLI }, CLI],
		["explicit over cached", { integrationId: "vscode-chat", cachedIntegrationId: CLI }, "vscode-chat"],
		["invalid cached shape", { cachedIntegrationId: "bad\r\nid" }, CHAT],
		[
			"learned chat over Enterprise CLI default",
			{ enterpriseUrl: "ghe.example.com", cachedIntegrationId: CHAT },
			CHAT,
		],
	] as const)("integration identity: %s → %s", (_name, params, expected) => {
		expect(
			buildCopilotDynamicHeaders({ messages: [], hasImages: false, ...params }).headers["Copilot-Integration-Id"],
		).toBe(expected);
	});
});

describe("integration id resolution", () => {
	it.each([
		[undefined, undefined],
		["  vscode-chat  ", "vscode-chat"],
		["", undefined],
		["   ", undefined],
		["chat\r\nX-Injected: 1", undefined],
	])("COPILOT_INTEGRATION_ID=%p → %p", (value, expected) => {
		expect(resolveCopilotIntegrationIdOverride(value === undefined ? {} : { COPILOT_INTEGRATION_ID: value })).toBe(
			expected,
		);
	});

	it.each([
		[
			"explicit over headers and env",
			{ "Copilot-Integration-Id": CHAT },
			"vscode-chat",
			{ COPILOT_INTEGRATION_ID: "other-chat" },
			"vscode-chat",
		],
		[
			"case-insensitive headers over env",
			{ "copilot-integration-id": CHAT },
			undefined,
			{ COPILOT_INTEGRATION_ID: "other-chat" },
			CHAT,
		],
		["env fallback", undefined, undefined, { COPILOT_INTEGRATION_ID: CHAT }, CHAT],
		["nothing set", undefined, undefined, {}, undefined],
		["injected header", { "Copilot-Integration-Id": "a\r\nb" }, undefined, {}, undefined],
		["injected explicit", undefined, "a\r\nb", {}, undefined],
	] as const)("resolveCopilotRequestIdentity: %s", (_name, headers, explicit, env, expected) => {
		expect(resolveCopilotRequestIdentity(headers, explicit, env)).toBe(expected);
	});
});

describe("copilot working integration cache", () => {
	it("keys credentials by bearer hash with routing inputs, never raw bytes", () => {
		const personal = getCopilotIntegrationCacheKey("ghu_personal_token")!;
		expect(getCopilotIntegrationCacheKey("ghu_personal_token")).toBe(personal);
		expect(personal).not.toContain("ghu_personal_token");
		expect(getCopilotIntegrationCacheKey("ghu_other_token")).not.toBe(personal);
		const enterprise = JSON.stringify({ token: "ghu_personal_token", enterpriseUrl: "ghe.example.com" });
		expect(getCopilotIntegrationCacheKey(enterprise)).not.toBe(personal);
		expect(getCopilotIntegrationCacheKey(undefined)).toBeUndefined();
		expect(getCopilotIntegrationCacheKey("   ")).toBeUndefined();
	});

	it("isolates the same token across effective hosts", () => {
		const hostA = getCopilotIntegrationCacheKey("ghu_shared", "https://proxy-a.example")!;
		const hostB = getCopilotIntegrationCacheKey("ghu_shared", "https://proxy-b.example")!;
		expect(hostA).not.toBe(hostB);
		expect(getCopilotIntegrationCacheKey("ghu_shared", "https://proxy-a.example/")).toBe(hostA);
		rememberCopilotWorkingIntegrationId(hostA, CLI);
		expect(getCachedCopilotIntegrationId(hostA)).toBe(CLI);
		expect(getCachedCopilotIntegrationId(hostB)).toBeUndefined();
	});

	it("remembers and clears the working shape per credential, rejecting invalid ids", () => {
		const key = getCopilotIntegrationCacheKey("ghu_cache_roundtrip")!;
		expect(getCachedCopilotIntegrationId(key)).toBeUndefined();
		rememberCopilotWorkingIntegrationId(key, CLI);
		rememberCopilotWorkingIntegrationId(key, "not an id\r\ninjected");
		expect(getCachedCopilotIntegrationId(key)).toBe(CLI);
		clearCopilotIntegrationCache(key);
		expect(getCachedCopilotIntegrationId(key)).toBeUndefined();
	});
});

describe("wrapFetchForCopilotFallback", () => {
	const chatUrl = "https://api.githubcopilot.com/chat/completions";
	const status = (code: number) => new Response("{}", { status: code });
	const idOf = (headers: Headers) => headers.get("Copilot-Integration-Id");
	interface Opts {
		enabled?: boolean;
		integrationId?: string;
		cacheKey?: string;
		snapshot?: string | null;
		cached?: string;
	}

	/** Base fetch answering by outgoing identity, by call order (last repeats), or via a callback. */
	function setup(script: Record<string, number> | number[] | ((call: number) => Response), opts: Opts = {}) {
		if (opts.cacheKey && opts.cached) rememberCopilotWorkingIntegrationId(opts.cacheKey, opts.cached);
		const { fetch, requests } = captureFetch((request, call) => {
			if (typeof script === "function") return script(call);
			return status(
				Array.isArray(script) ? script[Math.min(call, script.length) - 1] : script[idOf(request.headers)!],
			);
		});
		const wrapped = wrapFetchForCopilotFallback(
			fetch,
			opts.enabled ?? true,
			opts.integrationId,
			opts.cacheKey,
			opts.snapshot,
		);
		return {
			send: (id: string = CHAT, init?: RequestInit) =>
				wrapped(chatUrl, { ...init, headers: { Authorization: "Bearer ghu_test", "Copilot-Integration-Id": id } }),
			ids: () => requests.map(request => idOf(request.headers)),
			requests,
		};
	}

	it.each<[string, () => Response, Opts, string]>([
		["non-denial responses", () => status(200), {}, CHAT],
		["when disabled", () => status(403), { enabled: false }, CHAT],
		["403s without the default chat identity", () => status(403), {}, CLI],
		[
			"400s other than model_not_supported",
			() => jsonResponse(400, { error: { code: "invalid_request_error" } }),
			{},
			CHAT,
		],
		[
			"a resolved explicit identity, never caching it",
			() => status(403),
			{ integrationId: "vscode-chat", cacheKey: "pinned" },
			CHAT,
		],
		["an uncached CLI denial", () => status(403), { cacheKey: "uncached-cli" }, CLI],
		// `null` pins "cache was empty at build": a learned CLI must not trigger a reverse retry.
		[
			"a CLI denial under a null build-time snapshot",
			() => status(403),
			{ cacheKey: "null-snapshot", snapshot: null, cached: CLI },
			CLI,
		],
	])("passes through untouched: %s", async (_name, make, opts, id) => {
		const response = make();
		const { send, requests } = setup(() => response, opts);
		expect(await send(id)).toBe(response);
		expect(requests).toHaveLength(1);
		expect(response.bodyUsed).toBe(false);
		expect(getCachedCopilotIntegrationId(opts.cacheKey)).toBe(opts.cached);
	});

	it("passes Request inputs through without retrying", async () => {
		const denied = status(403);
		const { fetch, requests } = captureFetch(() => denied);
		const request = new Request(chatUrl, { method: "POST", headers: { "Copilot-Integration-Id": CHAT }, body: "{}" });
		expect(await wrapFetchForCopilotFallback(fetch, true)(request)).toBe(denied);
		expect(requests).toHaveLength(1);
		expect(denied.bodyUsed).toBe(false);
	});

	it.each([
		["403", () => status(403)],
		["400 model_not_supported", () => jsonResponse(400, { error: { code: "model_not_supported" } })],
	])("retries a chat-default %s once as the CLI, preserving the request, and remembers CLI", async (_name, deny) => {
		const first = deny();
		const { send, ids, requests } = setup(call => (call === 1 ? first : status(200)), { cacheKey: "forward" });
		const body = JSON.stringify({ model: "gpt-4o" });
		expect((await send(CHAT, { method: "POST", body })).status).toBe(200);
		expect(first.bodyUsed).toBe(true);
		expect(ids()).toEqual([CHAT, CLI]);
		const retry = requests[1];
		expect(retry.init?.method).toBe("POST");
		expect(retry.init?.body).toBe(body);
		expect(retry.headers.get("Authorization")).toBe("Bearer ghu_test");
		expect(getCachedCopilotIntegrationId("forward")).toBe(CLI);
	});

	it.each([403, 401, 500])("returns a failed CLI retry (%d) and clears the cached shape", async code => {
		const { send, ids } = setup([403, code], { cacheKey: "forward-failed", cached: CHAT });
		expect((await send()).status).toBe(code);
		expect(ids()).toEqual([CHAT, CLI]);
		expect(getCachedCopilotIntegrationId("forward-failed")).toBeUndefined();
	});

	it("retries a stale cached CLI as chat and relearns, even when a sibling relearns mid-flight", async () => {
		const { send, ids } = setup({ [CLI]: 403, [CHAT]: 200 }, { cacheKey: "reverse", cached: CLI });
		// The wrapper snapshots the cached CLI synchronously on invocation.
		const pending = send(CLI);
		rememberCopilotWorkingIntegrationId("reverse", CHAT);
		expect((await pending).status).toBe(200);
		expect(ids()).toEqual([CLI, CHAT]);
		expect(getCachedCopilotIntegrationId("reverse")).toBe(CHAT);
	});

	it("honors build-time provenance over a sibling's relearn before dispatch", async () => {
		const { send, ids } = setup({ [CLI]: 403, [CHAT]: 200 }, { cacheKey: "provenance", cached: CHAT, snapshot: CLI });
		expect((await send(CLI)).status).toBe(200);
		expect(ids()).toEqual([CLI, CHAT]);
		expect(getCachedCopilotIntegrationId("provenance")).toBe(CHAT);
	});

	it("clears a cached CLI both sides deny", async () => {
		const { send, ids } = setup([403], { cacheKey: "reverse-denied", cached: CLI });
		expect((await send(CLI)).status).toBe(403);
		expect(ids()).toEqual([CLI, CHAT]);
		expect(getCachedCopilotIntegrationId("reverse-denied")).toBeUndefined();
	});

	it("keeps reverse-retrying across transport resends that reuse the build-time snapshot", async () => {
		// Chat hits a transport-retryable 500 the transport resends with the original CLI headers;
		// the failed first attempt already invalidated the shared entry.
		rememberCopilotWorkingIntegrationId("reverse-resend", CLI);
		const { send, ids } = setup({ [CLI]: 403, [CHAT]: 500 }, { cacheKey: "reverse-resend", snapshot: CLI });
		expect((await send(CLI)).status).toBe(500);
		expect(getCachedCopilotIntegrationId("reverse-resend")).toBeUndefined();
		expect((await send(CLI)).status).toBe(500);
		expect(ids()).toEqual([CLI, CHAT, CLI, CHAT]);
		expect(getCachedCopilotIntegrationId("reverse-resend")).toBeUndefined();
	});
});
