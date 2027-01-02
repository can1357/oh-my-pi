/**
 * {@link TextBackend} over a chat model: the bridge that lets any smol/tiny
 * LLM serve {@link TextJudge} when no native judgment provider is configured.
 */
import { type } from "@oh-my-pi/omptype";
import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import * as AIError from "../error";
import { retryTransientCompletion } from "../oneshot-retry";
import { CLAUDE_PROPERTY_NAME } from "../providers/anthropic";
import { sendsImageInputOnWire } from "../providers/vision-guard";
import { completeSimple } from "../stream";
import type { Api, AssistantMessage, Model, SimpleStreamOptions, Tool } from "../types";
import { parseArkObjectKey } from "../utils/schema/wire";
import answerToolDescription from "./submit-judgment-answers.md" with { type: "text" };
import type { AnswerProperty, AnswerSchema, TextBackend, TextCompletion, TextPrompt } from "./text";
import { idMap, type JudgeOptions } from "./types";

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

/**
 * Forced tool choice and strict tool input on Claude's Messages API: the model is asked for the answers' schema on the first attempt.
 * The catalog axis belongs to the Claude class, so Claude served over Chat Completions or Responses would get it too; those routes keep the keyword text.
 */
function sendsAnswerSchema(model: Model<Api>): boolean {
	if (model.api !== "anthropic-messages") return false;
	if (resolveCatalogPolicy(model).judgmentAnswerSchema !== true) return false;
	const compat = model.compat;
	// Not every compat record declares the opt-out (Google Interactions has no strict tool input).
	return !(compat && "disableStrictTools" in compat && compat.disableStrictTools === true);
}

/**
 * The property a question id is declared under: the id itself when Claude accepts its wire name (wire normalization
 * strips a comment suffix), else a positional alias. Claude leaves out a whole tool that names a parameter it refuses,
 * so `risk:level` cannot be a property name; its alias carries the id as the property description.
 */
function declaredKey(id: string, index: number): string {
	return CLAUDE_PROPERTY_NAME.test(wireRenamedKey(id)) ? id : `q${index}`;
}

/** The key the model answers under: the declared key without its comment suffix. */
function answeredKey(id: string, index: number): string {
	return wireRenamedKey(declaredKey(id, index));
}

function answerTool(schema: AnswerSchema): Tool {
	const properties = idMap<AnswerProperty & { description?: string }>();
	Object.keys(schema.properties).forEach((id, index) => {
		const key = declaredKey(id, index);
		properties[key] = key === id ? schema.properties[id] : { ...schema.properties[id], description: id };
	});
	return {
		name: ANSWER_SCHEMA_TOOL_NAME,
		description: answerToolDescription.trim(),
		parameters: { ...schema, properties, required: Object.keys(properties) },
		strict: true,
	};
}

// Wire normalization strips a trailing Ark comment suffix from a schema property key (see `normalizeArkPropertyComments` in `utils/schema/wire.ts`), so the model answers under the renamed key; the literal id must map back.
function wireRenamedKey(id: string): string {
	const parsed = parseArkObjectKey(id);
	return parsed.description ? parsed.name : id;
}

/**
 * Whether the forced answer schema can tell the questions apart on the wire: each question needs its own answered key.
 * Two ids differing only in a trailing comment suffix, or an alias equal to a literal id, would share one answer;
 * such a set stays on the keyword path, where the model echoes the literal ids and `splitAnswerLines` matches them.
 */
function schemaIdsUsable(ids: readonly string[]): boolean {
	return new Set(ids.map((id, index) => answeredKey(id, index))).size === ids.length;
}

/** Schema answers keyed by the literal question id, read from the tool arguments under each question's answered key. */
function schemaAnswers(schema: AnswerSchema, args: Record<string, unknown>): Map<string, string> {
	const answers = new Map<string, string>();
	Object.keys(schema.properties).forEach((id, index) => {
		const value = Object.hasOwn(args, id) ? args[id] : args[answeredKey(id, index)];
		if (typeof value === "string" || typeof value === "number") answers.set(id, String(value));
	});
	return answers;
}

export type ChatTextBackendOptions = Pick<SimpleStreamOptions, "apiKey" | "sessionId" | "metadata" | "fetch"> & {
	/** Receives every completed attempt (including transient failures) for usage accounting. */
	onAttempt?: (message: AssistantMessage) => void;
};

/**
 * Answer schemas the provider refused. Process-wide, because coding-agent builds a new backend per judgment.
 * Keyed by provider, model id, base URL and the schema itself: a refused schema does not stop a different one.
 */
const schemaRejectedFor = new Set<string>();

/** Chat completions with reasoning disabled, temperature 0, and transient-failure retry. */
export function chatTextBackend(model: Model<Api>, options: ChatTextBackendOptions): TextBackend {
	const supportsImages = sendsImageInputOnWire(model);
	const rejectionKey = (schema: AnswerSchema) =>
		`${model.provider}/${model.id}/${model.baseUrl ?? ""}\n${JSON.stringify(schema)}`;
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
				!schemaRejectedFor.has(rejectionKey(prompt.answerSchema)) &&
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
			// The provider refused this schema (HTTP 400, thrown or resolved): answer on the keyword path, and never send this schema again.
			if (
				!response ||
				(schema &&
					response.stopReason === "error" &&
					response.errorStatus === 400 &&
					SCHEMA_REJECTION.test(response.errorMessage ?? ""))
			) {
				if (schema) schemaRejectedFor.add(rejectionKey(schema));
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
			if (answerSchema && answerCall?.type === "toolCall") {
				// The answers come from the structured arguments; `text` keeps those arguments for diagnostics.
				return {
					text: JSON.stringify(answerCall.arguments),
					answers: schemaAnswers(answerSchema, answerCall.arguments),
					usage: response.usage,
				};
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
