/**
 * The model call that divides a chat into topics, on the models that title sessions.
 */
import { type Api, type AssistantMessage, completeSimple, type Model, retryTransientCompletion } from "@oh-my-pi/pi-ai";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import topicsSystemPrompt from "../prompts/system/topics-system.md" with { type: "text" };
import { textContent } from "../session/transcript/transcript-entry";
import { getTitleModels, pinForegroundCredential } from "./title-generator";

const TOPICS_SYSTEM_PROMPT = prompt.render(topicsSystemPrompt);

/** Room for one short line per section, and for a backend that thinks although told not to. */
const TOPICS_MAX_TOKENS = 2048;

export interface TopicRequest {
	/** The rendered messages to divide. */
	readonly input: string;
	readonly registry: ModelRegistry;
	readonly settings: Settings;
	/** Isolated provider session, so the request never advances the conversation's own. */
	readonly sessionId: string;
	/** The conversation's session, whose selected OAuth credential the request uses. */
	readonly credentialSourceSessionId: string;
	readonly currentModel?: Model<Api>;
	readonly metadata: (provider: string) => Record<string, unknown> | undefined;
	readonly signal: AbortSignal;
	/** Receives every attempt a provider billed. */
	readonly onUsage: (message: AssistantMessage) => void;
}

/**
 * The reply of the first title model that answers, or `undefined` when none does. A local model is
 * an explicit no-billing choice and too small for this task, so selecting one means no topics.
 */
export async function generateTopics(request: TopicRequest): Promise<string | undefined> {
	const { registry, sessionId, signal } = request;
	const models = getTitleModels(registry, request.settings, request.currentModel);
	if (models[0]?.api === "local-inference") return undefined;
	for (const model of models) {
		if (signal.aborted) return undefined;
		if (model.api === "local-inference") continue;
		const context = { sessionId, model: `${model.provider}/${model.id}` };
		try {
			pinForegroundCredential(registry, model.provider, sessionId, request.credentialSourceSessionId);
			if (!(await registry.getApiKey(model, sessionId))) continue;
			// After getApiKey, so it names the account this request is sent with.
			const metadata = request.metadata(model.provider);
			const response = await retryTransientCompletion(
				async () => {
					const message = await completeSimple(
						model,
						{
							systemPrompt: [TOPICS_SYSTEM_PROMPT],
							messages: [{ role: "user", content: request.input, timestamp: Date.now() }],
						},
						{
							apiKey: registry.resolver(model, sessionId),
							sessionId,
							maxTokens: TOPICS_MAX_TOKENS,
							disableReasoning: true,
							temperature: 0,
							metadata,
							signal,
							oneOff: true,
						},
					);
					request.onUsage(message);
					return message;
				},
				{ signal, provider: model.provider, baseUrl: model.baseUrl },
			);
			if (response.stopReason !== "error" && response.stopReason !== "aborted") return textContent(response.content);
			logger.debug("topic-generator: response error", { ...context, error: response.errorMessage });
		} catch (error) {
			logger.debug("topic-generator: request failed", {
				...context,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return undefined;
}
