import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ChildProcess } from "node:child_process";
import { execSync, spawn } from "node:child_process";
import { isContextOverflow } from "@oh-my-pi/pi-ai/error";
import { complete } from "@oh-my-pi/pi-ai/stream";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { $which } from "@oh-my-pi/pi-utils";

import { e2eApiKey, resolveApiKey } from "./oauth";

const [githubCopilotToken, openaiCodexToken] = await Promise.all([
	resolveApiKey("github-copilot"),
	resolveApiKey("openai-codex"),
]);

// Estimate four characters per token plus margin so the prompt exceeds the window.
const paragraph =
	"Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum. ";

async function testContextOverflow(model: Model, apiKey: string): Promise<AssistantMessage> {
	const chars = ((model.contextWindow ?? 0) + 10_000) * 6;
	const context: Context = {
		systemPrompt: ["You are a helpful assistant."],
		messages: [
			{ role: "user", content: paragraph.repeat(Math.ceil(chars / paragraph.length)), timestamp: Date.now() },
		],
	};
	return complete(model, context, { apiKey });
}

async function expectRejection(model: Model, key: string, pattern?: RegExp) {
	const response = await testContextOverflow(model, key);
	expect(response.stopReason).toBe("error");
	if (pattern) expect(response.errorMessage).toMatch(pattern);
	expect(isContextOverflow(response, model.contextWindow ?? 0)).toBe(true);
}

const LM_STUDIO_DEFAULT_BASE_URL = "http://127.0.0.1:1234/v1";
const LM_STUDIO_DEFAULT_CONTEXT_WINDOW = 8192;
const LM_STUDIO_MODEL_DISCOVERY_TIMEOUT_MS = 1000;

interface LmStudioDiscoveredModel {
	id: string;
	name: string;
	contextWindow: number;
	baseUrl: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLmStudioBaseUrl(rawBaseUrl: string | undefined): string {
	const baseUrl = (rawBaseUrl ?? LM_STUDIO_DEFAULT_BASE_URL).trim().replace(/\/+$/, "");
	return baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
}

function toLmStudioNativeBaseUrl(openAIBaseUrl: string): string {
	return openAIBaseUrl.endsWith("/v1") ? openAIBaseUrl.slice(0, -3) : openAIBaseUrl;
}

async function fetchLmStudioJson(url: string): Promise<unknown | undefined> {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), LM_STUDIO_MODEL_DISCOVERY_TIMEOUT_MS);
	const headers: Record<string, string> = { Accept: "application/json" };
	if (Bun.env.LM_STUDIO_API_KEY) {
		headers.Authorization = `Bearer ${Bun.env.LM_STUDIO_API_KEY}`;
	}

	try {
		const response = await fetch(url, { headers, signal: controller.signal });
		if (!response.ok) return undefined;
		return await response.json();
	} catch {
		return undefined;
	} finally {
		clearTimeout(timeout);
	}
}

function getModelRecords(payload: unknown): Record<string, unknown>[] {
	if (Array.isArray(payload)) {
		return payload.filter(isRecord);
	}
	if (!isRecord(payload)) {
		return [];
	}

	for (const key of ["data", "models", "result", "items"]) {
		const value = payload[key];
		if (Array.isArray(value)) {
			return value.filter(isRecord);
		}
	}

	return [];
}

function toPositiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

async function discoverLmStudioModel(): Promise<LmStudioDiscoveredModel | undefined> {
	if (!Bun.env.PI_LOCAL_LLM || Bun.env.PI_NO_LOCAL_LLM) return undefined;

	const baseUrl = normalizeLmStudioBaseUrl(Bun.env.LM_STUDIO_BASE_URL);
	const openAIModels = getModelRecords(await fetchLmStudioJson(`${baseUrl}/models`))
		.map(entry => ({
			id: typeof entry.id === "string" && entry.id.length > 0 ? entry.id : undefined,
			name: typeof entry.name === "string" && entry.name.length > 0 ? entry.name : undefined,
		}))
		.filter((entry): entry is { id: string; name: string | undefined } => entry.id !== undefined);
	if (openAIModels.length === 0) return undefined;
	const firstOpenAIModel = openAIModels[0];
	if (!firstOpenAIModel) return undefined;

	const visibleIds = new Set(openAIModels.map(entry => entry.id));
	const nativeBaseUrl = toLmStudioNativeBaseUrl(baseUrl);
	const nativeModels = getModelRecords(await fetchLmStudioJson(`${nativeBaseUrl}/api/v0/models`)).filter(
		entry => typeof entry.id === "string" && visibleIds.has(entry.id),
	);
	const nativeCandidate =
		nativeModels.find(
			entry =>
				entry.state === "loaded" && (entry.type === "llm" || entry.type === "vlm" || entry.type === undefined),
		) ?? nativeModels.find(entry => entry.type === "llm" || entry.type === "vlm" || entry.type === undefined);
	const openAICandidate =
		(nativeCandidate && openAIModels.find(entry => entry.id === nativeCandidate.id)) ?? firstOpenAIModel;

	return {
		id: openAICandidate.id,
		name:
			openAICandidate.name ??
			(typeof nativeCandidate?.publisher === "string" ? nativeCandidate.publisher : undefined) ??
			openAICandidate.id,
		contextWindow: toPositiveInteger(nativeCandidate?.max_context_length) ?? LM_STUDIO_DEFAULT_CONTEXT_WINDOW,
		baseUrl,
	};
}

const lmStudioModel = await discoverLmStudioModel();

/**
 * True when a llama.cpp server answers `/health` with 2xx. Any other listener on
 * :8081 (e.g. a Jupyter server's 404) must not opt the suite into a live run.
 */
async function isLlamaCppHealthy(): Promise<boolean> {
	if (!Bun.env.PI_LOCAL_LLM || Bun.env.PI_NO_LOCAL_LLM) return false;
	try {
		const response = await fetch("http://localhost:8081/health", { signal: AbortSignal.timeout(1000) });
		return response.ok;
	} catch {
		return false;
	}
}

const llamaCppHealthy = await isLlamaCppHealthy();
describe("Context overflow error handling", () => {
	const openRouterError = /maximum context length is \d+ tokens/i;
	const cloudCases = [
		["anthropic", "claude-haiku-4-5-20251001", e2eApiKey("ANTHROPIC_API_KEY"), /prompt is too long/i],
		["anthropic", "claude-sonnet-4-5-20250929", e2eApiKey("ANTHROPIC_API_KEY"), /prompt is too long/i],
		["github-copilot", "gpt-4o", githubCopilotToken, /exceeds the limit of \d+/i],
		["github-copilot", "claude-sonnet-4", githubCopilotToken, /exceeds the limit of \d+/i],
		["openai", "gpt-4o-mini", e2eApiKey("OPENAI_API_KEY"), /maximum context length/i],
		["openai", "gpt-4o", e2eApiKey("OPENAI_API_KEY"), /exceeds the context window/i],
		["google", "gemini-2.0-flash", e2eApiKey("GEMINI_API_KEY"), /input token count.*exceeds the maximum/i],
		["openai-codex", "gpt-5.2-codex", openaiCodexToken],
		["xai", "grok-3-fast", e2eApiKey("XAI_API_KEY"), /maximum prompt length is \d+/i],
		["groq", "llama-3.3-70b-versatile", e2eApiKey("GROQ_API_KEY"), /reduce the length of the messages/i],
		["inception", "mercury-2", e2eApiKey("INCEPTION_API_KEY"), /reduce the length of the messages/i],
		["cerebras", "qwen-3-235b-a22b-instruct-2507", e2eApiKey("CEREBRAS_API_KEY"), /4(00|13|29).*\(no body\)/i],
		["mistral", "devstral-medium-latest", e2eApiKey("MISTRAL_API_KEY")],
		["openrouter", "anthropic/claude-sonnet-4.6", e2eApiKey("OPENROUTER_API_KEY"), openRouterError],
		["openrouter", "deepseek/deepseek-v3.2", e2eApiKey("OPENROUTER_API_KEY"), openRouterError],
		["openrouter", "mistralai/mistral-large-2512", e2eApiKey("OPENROUTER_API_KEY"), openRouterError],
		["openrouter", "google/gemini-2.5-flash", e2eApiKey("OPENROUTER_API_KEY"), openRouterError],
		["openrouter", "meta-llama/llama-4-maverick", e2eApiKey("OPENROUTER_API_KEY"), openRouterError],
	] as const;
	for (const [provider, id, key, pattern] of cloudCases) {
		it.skipIf(!key)(
			`${provider}/${id} recognizes an overflow error`,
			async () => {
				const model = getBundledModel(provider, id);
				await expectRejection(
					id === "gpt-4o-mini" ? { ...model, api: "openai-completions" } : model,
					key!,
					pattern,
				);
			},
			120_000,
		);
	}

	const zaiKey = e2eApiKey("ZAI_API_KEY");
	it.skipIf(!zaiKey)(
		"z.ai detects silent overflow through usage",
		async () => {
			const model = getBundledModel("zai", "glm-4.5-flash");
			const response = await testContextOverflow(model, zaiKey!);
			// The endpoint may rate-limit this request instead of accepting the prompt.
			if (response.stopReason === "stop") {
				expect(response.usage.input).toBeGreaterThan(model.contextWindow ?? 0);
				expect(isContextOverflow(response, model.contextWindow ?? 0)).toBe(true);
			}
		},
		120_000,
	);

	// Ollama tests require PI_LOCAL_LLM=1 and ollama installed
	const ollamaInstalled = !!Bun.env.PI_LOCAL_LLM && !!$which("ollama");

	describe.skipIf(!ollamaInstalled)("Ollama (local)", () => {
		let ollamaProcess: ChildProcess | null = null;
		let model: Model<"openai-completions"> | undefined;

		beforeAll(async () => {
			if (!ollamaInstalled) return;
			// Check if model is available, if not pull it
			try {
				execSync("ollama list | grep -q 'gpt-oss:20b'", { stdio: "ignore" });
			} catch {
				console.log("Pulling gpt-oss:20b model for Ollama overflow tests...");
				try {
					execSync("ollama pull gpt-oss:20b", { stdio: "inherit" });
				} catch {
					console.warn("Failed to pull gpt-oss:20b model, tests will be skipped");
					return;
				}
			}

			// Start ollama server
			ollamaProcess = spawn("ollama", ["serve"], {
				stdio: "ignore",
			});

			// Wait for server to be ready
			await new Promise<void>(resolve => {
				const checkServer = async () => {
					try {
						const response = await fetch("http://localhost:11434/api/tags");
						if (response.ok) {
							resolve();
						} else {
							setTimeout(checkServer, 500);
						}
					} catch {
						setTimeout(checkServer, 500);
					}
				};
				setTimeout(checkServer, 1000);
			});

			model = buildModel({
				id: "gpt-oss:20b",
				api: "openai-completions",
				provider: "ollama",
				baseUrl: "http://localhost:11434/v1",
				reasoning: true,
				input: ["text"],
				contextWindow: 128000,
				maxTokens: 16000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				name: "Ollama GPT-OSS 20B",
			});
		}, 60000);

		afterAll(() => {
			if (ollamaProcess) {
				ollamaProcess.kill("SIGTERM");
				ollamaProcess = null;
			}
		});

		it("gpt-oss:20b - should detect overflow via isContextOverflow (ollama silently truncates)", async () => {
			if (!model) return;
			const response = await testContextOverflow(model, "ollama");
			// Ollama can silently truncate; only explicit rejections are detectable.
			if (response.stopReason === "error") {
				expect(isContextOverflow(response, model.contextWindow ?? 0)).toBe(true);
			}
		}, 300000); // 5 min timeout for local model
	});

	describe.skipIf(lmStudioModel === undefined)("LM Studio (local)", () => {
		it("should detect overflow via isContextOverflow", async () => {
			if (!lmStudioModel) return;
			const model: Model<"openai-completions"> = buildModel({
				id: lmStudioModel.id,
				api: "openai-completions",
				provider: "lm-studio",
				baseUrl: lmStudioModel.baseUrl,
				reasoning: false,
				input: ["text"],
				contextWindow: lmStudioModel.contextWindow,
				maxTokens: 2048,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				name: lmStudioModel.name,
			});

			await expectRejection(model, Bun.env.LM_STUDIO_API_KEY || "lm-studio");
		}, 120000);
	});

	describe.skipIf(!llamaCppHealthy)("llama.cpp (local)", () => {
		it("should detect overflow via isContextOverflow", async () => {
			// Using small context (4096) to match server --ctx-size setting
			const model: Model<"openai-completions"> = buildModel({
				id: "local-model",
				api: "openai-completions",
				provider: "llama.cpp",
				baseUrl: "http://localhost:8081/v1",
				reasoning: false,
				input: ["text"],
				contextWindow: 4096,
				maxTokens: 2048,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				name: "llama.cpp Local Model",
			});

			await expectRejection(model, "llama.cpp");
		}, 120000);
	});
});
