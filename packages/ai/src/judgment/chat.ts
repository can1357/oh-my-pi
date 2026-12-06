/**
 * {@link TextBackend} over a chat model: the bridge that lets any smol/tiny
 * LLM serve {@link TextJudge} when no native judgment provider is configured.
 */
import { type } from "@oh-my-pi/omptype";
import * as AIError from "../error";
import { retryTransientCompletion } from "../oneshot-retry";
import { sendsImageInputOnWire } from "../providers/vision-guard";
import { completeSimple } from "../stream";
import type { Api, AssistantMessage, Model, SimpleStreamOptions, Tool } from "../types";
import type { TextBackend, TextCompletion, TextPrompt } from "./text";
import type { JudgeOptions } from "./types";

/**
 * Output budget for keyword replies. Sized against two independent constraints:
 *   - Backends that ignore `disableReasoning` still emit a thinking preamble
 *     (e.g. Qwen3 via llama.cpp catalogued `reasoning: false` but still thinking;
 *     Anthropic via LiteLLM/Vertex, whose `openai-completions` route downgrades a
 *     disabled request to the lowest reasoning effort instead of turning thinking
 *     off). The keyword must have room to land after that preamble (issue #4355).
 *   - Anthropic-dialect proxies reject `max_tokens <= thinking.budget_tokens`. The
 *     pinned lowest effort maps to at least Anthropic's 1024-token minimum budget,
 *     so the cap MUST comfortably exceed 1024 or every call 400s with
 *     `max_tokens must be greater than thinking.budget_tokens` (issue #8610).
 * `maxTokens` is a hard cap — non-thinking completions still return in a handful
 * of tokens.
 */
export const JUDGMENT_CHAT_MAX_TOKENS = 4096;

const SUBMIT_JUDGMENT: Tool = {
	name: "submit_judgment",
	description: "Submit the exact requested answer label, or the requested question-id lines for a batched judgment.",
	parameters: type({ answer: "string" }),
	strict: true,
};

export type ChatTextBackendOptions = Pick<SimpleStreamOptions, "apiKey" | "sessionId" | "metadata"> & {
	/** Receives every completed attempt (including transient failures) for usage accounting. */
	onAttempt?: (message: AssistantMessage) => void;
};

/** Chat completions with reasoning disabled, temperature 0, and transient-failure retry. */
export function chatTextBackend(model: Model<Api>, options: ChatTextBackendOptions): TextBackend {
	const supportsImages = sendsImageInputOnWire(model);
	return {
		api: model.api,
		provider: model.provider,
		model: model.id,
		...(supportsImages ? { supportsImages: true } : {}),
		parseRetries: 2,
		async complete(prompt: TextPrompt, judge: JudgeOptions): Promise<TextCompletion> {
			if (prompt.images?.length && !supportsImages) {
				throw new AIError.ValidationError(
					`Chat judgment backend ${model.provider}/${model.id} does not support image inputs`,
				);
			}
			const response = await retryTransientCompletion(
				() =>
					completeSimple(
						model,
						{
							systemPrompt: [prompt.system],
							messages: [
								{
									role: "user",
									content: prompt.images?.length
										? [{ type: "text" as const, text: prompt.user }, ...prompt.images]
										: prompt.user,
									timestamp: Date.now(),
								},
							],
							tools: prompt.retry ? [SUBMIT_JUDGMENT] : undefined,
						},
						{
							apiKey: options.apiKey,
							sessionId: options.sessionId,
							metadata: options.metadata,
							maxTokens: JUDGMENT_CHAT_MAX_TOKENS,
							temperature: 0,
							disableReasoning: true,
							toolChoice: prompt.retry ? { type: "function", name: SUBMIT_JUDGMENT.name } : undefined,
							signal: judge.signal,
						},
					),
				{ signal: judge.signal, provider: model.provider, baseUrl: model.baseUrl, onAttempt: options.onAttempt },
			);
			if (response.stopReason === "aborted" || judge.signal?.aborted) {
				throw judge.signal?.reason instanceof Error
					? judge.signal.reason
					: new AIError.AbortError("judgment: completion aborted");
			}
			if (response.stopReason === "error") {
				// The message is what the judgment's caller shows; the classification text, which
				// decides whether to skip this judge, rides on the error when the two differ.
				const error = new AIError.ProviderResponseError(response.errorMessage ?? "unknown error", {
					provider: model.provider,
				});
				throw response.errorClassificationMessage === undefined
					? error
					: Object.assign(error, { errorClassificationMessage: response.errorClassificationMessage });
			}
			let text = "";
			for (const block of response.content) {
				if (block.type === "text") text += (text ? " " : "") + block.text;
				if (prompt.retry && block.type === "toolCall" && block.name === SUBMIT_JUDGMENT.name) {
					const answer = block.arguments.answer;
					if (typeof answer === "string") text += (text ? " " : "") + answer;
				}
			}
			return { text: text.trim(), usage: response.usage };
		},
	};
}
