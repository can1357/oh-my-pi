import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { resolveModelServiceTier, type ServiceTier, serviceTierFamily } from "@oh-my-pi/pi-ai/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { realizesServiceTierSetting } from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

const row = {
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 4000,
};
const rows = [
	{ ...row, id: "gemini-both", name: "Both tiers", serviceTiers: ["flex", "priority"] },
	{ ...row, id: "gemini-flex", name: "Flex only", serviceTiers: ["flex"] },
	{ ...row, id: "gemini-none", name: "No tiers" },
];
const provider = { baseUrl: "https://gateway.example", apiKey: "gateway-key", api: "google-generative-ai" as const };

describe("service tiers listed by custom Gemini API models", () => {
	let dir: TempDir;
	let authStorage: AuthStorage;
	let registry: ModelRegistry;

	beforeEach(async () => {
		dir = TempDir.createSync("@custom-provider-tiers-");
		authStorage = await AuthStorage.create(":memory:");
		const modelsPath = path.join(dir.path(), "models.yml");
		await Bun.write(
			modelsPath,
			Bun.YAML.stringify({
				providers: {
					configured: { ...provider, models: rows },
					dynamic: { modelOverrides: { "gemini-overridden": { serviceTiers: ["flex"] } } },
				},
			}),
		);
		registry = new ModelRegistry(authStorage, modelsPath);
		registry.registerProvider("static", { ...provider, models: rows });
		registry.registerProvider("dynamic", {
			...provider,
			fetchDynamicModels: async () => [...rows, { ...row, id: "gemini-overridden", name: "Overridden" }],
		});
		await registry.refreshRuntimeProviders("online");
	});

	afterEach(async () => {
		authStorage.close();
		await dir.remove();
	});

	const find = (source: string, id: string) => {
		const model = registry.find(source, id);
		if (!model) throw new Error(`${source}/${id} was not registered`);
		return model;
	};

	const sentTier = async (source: string, id: string, google: ServiceTier | undefined) => {
		const model = find(source, id);
		let body: { serviceTier?: string } | undefined;
		const fetch: FetchImpl = async (_input, init) => {
			body = JSON.parse(String(init?.body));
			const event = {
				candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
				usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
			};
			return new Response(`data: ${JSON.stringify(event)}\n\n`, {
				headers: { "Content-Type": "text/event-stream" },
			});
		};
		const result = await streamSimple(
			model,
			{ messages: [{ role: "user", content: "Reply OK.", timestamp: 0 }] },
			{ apiKey: "gateway-key", fetch, serviceTier: resolveModelServiceTier({ google, openai: "scale" }, model) },
		).result();
		expect(result.stopReason).toBe("stop");
		if (!body) throw new Error("no request was sent");
		return body.serviceTier;
	};

	it.each(["configured", "static", "dynamic"])("sends only the tiers a %s model lists", async source => {
		expect(await sentTier(source, "gemini-both", "priority")).toBe("priority");
		expect(await sentTier(source, "gemini-both", "flex")).toBe("flex");
		expect(await sentTier(source, "gemini-both", undefined)).toBeUndefined();
		expect(await sentTier(source, "gemini-flex", "flex")).toBe("flex");
		expect(await sentTier(source, "gemini-flex", "priority")).toBeUndefined();
		expect(await sentTier(source, "gemini-none", "priority")).toBeUndefined();
	});

	it("sends the tiers a models.yml override lists for an extension model", async () => {
		expect(await sentTier("dynamic", "gemini-overridden", "flex")).toBe("flex");
		expect(await sentTier("dynamic", "gemini-overridden", "priority")).toBeUndefined();
	});

	it.each([
		["gemini-both", "google", true, true],
		["gemini-flex", "google", false, true],
		["gemini-none", undefined, false, false],
	] as const)("offers /fast and /slow on %s only for the tiers it lists", (id, family, fast, slow) => {
		const model = find("dynamic", id);
		expect(serviceTierFamily(model)).toBe(family);
		expect(realizesServiceTierSetting("priority", model)).toBe(fast);
		expect(realizesServiceTierSetting("flex", model)).toBe(slow);
	});
});
