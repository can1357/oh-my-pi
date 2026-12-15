/**
 * A gateway that front-ends one vendor lists its models under prefixed ids
 * (`<provider>/<model>`) while the `models.yml` row naming the same model is usually
 * written bare. Folding the two is opt-in, and it must never move the id that goes on
 * the wire: the row keeps the gateway's name as `requestModelId` for the request and the
 * seed's id for everything local (selection, overrides, cached metadata).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resolveWireModelId } from "@oh-my-pi/pi-catalog/model-thinking";
import { ProviderDiscoverySchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const BASE = "https://gw.test";

describe("configured provider discovery", () => {
	let tempDir: string;
	let modelsPath: string;
	let cacheDbPath: string;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = path.join(os.tmpdir(), `omp-cfg-discovery-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsPath = path.join(tempDir, "models.json");
		cacheDbPath = path.join(tempDir, "models.db");
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
	});

	afterEach(() => {
		resetSettingsForTest();
		authStorage.close();
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	function writeProviders(providers: Record<string, unknown>): void {
		fs.writeFileSync(modelsPath, JSON.stringify({ providers }));
	}

	/** `/v1/models` responder; every other host answers empty so implicit probes stay quiet. */
	function gateway(data: unknown[]): FetchImpl {
		return (async (input: string | URL | Request) => {
			const url = String(input);
			if (!url.startsWith(BASE)) return Response.json({ data: [] });
			return Response.json({ data });
		}) as FetchImpl;
	}

	function registry(fetch: FetchImpl): ModelRegistry {
		return new ModelRegistry(authStorage, modelsPath, { fetch, cacheDbPath });
	}

	const seed = {
		id: "flash",
		name: "Flash",
		reasoning: true,
		input: ["text", "image"],
		contextWindow: 1_032_192,
		maxTokens: 128_000,
	};

	function provider(discovery: Record<string, unknown>, models: unknown[] = [seed]) {
		return {
			gw: {
				api: "openai-completions",
				baseUrl: BASE,
				apiKey: "none",
				auth: "none",
				discovery: { type: "openai-models-list", ...discovery },
				models,
			},
		};
	}

	test("the fold is only accepted where discovery reads /v1/models rows", () => {
		expect(ProviderDiscoverySchema.allows({ type: "openai-models-list", mergeProviderPrefix: true })).toBe(true);
		expect(ProviderDiscoverySchema.allows({ type: "lm-studio", mergeProviderPrefix: true })).toBe(true);
		// Ollama and llama.cpp read their own native listings; LiteLLM has its own path.
		expect(ProviderDiscoverySchema.allows({ type: "ollama", mergeProviderPrefix: true })).toBe(false);
		expect(ProviderDiscoverySchema.allows({ type: "litellm", mergeProviderPrefix: true })).toBe(false);
	});

	test("without the opt-in a prefixed row keeps its own id, on the wire and locally", async () => {
		writeProviders(provider({}));
		const reg = registry(gateway([{ id: "gw/flash" }]));
		await reg.refresh("online-if-uncached");

		// The gateway's name is the only routable one, so nothing about it may be rewritten.
		const discovered = reg.find("gw", "gw/flash");
		expect(discovered).toBeDefined();
		expect(discovered?.requestModelId).toBeUndefined();
		// The seed stays as declared; the two coexist, as before this change.
		expect(reg.find("gw", "flash")?.contextWindow).toBe(1_032_192);
	});

	test("the opt-in folds the row onto its seed and keeps the prefixed name for the request", async () => {
		writeProviders(provider({ mergeProviderPrefix: true }));
		const reg = registry(gateway([{ id: "gw/flash" }]));
		await reg.refresh("online-if-uncached");

		const model = reg.find("gw", "flash");
		expect(model).toBeDefined();
		// The request carries the gateway's id; the local entry is the seed.
		expect(model?.requestModelId).toBe("gw/flash");
		expect(model?.contextWindow).toBe(1_032_192);
		expect(model?.input).toEqual(["text", "image"]);
		// What the transport serializes as `model:` is the gateway's name, not the local id.
		expect(model && resolveWireModelId(model, undefined)).toBe("gw/flash");
		// No duplicate under the prefixed id, and no double prefix.
		expect(reg.find("gw", "gw/flash")).toBeUndefined();
		expect(reg.find("gw", "gw/gw/flash")).toBeUndefined();
	});

	test("the opt-in leaves a row whose seed the provider never declared alone", async () => {
		writeProviders(provider({ mergeProviderPrefix: true }));
		const reg = registry(gateway([{ id: "gw/other" }]));
		await reg.refresh("online-if-uncached");

		const model = reg.find("gw", "gw/other");
		expect(model).toBeDefined();
		expect(model?.requestModelId).toBeUndefined();
		expect(reg.find("gw", "other")).toBeUndefined();
	});
});
