/**
 * The model call that divides a chat into topics, on the models that title sessions.
 */
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import topicsSystemPrompt from "../prompts/system/topics-system.md" with { type: "text" };
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import type { AgentSession } from "../session/agent-session";
import { journalCompletion } from "../session/model-usage-journal";
import { completeSideRequest } from "../session/side-request";
import { textContent } from "../session/transcript/transcript-entry";
import { getTitleModels } from "./title-generator";

const TOPICS_SYSTEM_PROMPT = prompt.render(topicsSystemPrompt);

/** Room for one short line per section, and for a backend that thinks although told not to. */
const TOPICS_MAX_TOKENS = 2048;

/**
 * The reply to `input` of the first title model that answers, or `undefined` when none does. A local model
 * is an explicit no-billing choice and too small for this task, so selecting one means no topics.
 *
 * Runs under `owner`'s credentials, cost gate and credential redaction. The usage is recorded under `first`,
 * the first prompt sent, so neither the leaf moves nor can a discarded reply take the record along.
 */
export async function generateTopics(
	owner: AgentSession,
	input: string,
	signal: AbortSignal,
	first: string,
): Promise<string | undefined> {
	const { settings, sessionId } = owner;
	const models = getTitleModels(owner.modelRegistry, settings, owner.model);
	if (models[0]?.api === "local-inference") return undefined;
	const journal = journalCompletion(owner.sessionManager, {
		purpose: "topics",
		role: "tiny",
		usageOnly: true,
		under: first,
	});
	try {
		const response = await withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
			completeSideRequest(
				{
					settings,
					modelRegistry: owner.modelRegistry,
					// Credentials resolve under the session's own id, so topics use its sticky or pinned account.
					sessionId: () => sessionId,
					telemetry: () => owner.agent.telemetry,
					costGate: () => owner.costGate,
					prepareStreamOptions: (options, provider) => owner.prepareSimpleStreamOptions(options, provider),
					onUsage: message => journal?.(message),
				},
				{
					models: models.filter(model => model.api !== "local-inference"),
					systemPrompt: TOPICS_SYSTEM_PROMPT,
					prompt: input,
					maxTokens: TOPICS_MAX_TOKENS,
					temperature: 0,
					// A dedicated routing id keeps the request out of the conversation's provider state.
					routingSessionId: `${sessionId}-topics`,
					oneshotKind: "chat_topics",
					// Marks on a scroll bar never take a rationed slot the user's next prompt could be waiting for.
					avoidCappedProviders: true,
				},
				signal,
			),
		);
		return response && textContent(response.content);
	} catch (error) {
		logger.debug("topic-generator: request failed", {
			sessionId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}
