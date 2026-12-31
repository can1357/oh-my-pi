import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildCustomProviderEntry,
	buildCustomProviderModel,
	detectProviderModels,
	formatTokenCount,
	listCustomProviders,
	parseTokenCount,
	removeCustomProvider,
	resolveApiKeyForFetch,
	saveCustomProvider,
	slugifyProviderId,
	validateBaseUrl,
	validateProviderId,
} from "@oh-my-pi/pi-coding-agent/config/custom-provider-config";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

const tempDirs: string[] = [];
const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
});

function tempModelsPath(content?: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-custom-provider-"));
	tempDirs.push(dir);
	const file = path.join(dir, "models.yml");
	if (content !== undefined) fs.writeFileSync(file, content, "utf8");
	return file;
}

const ENTRY = buildCustomProviderEntry({
	baseUrl: "https://api.example.test/v1",
	api: "openai-completions",
	apiKey: "sk-test",
	models: [
		buildCustomProviderModel("test-model", {
			reasoning: false,
			imageInput: false,
			contextWindow: 128_000,
			maxTokens: 16_384,
		}),
	],
});

describe("custom provider helpers", () => {
	it("slugifies display names into valid provider ids", () => {
		expect(slugifyProviderId("  My Gateway!  ")).toBe("my-gateway");
		expect(slugifyProviderId("Already-ok.v2")).toBe("already-ok.v2");
	});

	it("validates provider ids and base URLs", () => {
		expect(validateProviderId("my-gateway")).toBeNull();
		expect(validateProviderId("")).not.toBeNull();
		expect(validateProviderId("My Gateway")).not.toBeNull();
		expect(validateBaseUrl("https://api.example.test/v1")).toBeNull();
		expect(validateBaseUrl("ftp://api.example.test")).not.toBeNull();
		expect(validateBaseUrl("not a url")).not.toBeNull();
	});

	it("parses and formats token counts", () => {
		expect(parseTokenCount("128k")).toBe(128_000);
		expect(parseTokenCount("1M")).toBe(1_000_000);
		expect(parseTokenCount("200,000")).toBe(200_000);
		expect(parseTokenCount("0")).toBeNull();
		expect(parseTokenCount("lots")).toBeNull();
		expect(formatTokenCount(128_000)).toBe("128K");
		expect(formatTokenCount(1_000_000)).toBe("1M");
		expect(formatTokenCount(512)).toBe("512");
	});

	it("resolves literal and $ENV keys, but never runs !command helpers", () => {
		process.env.OMP_CUSTOM_PROVIDER_TEST_KEY = "sk-from-env";
		try {
			expect(resolveApiKeyForFetch("sk-literal")).toBe("sk-literal");
			expect(resolveApiKeyForFetch("$OMP_CUSTOM_PROVIDER_TEST_KEY")).toBe("sk-from-env");
			expect(resolveApiKeyForFetch(`\${OMP_CUSTOM_PROVIDER_TEST_KEY}`)).toBe("sk-from-env");
			expect(resolveApiKeyForFetch("!printf secret")).toBeUndefined();
			expect(resolveApiKeyForFetch(undefined)).toBeUndefined();
		} finally {
			delete process.env.OMP_CUSTOM_PROVIDER_TEST_KEY;
		}
	});

	it("marks a keyless provider auth: none so the config stays valid", () => {
		const entry = buildCustomProviderEntry({
			baseUrl: "http://localhost:11434/v1",
			api: "openai-completions",
			models: [],
		});
		expect(entry.apiKey).toBeUndefined();
		expect(entry.auth).toBe("none");
	});
});

describe("models.yml custom provider store", () => {
	it("creates models.yml with the provider and reads it back", () => {
		const file = tempModelsPath();
		saveCustomProvider("acme", ENTRY, file);
		expect(listCustomProviders(file)).toEqual({ acme: ENTRY });
		if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	});

	it("keeps comments, other providers and unrelated keys when saving another provider", () => {
		const file = tempModelsPath(`# my hand-written models config
providers:
  keep-me:
    baseUrl: https://keep.example.test/v1   # inline note
    apiKey: KEEP_KEY
    api: openai-completions
    models:
      - id: keep-model
providerIcons:
  keep-me: cpu
`);
		saveCustomProvider("acme", ENTRY, file);
		const text = fs.readFileSync(file, "utf8");
		expect(text).toContain("# my hand-written models config");
		expect(text).toContain("# inline note");
		expect(text).toContain("keep-me:");
		const parsed = YAML.parse(text) as Record<string, Record<string, unknown>>;
		expect(parsed.providers!.acme).toMatchObject({ baseUrl: ENTRY.baseUrl, api: "openai-completions" });
		expect(parsed.providers!["keep-me"]).toMatchObject({
			baseUrl: "https://keep.example.test/v1",
			apiKey: "KEEP_KEY",
		});
		expect(parsed.providerIcons).toEqual({ "keep-me": "cpu" });
	});

	it("replaces an existing provider in place", () => {
		const file = tempModelsPath();
		saveCustomProvider("acme", ENTRY, file);
		const updated = { ...ENTRY, baseUrl: "https://new.example.test/v1" };
		saveCustomProvider("acme", updated, file);
		expect(listCustomProviders(file)).toEqual({ acme: updated });
	});

	it("removes only the named provider", () => {
		const file = tempModelsPath();
		saveCustomProvider("acme", ENTRY, file);
		saveCustomProvider("other", ENTRY, file);
		expect(removeCustomProvider("acme", file)).toBe(true);
		expect(Object.keys(listCustomProviders(file))).toEqual(["other"]);
		expect(removeCustomProvider("missing", file)).toBe(false);
	});

	it("refuses to overwrite a file that does not parse", () => {
		const broken = "providers: [unterminated\n";
		const file = tempModelsPath(broken);
		expect(() => saveCustomProvider("acme", ENTRY, file)).toThrow(/Could not parse/);
		expect(fs.readFileSync(file, "utf8")).toBe(broken);
	});
});

describe("custom provider discovery probe", () => {
	it("reads ids and limits from an OpenAI-style model list", async () => {
		let requested = "";
		globalThis.fetch = (async (input: string | URL | Request) => {
			requested = String(input);
			return new Response(
				JSON.stringify({
					data: [
						{ id: "model-a", context_length: 65_536, max_output_tokens: 4096 },
						{ id: "model-b", context_window: 200_000 },
						{ id: "model-a" },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}) as typeof fetch;
		const models = await detectProviderModels("https://api.example.test", "openai-completions", "sk-test");
		expect(requested).toBe("https://api.example.test/v1/models");
		expect(models).toEqual([
			{ id: "model-a", contextWindow: 65_536, maxTokens: 4096 },
			{ id: "model-b", contextWindow: 200_000 },
		]);
	});

	it("uses the versioned base URL as-is and strips the models/ prefix", async () => {
		let requested = "";
		globalThis.fetch = (async (input: string | URL | Request) => {
			requested = String(input);
			return new Response(JSON.stringify({ models: [{ name: "models/gemini-test", inputTokenLimit: 1_000_000 }] }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		}) as typeof fetch;
		const models = await detectProviderModels("https://gw.example.test/v1/", "openai-completions");
		expect(requested).toBe("https://gw.example.test/v1/models");
		expect(models).toEqual([{ id: "gemini-test", contextWindow: 1_000_000 }]);
	});

	it("returns null when every candidate URL fails", async () => {
		globalThis.fetch = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
		expect(await detectProviderModels("https://api.example.test", "openai-completions")).toBeNull();
	});
});
