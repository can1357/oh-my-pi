/**
 * {@link TextBackend} over a chat model: the bridge that lets any smol/tiny
 * LLM serve {@link TextJudge} when no native judgment provider is configured.
 */
import { type } from "@oh-my-pi/omptype";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import * as AIError from "../error";
import { retryTransientCompletion } from "../oneshot-retry";
import { sendsImageInputOnWire } from "../providers/vision-guard";
import { completeSimple } from "../stream";
import type { Api, AssistantMessage, Model, SimpleStreamOptions, Tool } from "../types";
import type { AnswerSchema, TextBackend, TextCompletion, TextPrompt } from "./text";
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

/** Name of the answers' schema tool, sent on the first attempt of models whose catalog allows it. */
const ANSWER_SCHEMA_TOOL_NAME = "submit_judgment_answers";

/** A 400 whose message names the tool, schema or strict mode is the provider refusing the schema. */
const SCHEMA_REJECTION = /tool|schema|strict/i;

/** Forced tool choice and strict tool input: the model is asked for the answers' schema on the first attempt. */
function sendsAnswerSchema(model: Model<Api>): boolean {
	if (resolveCatalogPolicy(model).judgmentAnswerSchema !== true) return false;
	const compat = model.compat;
	// Not every compat record declares the opt-out (Google Interactions has no strict tool input).
	return !(compat && "disableStrictTools" in compat && compat.disableStrictTools === true);
}

function answerTool(schema: AnswerSchema): Tool {
	return {
		name: ANSWER_SCHEMA_TOOL_NAME,
		description: "Submit the answer to each question, keyed by question id.",
		parameters: schema,
		strict: true,
	};
}

// Wire normalization strips a trailing Ark comment suffix from a schema property key (see `normalizeArkPropertyComments` in `utils/schema/wire.ts`), so the model answers under the renamed key; the literal id must map back.
function wireRenamedKey(id: string): string {
	const match = /^(.*?)\s*\/\*\*\s*[\s\S]*?\s*\*\/\s*$/.exec(id);
	return match ? match[1].trim() : id;
}

/**
 * Whether the forced answer schema can tell the questions apart on the wire.
 * Two ids differing only in a trailing comment suffix collapse onto one
 * wire property, and `answerText` joins batch answers as `<id>: <answer>`
 * lines, which cannot round-trip an id containing a `splitAnswerLines`
 * separator (`:`, `=`, ` - `) or a newline. Either way the literal ids are
 * unrecoverable from the reply, so such a set stays on the keyword path,
 * where the model echoes the literal ids and `splitAnswerLines` matches them.
 */
function schemaIdsUsable(ids: readonly string[]): boolean {
	const renamed = new Set<string>();
	for (const id of ids) {
		if (/[:=\n\r]/.test(id) || id.includes(" - ")) return false;
		const wire = wireRenamedKey(id);
		if (renamed.has(wire)) return false;
		renamed.add(wire);
	}
	return true;
}

/** Schema answers as the keyword text `TextJudge` parses: the bare answer for one question, `<id>: <answer>` lines for several. */
function answerText(schema: AnswerSchema, args: Record<string, unknown>): string {
	const ids = Object.keys(schema.properties);
	const lines: string[] = [];
	for (const id of ids) {
		const renamed = wireRenamedKey(id);
		const value = Object.hasOwn(args, id) ? args[id] : args[renamed];
		if (typeof value !== "string" && typeof value !== "number") continue;
		lines.push(ids.length === 1 ? String(value) : `${id}: ${value}`);
	}
	return lines.join("\n");
}

export type ChatTextBackendOptions = Pick<SimpleStreamOptions, "apiKey" | "sessionId" | "metadata" | "fetch"> & {
	/** Receives every completed attempt (including transient failures) for usage accounting. */
	onAttempt?: (message: AssistantMessage) => void;
};

/**
 * Models whose provider refused the answer schema. Process-wide, because coding-agent builds a new backend per judgment.
 * Keyed by provider, model id and base URL.
 */
const schemaRejectedFor = new Set<string>();

/** Chat completions with reasoning disabled, temperature 0, and transient-failure retry. */
export function chatTextBackend(model: Model<Api>, options: ChatTextBackendOptions): TextBackend {
	const supportsImages = sendsImageInputOnWire(model);
	const schemaKey = `${model.provider}/${model.id}/${model.baseUrl ?? ""}`;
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
			// `answerSchema` set: the schema tool, forced on the first attempt too. Otherwise the keyword path: a tool only on retry.
			const attempt = (answerSchema: AnswerSchema | undefined): Promise<AssistantMessage> =>
				retryTransientCompletion(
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
								tools: answerSchema ? [answerTool(answerSchema)] : prompt.retry ? [SUBMIT_JUDGMENT] : undefined,
							},
							{
								apiKey: options.apiKey,
								sessionId: options.sessionId,
								metadata: options.metadata,
								fetch: options.fetch,
								maxTokens: JUDGMENT_CHAT_MAX_TOKENS,
								temperature: 0,
								disableReasoning: true,
								toolChoice: answerSchema
									? { type: "function", name: ANSWER_SCHEMA_TOOL_NAME }
									: prompt.retry
										? { type: "function", name: SUBMIT_JUDGMENT.name }
										: undefined,
								signal: judge.signal,
								oneOff: true,
							},
						),
					{ signal: judge.signal, provider: model.provider, baseUrl: model.baseUrl, onAttempt: options.onAttempt },
				);
			const schema =
				prompt.answerSchema &&
				!schemaRejectedFor.has(schemaKey) &&
				sendsAnswerSchema(model) &&
				schemaIdsUsable(Object.keys(prompt.answerSchema.properties))
					? prompt.answerSchema
					: undefined;
			let answerSchema = schema;
			let response: AssistantMessage | undefined;
			try {
				response = await attempt(answerSchema);
			} catch (error) {
				if (
					!schema ||
					AIError.status(error) !== 400 ||
					!SCHEMA_REJECTION.test(error instanceof Error ? error.message : "")
				)
					throw error;
			}
			// The provider refused the schema (HTTP 400, thrown or resolved): answer on the keyword path, and never send it again.
			if (
				!response ||
				(schema &&
					response.stopReason === "error" &&
					response.errorStatus === 400 &&
					SCHEMA_REJECTION.test(response.errorMessage ?? ""))
			) {
				schemaRejectedFor.add(schemaKey);
				answerSchema = undefined;
				response = await attempt(undefined);
			}
			if (response.stopReason === "aborted" || judge.signal?.aborted) {
				throw judge.signal?.reason instanceof Error
					? judge.signal.reason
					: new AIError.AbortError("judgment: completion aborted");
			}
			if (response.stopReason === "error") {
				throw new AIError.ProviderResponseError(response.errorMessage ?? "unknown error", {
					provider: model.provider,
				});
			}
			const answerCall = answerSchema
				? response.content.find(block => block.type === "toolCall" && block.name === ANSWER_SCHEMA_TOOL_NAME)
				: undefined;
			let text = "";
			if (answerSchema && answerCall?.type === "toolCall") {
				text = answerText(answerSchema, answerCall.arguments);
			} else {
				for (const block of response.content) {
					if (block.type === "text") text += (text ? " " : "") + block.text;
					if (prompt.retry && block.type === "toolCall" && block.name === SUBMIT_JUDGMENT.name) {
						const answer = block.arguments.answer;
						if (typeof answer === "string") text += (text ? " " : "") + answer;
					}
				}
			}
			return { text: text.trim(), usage: response.usage };
		},
	};
}
