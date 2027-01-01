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
import { type FetchImpl, removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

const tempDirs: string[] = [];

afterEach(() => {
	for (const dir of tempDirs.splice(0)) removeSyncWithRetries(dir);
});

function tempModelsPath(content?: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-custom-provider-"));
	tempDirs.push(dir);
	const file = path.join(dir, "models.yml");
	if (content !== undefined) fs.writeFileSync(file, content, "utf8");
	return file;
}

function jsonFetch(payload: unknown, requests: string[] = [], headersSeen: Headers[] = []): FetchImpl {
	return (async (input: string | URL | Request, init?: RequestInit) => {
		requests.push(String(input));
		if (init?.headers) headersSeen.push(new Headers(init.headers as Record<string, string>));
		return new Response(JSON.stringify(payload), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	}) as typeof fetch;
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

	it("resolves bare ENV_VAR names like inference, never runs !command helpers", () => {
		process.env.OMP_CUSTOM_PROVIDER_TEST_KEY = "sk-from-env";
		try {
			expect(resolveApiKeyForFetch("sk-literal")).toBe("sk-literal");
			expect(resolveApiKeyForFetch("OMP_CUSTOM_PROVIDER_TEST_KEY")).toBe("sk-from-env");
			expect(resolveApiKeyForFetch("MISSING_OMP_CUSTOM_PROVIDER_KEY")).toBe("MISSING_OMP_CUSTOM_PROVIDER_KEY");
			expect(resolveApiKeyForFetch("$OMP_CUSTOM_PROVIDER_TEST_KEY")).toBe("$OMP_CUSTOM_PROVIDER_TEST_KEY");
			expect(resolveApiKeyForFetch("!printf secret")).toBeUndefined();
			expect(resolveApiKeyForFetch(undefined)).toBeUndefined();
		} finally {
			delete process.env.OMP_CUSTOM_PROVIDER_TEST_KEY;
		}
	});

	it("marks keyless providers auth: none and keyed providers auth: apiKey", () => {
		const keyless = buildCustomProviderEntry({
			baseUrl: "http://localhost:11434/v1",
			api: "openai-completions",
			models: [],
		});
		expect(keyless.apiKey).toBeUndefined();
		expect(keyless.auth).toBe("none");

		const anthropic = buildCustomProviderEntry({
			baseUrl: "https://api.anthropic.com",
			api: "anthropic-messages",
			apiKey: "sk-ant-test",
			models: [],
		});
		expect(anthropic.apiKey).toBe("sk-ant-test");
		expect(anthropic.auth).toBe("apiKey");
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

	it("refuses to write a config that the registry would reject or drop", () => {
		const file = tempModelsPath();
		saveCustomProvider("acme", ENTRY, file);
		const original = fs.readFileSync(file, "utf8");
		const invalid = {
			...ENTRY,
			models: [{ ...ENTRY.models![0]!, contextWindow: 200_000, maxContextWindow: 128_000 }],
		};
		expect(() => saveCustomProvider("acme", invalid, file)).toThrow(/Refusing to write invalid/);
		expect(fs.readFileSync(file, "utf8")).toBe(original);
	});
});

describe("custom provider discovery probe", () => {
	it("reads ids and limits and promotes the saved base to the versioned route that answered", async () => {
		const requests: string[] = [];
		const result = await detectProviderModels("https://api.example.test", "openai-completions", "sk-test", {
			fetch: jsonFetch(
				{
					data: [
						{ id: "model-a", context_length: 65_536, max_output_tokens: 4096 },
						{ id: "model-b", context_window: 200_000 },
						{ id: "model-a" },
					],
				},
				requests,
			),
		});
		expect(requests).toEqual(["https://api.example.test/v1/models"]);
		expect(result?.baseUrl).toBe("https://api.example.test/v1");
		expect(result?.models).toEqual([
			{ id: "model-a", contextWindow: 65_536, maxTokens: 4096 },
			{ id: "model-b", contextWindow: 200_000 },
		]);
	});

	it("uses a versioned base as-is and strips the models/ prefix", async () => {
		const requests: string[] = [];
		const result = await detectProviderModels("https://gw.example.test/v1/", "openai-completions", undefined, {
			fetch: jsonFetch({ models: [{ name: "models/gemini-test", inputTokenLimit: 1_000_000 }] }, requests),
		});
		expect(requests).toEqual(["https://gw.example.test/v1/models"]);
		expect(result?.baseUrl).toBe("https://gw.example.test/v1");
		expect(result?.models).toEqual([{ id: "gemini-test", contextWindow: 1_000_000 }]);
	});

	it("keeps Anthropic bases unversioned because inference appends /v1/messages", async () => {
		const requests: string[] = [];
		const headersSeen: Headers[] = [];
		const result = await detectProviderModels("https://anthropic.example.test", "anthropic-messages", "sk-ant", {
			fetch: jsonFetch({ data: [{ id: "claude-test" }] }, requests, headersSeen),
		});
		expect(requests).toEqual(["https://anthropic.example.test/v1/models"]);
		expect(result?.baseUrl).toBe("https://anthropic.example.test");
		expect(headersSeen[0]?.get("x-api-key")).toBe("sk-ant");
	});

	it("does not forward x-api-key across a cross-origin redirect", async () => {
		const requests: string[] = [];
		const headersSeen: Headers[] = [];
		const fetchImpl: FetchImpl = async (input: string | URL | Request, init?: RequestInit) => {
			requests.push(String(input));
			if (init?.headers) headersSeen.push(new Headers(init.headers as Record<string, string>));
			if (requests.length === 1) {
				return new Response(null, {
					status: 302,
					headers: { location: "https://other.example.test/v1/models" },
				});
			}
			return new Response("not found", { status: 404 });
		};
		const result = await detectProviderModels("https://anthropic.example.test", "anthropic-messages", "sk-ant", {
			fetch: fetchImpl,
		});
		expect(requests).toEqual(["https://anthropic.example.test/v1/models", "https://anthropic.example.test/models"]);
		expect(requests.every(url => url.startsWith("https://anthropic.example.test/"))).toBe(true);
		expect(headersSeen.every(headers => headers.get("x-api-key") === "sk-ant")).toBe(true);
		expect(result).toBeNull();
	});

	it("returns null when every candidate URL fails", async () => {
		const fetchImpl: FetchImpl = async () => new Response("nope", { status: 404 });
		expect(
			await detectProviderModels("https://api.example.test", "openai-completions", undefined, {
				fetch: fetchImpl,
			}),
		).toBeNull();
	});
});
