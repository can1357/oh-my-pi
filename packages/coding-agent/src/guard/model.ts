/**
 * The chat model behind the reviewer: the `guard` model role, which follows the `judge` role
 * and its fallback chain when unset, then the session's own model.
 */
import { type AssistantMessage, completeSimple, retryTransientCompletion, type UserMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { Effort, THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import { type Api, type Model, modelKind } from "@oh-my-pi/pi-catalog/types";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	type RoleChainCandidate,
	resolveRoleChain,
} from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { allowedJudgeCandidates } from "../judgment";
import { journalCompletion, type ModelUsageLedger } from "../session/model-usage-journal";
import { type GuardCompletion, type GuardCompletionRequest, type GuardModel, guardNote } from "./reviewer";
import type { GuardModelStatus } from "./types";

export interface GuardModelDeps {
	settings: Settings;
	registry: ModelRegistry;
	/** The session's active model: the last candidate, and the provider `models.offline` restricts to. */
	sessionModel(): Model | undefined;
	sessionId(): string | undefined;
	/** Where review completions are billed. */
	usageLedger(): Partial<ModelUsageLedger> | undefined;
	metadataResolver?(provider: string): Record<string, unknown> | undefined;
}

/** Room for the model's thinking and its JSON verdict. */
const REVIEW_MAX_TOKENS = 16_000;

/**
 * The reviewer's candidates in attempt order. Roles are read from the operator's layers only: a project
 * config, which the agent can write, must not pick the model that reviews the agent.
 */
function reviewerCandidates(deps: GuardModelDeps): RoleChainCandidate[] {
	const authority = deps.settings.grantAuthority();
	const pool = roleCandidatePool("guard", authority, deps.registry);
	const candidates: RoleChainCandidate[] = [];
	const routes = new Set<string>();
	const add = (candidate: RoleChainCandidate): void => {
		const route = formatModelStringWithRouting(candidate.model);
		if (routes.has(route)) return;
		routes.add(route);
		candidates.push(candidate);
	};
	for (const candidate of resolveRoleChain("guard", authority, pool)) add(candidate);
	const sessionModel = deps.sessionModel();
	if (sessionModel && modelKind(sessionModel) === "chat") add({ model: sessionModel, explicit: false });
	return allowedJudgeCandidates(candidates, authority, sessionModel);
}

function reviewEffort(candidate: RoleChainCandidate): Effort | undefined {
	const configured = THINKING_EFFORTS.find(effort => effort === candidate.thinkingLevel);
	return clampThinkingLevelForModel(candidate.model, configured ?? Effort.Low);
}

function replyText(message: AssistantMessage): string {
	let text = "";
	for (const block of message.content) {
		if (block.type === "text") text += block.text;
	}
	return text.trim();
}

/** Local servers use these, and some of their chat templates reject two user messages in a row. */
const ONE_USER_MESSAGE: ReadonlySet<Api> = new Set(["openai-completions", "ollama-chat"]);

/** Claude and OpenAI cache up to the end of a message, so the history gets its own, with a block for each step. */
export function reviewMessages(model: Model, { history, request }: GuardCompletionRequest): UserMessage[] {
	const messages = ONE_USER_MESSAGE.has(model.api) ? [[...history, request]] : [history, [request]];
	return messages.map(texts => ({
		role: "user",
		content: texts.map(text => ({ type: "text", text })),
		timestamp: Date.now(),
	}));
}

/** The reviewer model a session's guard consults. */
export function createGuardModel(deps: GuardModelDeps): GuardModel {
	const ask = async (
		candidate: RoleChainCandidate,
		request: GuardCompletionRequest,
		signal: AbortSignal,
	): Promise<GuardCompletion> => {
		const { model } = candidate;
		const sessionId = deps.sessionId();
		// The prompt carries the user's messages and instruction files: bill it, but keep it out of the journal.
		const journal = journalCompletion(deps.usageLedger(), {
			purpose: "guard",
			role: "guard",
			usageOnly: true,
		});
		const response = await retryTransientCompletion(
			() =>
				completeSimple(
					model,
					{
						systemPrompt: [request.system],
						messages: reviewMessages(model, request),
					},
					{
						apiKey: deps.registry.resolver(model, sessionId),
						sessionId,
						metadata: deps.metadataResolver?.(model.provider),
						signal,
						maxTokens: REVIEW_MAX_TOKENS,
						reasoning: reviewEffort(candidate),
						// Reviews keep no provider state, so a websocket would be opened for each one and never reused.
						preferWebsockets: false,
					},
				),
			{ signal, provider: model.provider, baseUrl: model.baseUrl, onAttempt: message => journal?.(message) },
		);
		if (response.stopReason === "aborted" || signal.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("guard review aborted");
		}
		if (response.stopReason === "error") {
			throw new AIError.ProviderResponseError(response.errorMessage ?? "unknown error", {
				provider: model.provider,
			});
		}
		return { text: replyText(response), model: formatModelString(model) };
	};

	return {
		status(): GuardModelStatus {
			const candidates = reviewerCandidates(deps);
			// A stored credential is enough here; `complete` resolves and refreshes the real key.
			const usable = candidates.find(candidate => deps.registry.hasConfiguredAuth(candidate.model));
			if (usable) {
				const { contextWindow } = usable.model;
				return { kind: "ok", model: formatModelString(usable.model), ...(contextWindow && { contextWindow }) };
			}
			const reason = candidates[0]
				? guardNote({ kind: "status-no-credential", model: formatModelString(candidates[0].model) })
				: guardNote({ kind: "status-no-model" });
			return { kind: "unavailable", reason };
		},
		async complete(request, signal) {
			let failure: unknown;
			for (const candidate of reviewerCandidates(deps)) {
				if (signal.aborted) break;
				if (!(await deps.registry.getApiKey(candidate.model, deps.sessionId(), { signal }))) {
					failure ??= new Error(`no credential for ${formatModelString(candidate.model)}`);
					continue;
				}
				try {
					return await ask(candidate, request, signal);
				} catch (error) {
					if (signal.aborted) throw error;
					failure = error;
				}
			}
			if (signal.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("guard review aborted");
			}
			throw failure ?? new Error("no reviewer model is available");
		},
	};
}
