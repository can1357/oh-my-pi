import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { xiaomiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { jsonFetch, listFetch, spec } from "./helpers/ucatalog2";

const TP_KEY = "tp-ci1p8t1w4e1sbxgyc8v65tnrjbzro287igmvyf25van9mt76";
const MIMO_V26_IDS = ["mimo-v2.6-flash", "mimo-v2.6-pro", "mimo-v2.6-pro-ultraspeed"];
const MIMO_V26_CONTRACT = {
	contextWindow: 1_048_576,
	maxTokens: 131_072,
	reasoning: true,
	thinking: { mode: "effort", efforts: ["minimal", "low", "medium", "high"] },
	input: ["text", "image"],
};
const regionUrl = (region: string) => `https://token-plan-${region}.xiaomimimo.com/v1`;

describe("Xiaomi Token Plan provider", () => {
	it.each(["sgp", "ams", "cn"])(
		"registers xiaomi-token-plan-%s and logs in after the MiMo V2.5 retirement, storing that provider key",
		async region => {
			const provider = `xiaomi-token-plan-${region}`;
			expect(getOAuthProviders().some(entry => entry.id === provider)).toBe(true);
			const { fetch, calls } = jsonFetch((_url, init) =>
				JSON.parse(String(init?.body)).model === "mimo-v2.6-flash"
					? {}
					: Response.json({ error: { code: "400", message: "Unsupported model mimo-v2.5" } }, { status: 400 }),
			);
			const store = new SqliteAuthCredentialStore(new Database(":memory:"));
			const storage = new AuthStorage(store);
			let authUrl = "";
			try {
				await storage.credentials.reload();
				await storage.oauth.login(provider, {
					onAuth: info => (authUrl = info.url),
					onPrompt: async () => TP_KEY,
					fetch,
				});
				expect(calls.map(call => call.url)).toEqual([`${regionUrl(region)}/chat/completions`]);
				expect(authUrl).toBe("https://platform.xiaomimimo.com/console/plan-manage");
				expect(store.getApiKey(provider)).toBe(TP_KEY);
				expect(store.getApiKey("xiaomi")).toBeNull();
			} finally {
				store.close();
			}
		},
	);

	it("enriches bare MiMo V2.6 discovery rows and bundles every curated V2.6 model", async () => {
		const { fetch } = listFetch(MIMO_V26_IDS.map(id => ({ id, owned_by: "xiaomi" })));
		const opts = xiaomiModelManagerOptions({
			apiKey: TP_KEY,
			providerId: "xiaomi-token-plan-cn",
			tokenPlanRegion: "cn",
			fetch,
		});
		const models = (await opts.fetchDynamicModels?.()) ?? [];

		expect(opts.providerId).toBe("xiaomi-token-plan-cn");
		expect(models.map(model => model.id)).toEqual(MIMO_V26_IDS);
		for (const discovered of models) {
			expect(buildModel(discovered)).toMatchObject({
				...MIMO_V26_CONTRACT,
				baseUrl: regionUrl("cn"),
				compat: { requiresReasoningContentForToolCalls: true },
			});
		}
		const bundled = getBundledModels("xiaomi-token-plan-cn");
		for (const id of MIMO_V26_IDS) expect(bundled.find(model => model.id === id)).toMatchObject(MIMO_V26_CONTRACT);
	});

	it("replays MiMo reasoning_content on Token Plan tool-call turns", () => {
		const model = buildModel(
			spec("openai-completions", "xiaomi-token-plan-sgp", "mimo-v2.5-pro", {
				baseUrl: regionUrl("sgp"),
				reasoning: true,
			}),
		) as Model<"openai-completions">;
		const reasoning = "I need to inspect the file before answering.";
		const message: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: reasoning, thinkingSignature: "reasoning_content" },
				{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "README.md" } },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1_700_000_000_000,
		};
		expect(model.compat).toMatchObject({
			thinkingFormat: "zai",
			requiresReasoningContentForToolCalls: true,
			allowsSyntheticReasoningContentForToolCalls: false,
		});
		const assistant = convertMessages(model, { messages: [message] }, model.compat).find(m => m.role === "assistant");
		expect(assistant).toMatchObject({ reasoning_content: reasoning });
	});
});

describe("Xiaomi MiMo standard provider discovery", () => {
	it("uses the standard host for sk- keys and filters ASR/TTS-only models", async () => {
		const { fetch, calls } = listFetch([
			{ id: "mimo-v2.6-asr" },
			{ id: "mimo-v2.6-tts" },
			{ id: "mimo-v2.6-flash", name: "MiMo-V2.6-Flash" },
		]);
		const models = await xiaomiModelManagerOptions({ apiKey: "sk-test-key", fetch }).fetchDynamicModels?.();
		expect(calls[0]?.url).toContain("api.xiaomimimo.com");
		expect(calls[0]?.url).not.toContain("token-plan-sgp.xiaomimimo.com");
		expect(models?.map(model => model.id)).toEqual(["mimo-v2.6-flash"]);
		expect(getBundledModels("xiaomi").map(model => model.id)).not.toContain("mimo-v2.5-asr");
	});
});

describe("Xiaomi MiMo TTS seed", () => {
	it("builds the TTS row on the openai-chat-audio runner", () => {
		const spec = seedModels("xiaomi").find(model => model.id === "mimo-v2.5-tts");
		if (!spec) throw new Error("mimo-v2.5-tts seed missing");
		expect(spec).toMatchObject({ api: "openai-chat-audio", baseUrl: "https://api.xiaomimimo.com/v1" });
		const model = buildModel(spec);
		expect(model.kind).toBe("tts");
		expect(model.input).toEqual(["text"]);
	});
});
