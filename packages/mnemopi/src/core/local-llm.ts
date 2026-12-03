import {
	type Api,
	type ApiKey,
	type AssistantMessage,
	completeSimple,
	type FetchImpl,
	type Model,
	retryTransientCompletion,
	withAuth,
} from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { fetchWithRetry } from "@oh-my-pi/pi-utils";
import { callHostLlm, getHostLlmBackend } from "./llm-backends";
import { envFlag, envInt, envString } from "../util/env";
import {
	getMnemopiRuntimeOptions,
	isPiAiModel,
	type MnemopiLlmCompleteOptions,
	type MnemopiLlmCompletion,
} from "./runtime-options";

const ENV_MODEL_REPO = process.env.MNEMOPI_LLM_REPO ?? "";
export interface RemoteLlmOptions {
	fetch?: FetchImpl;
}

const ENV_MODEL_FILE = process.env.MNEMOPI_LLM_FILE ?? "";
export const DEFAULT_MODEL_REPO =
	ENV_MODEL_REPO !== "" && ENV_MODEL_FILE !== "" ? ENV_MODEL_REPO : "TheBloke/TinyLlama-1.1B-Chat-v1.0-GGUF";
export const DEFAULT_MODEL_FILE =
	ENV_MODEL_REPO !== "" && ENV_MODEL_FILE !== "" ? ENV_MODEL_FILE : "tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf";

function activeLlmOptions() {
	return getMnemopiRuntimeOptions()?.llm;
}

function activeCustomCompletion(): MnemopiLlmCompletion | undefined {
	return activeLlmOptions()?.complete;
}

function activePiAiModel(): Model<Api> | undefined {
	const model = activeLlmOptions()?.model;
	return isPiAiModel(model) ? model : undefined;
}

function stripTrailingSlash(value: string): string {
	let end = value.length;
	while (end > 0 && value.charCodeAt(end - 1) === 47) {
		end -= 1;
	}
	return end === value.length ? value : value.slice(0, end);
}

function llmEnabled(): boolean {
	const active = activeLlmOptions();
	if (active?.enabled !== undefined) {
		return active.enabled;
	}
	if (activeCustomCompletion() !== undefined || activePiAiModel() !== undefined) {
		return true;
	}
	return envFlag("MNEMOPI_LLM_ENABLED", true);
}

function llmMaxTokens(): number {
	const active = activeLlmOptions();
	if (active?.maxTokens !== undefined) {
		return active.maxTokens;
	}
	return envInt("MNEMOPI_LLM_MAX_TOKENS", 2048);
}

function hostLlmEnabled(): boolean {
	if (activeCustomCompletion() !== undefined || activePiAiModel() !== undefined) {
		return false;
	}
	const active = activeLlmOptions();
	if (active?.baseUrl !== undefined || (typeof active?.model === "string" && active.model !== "")) {
		return false;
	}
	return envFlag("MNEMOPI_HOST_LLM_ENABLED", false);
}

function llmBaseUrl(): string {
	const active = activeLlmOptions();
	if (active?.baseUrl !== undefined) {
		return stripTrailingSlash(active.baseUrl);
	}
	return stripTrailingSlash(envString("MNEMOPI_LLM_BASE_URL"));
}

function llmModelName(): string {
	const model = activeLlmOptions()?.model;
	if (typeof model === "string") {
		return model;
	}
	return envString("MNEMOPI_LLM_MODEL") || "local";
}

function llmApiKey(): ApiKey {
	const active = activeLlmOptions();
	if (active?.apiKey !== undefined) {
		return active.apiKey;
	}
	return envString("MNEMOPI_LLM_API_KEY");
}

export async function callConfiguredCompletion(
	prompt: string,
	temperature: number,
	opts: MnemopiLlmCompleteOptions = {},
): Promise<string | null> {
	const completion = activeCustomCompletion();
	if (completion !== undefined) {
		const raw = await completion(prompt, {
			maxTokens: opts.maxTokens ?? llmMaxTokens(),
			temperature,
			timeout: opts.timeout,
			provider: opts.provider,
			model: opts.model,
			task: opts.task,
		});
		return typeof raw === "string" ? raw : null;
	}
	const model = activePiAiModel();
	if (model === undefined) {
		return null;
	}
	try {
		const message = await retryTransientCompletion(
			() =>
				completeSimple(
					model,
					{
						messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
					},
					{
						apiKey: llmApiKey() || undefined,
						maxTokens: opts.maxTokens ?? llmMaxTokens(),
						temperature,
					},
				),
			{ provider: model.provider },
		);
		return assistantText(message).trim() || null;
	} catch {
		return null;
	}
}

function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((block): block is Extract<AssistantMessage["content"][number], { type: "text" }> => block.type === "text")
		.map(block => block.text)
		.join("\n");
}

function hostBackendWillHandleCall(): boolean {
	return llmEnabled() && hostLlmEnabled() && getHostLlmBackend() !== null;
}

export function configuredLlmWillHandleCall(): boolean {
	return llmEnabled() && (activeCustomCompletion() !== undefined || activePiAiModel() !== undefined);
}

/** The host LLM's trimmed answer (provider/model from the environment), or null when empty; shared by host-first callers. */
export async function callHostLlmText(prompt: string, maxTokens: number, temperature: number): Promise<string | null> {
	const raw = await callHostLlm(prompt, {
		maxTokens,
		temperature,
		timeout: 15,
		provider: envString("MNEMOPI_HOST_LLM_PROVIDER").trim() || null,
		model: envString("MNEMOPI_HOST_LLM_MODEL").trim() || null,
	});
	const text = typeof raw === "string" ? raw.trim() : "";
	return text === "" ? null : text;
}

export function cleanOutput(text: string): string {
	return text
		.replaceAll("<|assistant|>", "")
		.replaceAll("<|user|>", "")
		.replaceAll("</s>", "")
		.trim()
		.replace(/^(?:\s*<think>[\s\S]*?<\/think>)+\s*/i, "")
		.replace(/^(Summarize the following memories.*?[.!?:]\s*)/is, "")
		.replace(/^(Preserve facts.*?[.!?:]\s*)/is, "")
		.replace(/^Source:.*?\n/im, "")
		.replace(/^\s*[-*]\s.*\n/gm, "")
		.trim();
}

export function llmAvailable(): boolean {
	if (configuredLlmWillHandleCall()) {
		return true;
	}
	if (hostBackendWillHandleCall()) {
		return true;
	}
	return llmEnabled() && llmBaseUrl() !== "";
}

export async function callRemoteLlm(
	prompt: string,
	temperature = 0.3,
	options: RemoteLlmOptions = {},
): Promise<string | null> {
	if (activeLlmOptions()?.allowRemote?.() === false) return null;
	const baseUrl = llmBaseUrl();
	if (baseUrl === "") {
		return null;
	}

	const body = JSON.stringify({
		model: llmModelName(),
		messages: [{ role: "user", content: prompt }],
		max_tokens: llmMaxTokens(),
		temperature,
		stop: ["</s>", "<|user|>"],
	});
	const fetchImpl = options.fetch ?? fetch;
	try {
		// withAuth re-resolves the key on 401 (force-refresh, then sibling
		// rotation) when the configured key is a resolver. An empty static key
		// attempts without an Authorization header (local/proxy setups).
		const response = await withAuth(llmApiKey(), async key => {
			const headers: Record<string, string> = { "Content-Type": "application/json" };
			if (key !== "") {
				headers.Authorization = `Bearer ${key}`;
			}
			const res = await fetchWithRetry(`${baseUrl}/chat/completions`, {
				method: "POST",
				headers,
				body,
				signal: AbortSignal.timeout(60000),
				fetch: (input, init) => {
					if (activeLlmOptions()?.allowRemote?.() === false) throw new Error("Remote LLM is not allowed");
					return fetchImpl(input, init);
				},
			});
			if (res.status === 401) {
				throw new ProviderHttpError("mnemopi remote LLM request unauthorized (401)", 401, { headers: res.headers });
			}
			return res;
		});
		if (!response.ok) {
			return null;
		}
		const data = (await response.json()) as {
			choices?: Array<{ message?: { content?: unknown } }>;
		};
		const content = data.choices?.[0]?.message?.content;
		return typeof content === "string" ? content : null;
	} catch {
		return null;
	}
}

export function localGgufAvailable(): false {
	return false;
}

export async function callLocalLlm(_prompt: string): Promise<string | null> {
	return null;
}
