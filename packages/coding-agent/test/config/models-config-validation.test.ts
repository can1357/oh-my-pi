import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { AXES } from "@oh-my-pi/pi-catalog/compat/axes";
import { OmpErrors } from "@oh-my-pi/omptype";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import {
	hasProviderRoutingSettings,
	ModelsConfigFile,
	type ProviderValidationConfig,
	skippedModelsConfigEntries,
	validateProviderConfiguration,
} from "@oh-my-pi/pi-coding-agent/config/models-config";
import { getModelsConfigSchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema-bundle";
import { type ModelsConfig, ModelsConfigSchema } from "@oh-my-pi/pi-coding-agent/config/models-config-schema";
import { TempDir } from "@oh-my-pi/pi-utils";

const baseUrl = "https://api.example.invalid/v1";
const providerWith = (provider: Record<string, unknown>) => ({
	providers: { p: { baseUrl, apiKey: "K", ...provider } },
});

function schemaErrors(config: unknown): string[] {
	const checked = ModelsConfigSchema(config);
	if (!(checked instanceof OmpErrors)) throw new Error(`expected ${JSON.stringify(config)} to be rejected`);
	return checked.map(error => `${error.path.join(".")}: ${error.problem}`);
}

describe("validateProviderConfiguration (models-config auth)", () => {
	test("requires apiKey for custom models unless auth is none or oauth", () => {
		const models = [{ id: "grok-4", api: "openai-completions" as const }];
		const accepted: ProviderValidationConfig[] = [
			{ baseUrl, auth: "oauth", models },
			{ baseUrl, auth: "none", models },
			{ baseUrl, auth: "apiKey", apiKey: "sk-test", models },
		];
		for (const config of accepted) validateProviderConfiguration("custom", config, "models-config");
		expect(() => validateProviderConfiguration("custom", { baseUrl, models }, "models-config")).toThrow(
			'Provider custom: "apiKey" is required when defining custom models unless auth is "none" or "oauth".',
		);
	});
});

describe("ModelsConfigSchema compat overrides", () => {
	const compatConfig = (api: string, at: "provider" | "model", compat: Record<string, unknown>) =>
		providerWith(at === "provider" ? { api, compat, models: [{ id: "m" }] } : { models: [{ id: "m", api, compat }] });

	test.each<[string, string, "provider" | "model"]>([
		["supportsThinkingBindingControls", "bedrock-converse-stream", "model"],
		["statefulResponses", "openai-responses", "provider"],
		["supportsConfigurationUpdate", "openai-responses", "provider"],
		["supportsObfuscationOptOut", "openai-responses", "provider"],
		["stripImageInput", "openai-completions", "model"],
		["neutralizeDeepseekSpecialTokens", "openai-completions", "model"],
		["encryptedReasoningTrace", "openai-completions", "model"],
	])("rejects a non-boolean %s instead of passing the typo through", (key, api, at) => {
		const where = at === "provider" ? "providers.p.compat" : "providers.p.models.0.compat";
		expect(schemaErrors(compatConfig(api, at, { [key]: "no" }))).toEqual([
			expect.stringMatching(new RegExp(`^${where.replaceAll(".", "\\.")}\\.${key}: must be boolean`)),
		]);
	});
});

describe("ModelsConfigSchema model fields", () => {
	test("accepts the native SubQ judgment API", () => {
		const config = providerWith({
			api: "subq-systemone",
			models: [{ id: "subq-snap-latest", kind: "judge" }],
		});
		expect(ModelsConfigSchema(config)).not.toBeInstanceOf(OmpErrors);
	});

	test("accepts the cl100k tokenizer and rejects an unknown one", () => {
		const config = (tokenizer: string) =>
			providerWith({ models: [{ id: "legacy-gpt-4", api: "openai-completions", tokenizer }] });
		expect(ModelsConfigSchema(config("cl100k"))).not.toBeInstanceOf(OmpErrors);
		expect(getModelsConfigSchema()(config("cl100k"))).not.toBeInstanceOf(OmpErrors);
		expect(ModelsConfigSchema(config("cl200k"))).toBeInstanceOf(OmpErrors);
	});

	test("checks snapcompactShape variants and frame-size bounds in models and modelOverrides", () => {
		const config = (snapcompactShape: unknown) =>
			providerWith({
				models: [{ id: "gemini-3.5-flash", api: "google-generative-ai", snapcompactShape }],
				modelOverrides: { "gemini-3.5-pro": { snapcompactShape } },
			});
		expect(ModelsConfigSchema(config({ variant: "11on16-bw" }))).not.toBeInstanceOf(OmpErrors);
		for (const frameSize of [64, 1932, 2576]) {
			expect(ModelsConfigSchema(config({ variant: "11on16-bw", frameSize }))).not.toBeInstanceOf(OmpErrors);
		}
		const rejected = [63, 2577, 1932.5].map(frameSize => ({ variant: "11on16-bw", frameSize }));
		for (const shape of [{ variant: "11on16" }, ...rejected]) {
			const checked = ModelsConfigSchema(config(shape));
			if (!(checked instanceof OmpErrors)) throw new Error(`expected ${JSON.stringify(shape)} to be rejected`);
			expect(new Set(checked.map(error => error.path.slice(0, 4).join(".")))).toEqual(
				new Set(["providers.p.models.0", "providers.p.modelOverrides.gemini-3.5-pro"]),
			);
		}
	});
});

describe("model kind must match its api", () => {
	type Models = ProviderValidationConfig["models"];
	const validate = (config: Omit<ProviderValidationConfig, "baseUrl">) => () =>
		validateProviderConfiguration("gateway", { baseUrl, apiKey: "key", ...config }, "models-config");

	test("accepts kinds an api serves, including image on chat transports that generate images, and rejects others", () => {
		const accepted: [string, string, string][] = [
			["img", "openai-images", "image"],
			["gpt-image-2", "openai-responses", "image"],
			["gemini-3-pro-image", "google-generative-ai", "image"],
			["qwen-small", "openai-completions", "tiny"],
		];
		for (const [id, api, kind] of accepted) validate({ models: [{ id, api, kind }] as Models })();
		const rejected: [string, string, string][] = [
			["openai-completions", "image", ', which serves kind "chat"'],
			["openai-images", "chat", ', which serves kind "image"'],
			["openai-responses", "tts", ""],
		];
		for (const [api, kind, serves] of rejected) {
			expect(validate({ models: [{ id: "m", api, kind }] as Models })).toThrow(
				`model m: kind "${kind}" does not match api "${api}"${serves}`,
			);
		}
		// Multi-kind local-inference accepts any kind.
		const whisper = { id: "whisper", api: "local-inference" as const, kind: "stt" as const };
		validateProviderConfiguration("local-rt", { baseUrl, apiKey: "key", models: [whisper] }, "runtime-register");
	});

	test("the schema rejects kind search, which no models.yml api serves", () => {
		const checked = ModelsConfigSchema(
			providerWith({ api: "openai-completions", models: [{ id: "s", kind: "search" }] }),
		);
		if (!(checked instanceof OmpErrors)) throw new Error("expected the schema to reject kind search");
		expect(checked.summary).toContain("providers.p.models[0].kind");
		expect(checked.summary).toContain('(was "search")');
	});

	test("checks an override kind against an api the file names, else leaves it to the resolved api", () => {
		const provider = { api: "openai-responses" as const, models: [{ id: "gpt-image-2" }] };
		expect(validate({ ...provider, modelOverrides: { "gpt-image-2": { kind: "tts" } } })).toThrow(
			/modelOverrides\.gpt-image-2: kind "tts" does not match api "openai-responses"/,
		);
		expect(validate({ models: [], modelOverrides: { x: { kind: "tts", api: "openai-images" } } })).toThrow(
			/modelOverrides\.x: kind "tts" does not match api "openai-images"/,
		);
		validate({ ...provider, modelOverrides: { "gpt-image-2": { kind: "image", api: "openai-images" } } })();
		// An exact key's kind is checked against the api a matching wildcard key layers under it.
		validate({
			...provider,
			modelOverrides: { "gpt-image-*": { api: "openai-speech" }, "gpt-image-2": { kind: "tts" } },
		})();
		expect(
			validate({
				...provider,
				modelOverrides: { "gpt-image-*": { api: "openai-speech" }, "gpt-image-2": { kind: "embedding" } },
			}),
		).toThrow(/modelOverrides\.gpt-image-2: kind "embedding" does not match api "openai-speech"/);
		// A built-in provider names no api in the file.
		validateProviderConfiguration(
			"openrouter",
			{ models: [], modelOverrides: { "black-forest-labs/flux.2-flex": { kind: "image" } } },
			"models-config",
		);
		// A discovered row can get a runner api (here `openai-embeddings`), not the provider's chat api.
		validate({
			api: "openai-completions",
			discovery: { type: "openai-models-list" },
			models: [],
			modelOverrides: { "embed-x": { kind: "embedding" } },
		})();
	});
});

describe("models.yml input modality the catalog cannot express (#16342)", () => {
	const catalogModalities = (AXES["input-modalities"].values ?? []).filter(
		(value): value is string => typeof value === "string",
	);
	const unsupportedModel = { id: "some/3d-capable-model", input: [...catalogModalities, "3d"] };
	const firstInput = (result: { value?: ModelsConfig }) => result.value?.providers?.openrouter?.models?.[0]?.input;
	const modelsJson = (...models: { id: string; input: unknown[] }[]) =>
		JSON.stringify({ providers: { openrouter: { baseUrl, apiKey: "sk-test", api: "openai-completions", models } } });

	function writeModelsFile(...models: { id: string; input: unknown[] }[]): string {
		const file = path.join(TempDir.createSync("models-config-input-").path(), "models.yml");
		fs.writeFileSync(file, modelsJson(...models));
		return file;
	}

	test("an unsupported modality is dropped with a warning naming it and the vocabulary, kept on the cached result", () => {
		const config = ModelsConfigFile.relocate(writeModelsFile(unsupportedModel));
		const result = config.tryLoad();
		if (result.status !== "ok") throw new Error("expected the file to load");
		expect(firstInput(result)).toEqual(catalogModalities);
		const [warning] = result.warnings;
		const parts = ['provider "openrouter"', `model "${unsupportedModel.id}"`, 'modality "3d"', ...catalogModalities];
		for (const part of parts) expect(warning).toContain(part);
		// The process-wide handle returns its cached result, findings included.
		expect(config.tryLoad()).toBe(result);
	});

	test("a malformed entry stays a schema error whose dropped-modality warning does not outlive it", () => {
		const file = writeModelsFile({ id: "m", input: ["3d", 7] });
		const config = ModelsConfigFile.relocate(file);
		const failed = config.tryLoad();
		if (failed.status !== "error") throw new Error("expected the file to fail validation");
		expect(failed.error.message).toContain("7");
		expect("warnings" in failed).toBe(false);
		fs.writeFileSync(file, modelsJson({ id: "m", input: ["text"] }));
		config.invalidate();
		const result = config.tryLoad();
		if (result.status !== "ok") throw new Error("expected the file to load");
		expect(firstInput(result)).toEqual(["text"]);
		expect(result.warnings).toEqual([]);
	});

	test("a model whose only modality is unsupported keeps the catalog default", () => {
		const result = ModelsConfigFile.relocate(writeModelsFile({ id: "only-3d", input: ["3d"] })).tryLoad();
		if (result.status !== "ok") throw new Error("expected the file to load");
		expect(firstInput(result)).toBeUndefined();
	});

	test("the registry loads the model and reports the dropped modality once", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, writeModelsFile(unsupportedModel));
			// `omp models refresh` force-reparses; the constructor's warning must not be joined by a second copy.
			await registry.refresh("offline", { refreshCommandCredentials: true });
			expect(registry.getError()).toBeUndefined();
			const input: readonly string[] =
				registry.getAll().find(entry => entry.id === unsupportedModel.id)?.input ?? [];
			expect(input).toEqual(catalogModalities);
			const warnings = registry.drainConfigWarnings().filter(warning => warning.includes('modality "3d"'));
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(`model "${unsupportedModel.id}"`);
		} finally {
			authStorage.close();
		}
	});

	test("keeps an explicit input list when an override or a runtime registration rebuilds the model", async () => {
		const file = path.join(TempDir.createSync("models-config-input-rebuild-").path(), "models.yml");
		const proxy = { baseUrl, apiKey: "sk-test", api: "google-generative-ai" };
		const models = [{ id: "gemini-4-neon", input: ["text", "image"] }];
		const modelOverrides = { "gemini-4-neon": { name: "Renamed" } };
		fs.writeFileSync(
			file,
			JSON.stringify({
				providers: { renamed: { ...proxy, models, modelOverrides }, rerouted: { ...proxy, models } },
			}),
		);
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, file);
			registry.registerProvider("rerouted", { baseUrl: "https://other.example/v1", headers: { "x-test": "1" } });
			expect(registry.find("renamed", "gemini-4-neon")).toMatchObject({ name: "Renamed", input: ["text", "image"] });
			expect(registry.find("rerouted", "gemini-4-neon")).toMatchObject({
				baseUrl: "https://other.example/v1",
				input: ["text", "image"],
			});
		} finally {
			authStorage.close();
		}
	});

	test("a custom provider does not take audio or video from another provider's row", async () => {
		const file = path.join(TempDir.createSync("models-config-lent-input-").path(), "models.yml");
		const models = [{ id: "gemini-2.5-pro" }];
		fs.writeFileSync(
			file,
			JSON.stringify({ providers: { gateway: { baseUrl, apiKey: "sk-test", api: "openai-completions", models } } }),
		);
		const authStorage = await AuthStorage.create(":memory:");
		try {
			expect(new ModelRegistry(authStorage, file).find("gateway", "gemini-2.5-pro")?.input).toEqual([
				"text",
				"image",
			]);
		} finally {
			authStorage.close();
		}
	});
});

describe("models.yml values older files may carry", () => {
	test("an unknown endpoint type or reasoningDisableMode maps to the closest value, or is ignored when none is close", () => {
		const file = path.join(TempDir.createSync("models-config-lenient-").path(), "models.yml");
		fs.writeFileSync(
			file,
			JSON.stringify({
				providers: {
					p: {
						baseUrl,
						apiKey: "K",
						api: "openai-completions",
						type: "aphrodite",
						compat: { reasoningDisableMode: "none", whenThinking: { reasoningDisableMode: "none-effort" } },
						models: [{ id: "m", compat: { reasoningDisableMode: "off" } }],
					},
					q: { baseUrl, apiKey: "K", api: "openai-completions", type: "tgi", models: [{ id: "m" }] },
				},
			}),
		);
		const result = ModelsConfigFile.relocate(file).tryLoad();
		if (result.status !== "ok") throw new Error(`expected the file to load: ${JSON.stringify(result)}`);
		const p = result.value?.providers?.p;
		expect(p?.type).toBe("vllm");
		expect(p?.compat?.reasoningDisableMode).toBe("none-effort");
		expect(p?.compat?.whenThinking?.reasoningDisableMode).toBe("none-effort");
		expect(p?.models?.[0]?.compat?.reasoningDisableMode).toBeUndefined();
		expect(result.value?.providers?.q?.type).toBeUndefined();
		expect(result.warnings).toEqual([
			expect.stringContaining('type "aphrodite" is not a known value — using "vllm"'),
			expect.stringContaining('reasoningDisableMode "none" is not a known value — using "none-effort"'),
			expect.stringContaining('reasoningDisableMode "off" is not supported'),
			expect.stringContaining('type "tgi" is not supported'),
		]);
	});
});

describe("provider labels and implicit discovery", () => {
	const writeModels = (providers: Record<string, unknown>): string => {
		const file = path.join(TempDir.createSync("models-config-labels-").path(), "models.yml");
		fs.writeFileSync(file, JSON.stringify({ providers }));
		return file;
	};

	test("the shared predicate counts a label alone, empty models and empty overrides as no settings", () => {
		expect(hasProviderRoutingSettings({ name: "Local Lab" })).toBe(false);
		expect(hasProviderRoutingSettings({ name: "Local Lab", models: [], modelOverrides: {} })).toBe(false);
		// What the registry actually consumes as an override is a setting, even when falsy.
		expect(hasProviderRoutingSettings({ name: "Local Lab", authHeader: false })).toBe(true);
		expect(hasProviderRoutingSettings({ name: "Local Lab", transport: "pi-native" })).toBe(true);
		expect(hasProviderRoutingSettings({ models: [{ id: "m" }] })).toBe(true);
		expect(hasProviderRoutingSettings({ baseUrl })).toBe(true);
	});

	test("a label with a real override is configured, not display-only", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(
				authStorage,
				writeModels({ ollama: { name: "Local Lab", authHeader: false } }),
			);
			expect(registry.getDiscoverableProviders()).not.toContain("ollama");
			expect(registry.providerDisplayName("ollama")).toBe("Local Lab");
		} finally {
			authStorage.close();
		}
	});

	test("a label-only provider passes validation and keeps the label without settings", () => {
		validateProviderConfiguration("pixel", { name: "Pixel Studio", models: [] }, "models-config");
		expect(() => validateProviderConfiguration("pixel", { models: [] }, "models-config")).toThrow(
			"Provider pixel: must specify",
		);
	});

	test("an unnamed provider with only an auth header switch or a transport still fails to load", () => {
		const result = ModelsConfigFile.relocate(
			writeModels({ p: { authHeader: false }, q: { transport: "pi-native" } }),
		).tryLoad();
		if (result.status !== "ok") throw new Error(`expected the file to load: ${JSON.stringify(result)}`);
		const skipped = skippedModelsConfigEntries(result.value).join("\n");
		expect(skipped).toContain("Provider p: must specify");
		expect(skipped).toContain("Provider q: must specify");
		expect(result.value?.providers?.p).toBeUndefined();
		expect(result.value?.providers?.q).toBeUndefined();
	});

	test("a label-only provider keeps implicit local discovery and its label", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, writeModels({ ollama: { name: "Local Lab" } }));
			expect(registry.getDiscoverableProviders()).toContain("ollama");
			expect(registry.providerDisplayName("ollama")).toBe("Local Lab");
			expect(registry.providerDisplayName("not-a-provider")).toBe("not-a-provider");
		} finally {
			authStorage.close();
		}
	});

	test("empty models, empty overrides and fully dropped models also keep implicit discovery", async () => {
		const file = writeModels({
			ollama: { name: "Local Lab", models: [], modelOverrides: {} },
			gateway: { name: "Gateway", models: [{ id: "bad-model", api: "openai-completions" }] },
		});
		const result = ModelsConfigFile.relocate(file).tryLoad();
		if (result.status !== "ok") throw new Error(`expected the file to load: ${JSON.stringify(result)}`);
		expect(skippedModelsConfigEntries(result.value)).toEqual([
			expect.stringContaining('"baseUrl" is required when defining custom models'),
		]);
		expect(result.value?.providers?.gateway?.name).toBe("Gateway");
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(authStorage, file);
			expect(registry.getDiscoverableProviders()).toContain("ollama");
			expect(registry.providerDisplayName("ollama")).toBe("Local Lab");
		} finally {
			authStorage.close();
		}
	});

	test("explicit settings still take the provider over and disable implicit discovery", async () => {
		const authStorage = await AuthStorage.create(":memory:");
		try {
			const registry = new ModelRegistry(
				authStorage,
				writeModels({ ollama: { name: "Local Lab", baseUrl: "http://127.0.0.1:11434" } }),
			);
			expect(registry.getDiscoverableProviders()).not.toContain("ollama");
			expect(registry.providerDisplayName("ollama")).toBe("Local Lab");
		} finally {
			authStorage.close();
		}
	});
});
