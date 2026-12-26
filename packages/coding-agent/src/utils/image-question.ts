import { instrumentedCompleteSimple, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import { resolvedApiKeyBearer, seedApiKeyResolver } from "@oh-my-pi/pi-ai/auth-retry";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { type Api, type AssistantMessage, completeSimple, type Model, type Usage } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import {
	expandRoleAlias,
	extractExplicitThinkingSelector,
	getModelMatchPreferences,
	resolveModelFromString,
} from "../config/model-resolver";
import imageQuestionSystemPromptTemplate from "../prompts/tools/image-question-system.md" with { type: "text" };
import { journalCompletion } from "../session/model-usage-journal";
import { concreteThinkingLevel, resolveThinkingLevelForModel, toReasoningEffort } from "../thinking/levels";
import type { ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import type { LoadedImageInput } from "./image-loading";
import {
	resolveImageFallbackModels,
	resolveImageQuestionRouting,
	selectCheapestVisionModel,
} from "./image-fallback-routing";

import { cfgImagesBlockImages } from "../modes/settings";
import { cfgImagesQuestionTimeoutMs } from "../tools/settings";

/** Vision-capable model selected for an explicit image question. */
export interface ResolvedImageQuestionModel {
	model: Model<Api>;
	selectedPattern: string | undefined;
}

/** Text and accounting returned by one explicit image question. */
export interface ImageQuestionResult {
	text: string;
	model: string;
	usage: Usage;
}

/**
 * Resolve the vision model used by `read <image>?q=<question>`. Offline mode
 * (`models.offline`) keeps every candidate on the active model's provider.
 * Default `images.fallbackRouting: configured` uses only `@vision`, `@default`,
 * and the active model. Legacy `images.questionRouting: active` still allows
 * only the active model.
 */
export async function resolveImageQuestionModel(session: ToolSession): Promise<ResolvedImageQuestionModel> {
	const activeModelPattern = session.getActiveModelString?.() ?? session.getModelString?.();
	const routing = resolveImageQuestionRouting(session.settings);
	if (routing === "active") {
		const active = session.getActiveModel?.();
		if (!active) {
			throw new ToolError(
				"Image questions are limited to the active model (images.questionRouting=active), and it could not be resolved.",
			);
		}
		if (!sendsImageInputOnWire(active)) {
			throw new ToolError(
				`Active model ${active.provider}/${active.id} does not support image input, and images.questionRouting=active keeps image questions on the active model.`,
			);
		}
		return { model: active, selectedPattern: activeModelPattern };
	}

	const modelRegistry = session.modelRegistry;
	if (!modelRegistry) {
		throw new ToolError("Model registry is unavailable for image questions.");
	}

	// Offline mode reads only the active provider's catalog; an empty one reaches the offline error below.
	const offline = cfgOffline.get(session.settings);
	const offlineProvider = offline ? session.getActiveModel?.()?.provider : undefined;
	let availableModels: Model<Api>[] = [];
	if (!offline) {
		availableModels = await resolveImageFallbackModels(modelRegistry, session.settings, { offline: false });
		if (availableModels.length === 0) {
			throw new ToolError("No models available for image questions.");
		}
	} else if (offlineProvider) {
		availableModels = await resolveImageFallbackModels(modelRegistry, session.settings, {
			offline: true,
			activeProvider: offlineProvider,
		});
	}

	const matchPreferences = getModelMatchPreferences(session.settings);
	const resolvePattern = (pattern: string | undefined): Model<Api> | undefined => {
		if (!pattern) return undefined;
		const expanded = expandRoleAlias(pattern, session.settings);
		return resolveModelFromString(expanded, availableModels, matchPreferences);
	};

	let model: Model<Api> | undefined;
	let selectedPattern: string | undefined;
	for (const pattern of ["@vision", "@default", activeModelPattern]) {
		const resolved = resolvePattern(pattern);
		if (resolved && sendsImageInputOnWire(resolved)) {
			model = resolved;
			selectedPattern = pattern;
			break;
		}
	}

	if (!model && routing === "auto") {
		model = selectCheapestVisionModel(availableModels);
	}

	if (!model && offline) {
		throw new ToolError(
			offlineProvider
				? `Offline mode (models.offline) keeps image questions on the active model's provider (${offlineProvider}), which has no image-capable model.`
				: "Offline mode (models.offline) keeps image questions on the active model's provider, and there is no active model.",
		);
	}
	if (!model) {
		const textOnly = resolvePattern("@vision") ?? resolvePattern("@default") ?? resolvePattern(activeModelPattern);
		if (routing === "configured") {
			throw new ToolError(
				textOnly
					? `None of the models you chose have vision capabilities (${textOnly.provider}/${textOnly.id} cannot see images). Set modelRoles.vision to a vision-capable model, or set images.fallbackRouting to auto.`
					: "None of the models you chose have vision capabilities. Set modelRoles.vision to a vision-capable model, or set images.fallbackRouting to auto.",
			);
		}
		if (!textOnly) throw new ToolError("Unable to resolve a model for image questions.");
		throw new ToolError(
			`Resolved model ${textOnly.provider}/${textOnly.id} does not support image input. Configure a vision-capable model for modelRoles.vision.`,
		);
	}

	return { model, selectedPattern };
}

/** Ask the resolved vision model a question about an already-loaded image. */
export async function askImageQuestion(
	session: ToolSession,
	resolved: ResolvedImageQuestionModel,
	image: LoadedImageInput,
	question: string,
	signal: AbortSignal | undefined,
	completeImpl: typeof completeSimple = completeSimple,
): Promise<ImageQuestionResult> {
	if (cfgImagesBlockImages.get(session.settings)) {
		throw new ToolError(
			"Image submission is disabled by settings (images.blockImages=true). Disable it to ask about images.",
		);
	}

	const { model, selectedPattern } = resolved;
	const useSessionKey = resolveImageQuestionRouting(session.settings) === "active" && session.getApiKey;
	if (!useSessionKey && !session.modelRegistry) {
		throw new ToolError("Model registry is unavailable for image questions.");
	}
	const apiKey = useSessionKey
		? await useSessionKey(model)
		: session.modelRegistry?.resolver(model, session.getSessionId?.() ?? undefined);
	const initialKey =
		typeof apiKey === "function" ? await apiKey({ lastChance: false, error: undefined, signal }) : apiKey;
	if (!resolvedApiKeyBearer(initialKey)) {
		throw new ToolError(
			`No API key available for ${model.provider}/${model.id}. Configure credentials for this provider or choose another vision-capable model.`,
		);
	}

	const telemetry = resolveTelemetry(session.getTelemetry?.(), session.getSessionId?.() ?? undefined);
	const timeoutMs = cfgImagesQuestionTimeoutMs.get(session.settings);
	const hasTimeout = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0;
	const timeoutSignal = hasTimeout ? AbortSignal.timeout(timeoutMs) : undefined;
	const effectiveSignal = timeoutSignal ? (signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal) : signal;
	const timedOut = (): boolean => Boolean(timeoutSignal?.aborted) && !signal?.aborted;
	const formatTimeoutMessage = (): string => {
		const seconds = timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}` : (timeoutMs / 1000).toFixed(1);
		return `Image question timed out after ${seconds}s. Increase images.questionTimeoutMs (currently ${timeoutMs}ms; 0 disables) or check the vision model provider.`;
	};

	const configuredThinking = concreteThinkingLevel(
		extractExplicitThinkingSelector(selectedPattern, session.settings, {
			isLiteralModelId: (provider, id) =>
				provider !== undefined
					? model.provider === provider && model.id === id
					: model.id.toLowerCase() === id.toLowerCase(),
		}),
	);
	const reasoning = toReasoningEffort(resolveThinkingLevelForModel(model, configuredThinking));

	session.costGate?.admit();
	const journal = journalCompletion(session.sessionManager, { purpose: "image-question" });
	let response: AssistantMessage;
	try {
		response = await instrumentedCompleteSimple(
			model,
			{
				systemPrompt: [prompt.render(imageQuestionSystemPromptTemplate)],
				messages: [
					{
						role: "user",
						content: [
							{ type: "image", data: image.data, mimeType: image.mimeType },
							{ type: "text", text: question },
						],
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: typeof apiKey === "function" ? seedApiKeyResolver(initialKey, apiKey) : apiKey,
				signal: effectiveSignal,
				reasoning,
			},
			{ telemetry, oneshotKind: "image_question", completeImpl },
		);
		session.costGate?.record(response.usage.cost.total);
		journal?.(response, question);
	} catch (error) {
		if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
			if (timedOut()) throw new ToolError(formatTimeoutMessage());
		}
		throw error;
	}

	if (response.stopReason === "error") {
		throw new ToolError(response.errorMessage ?? "Image question request failed.");
	}
	if (response.stopReason === "aborted") {
		if (timedOut()) throw new ToolError(formatTimeoutMessage());
		throw new ToolError("Image question request aborted.");
	}

	const text = extractTextContent(response);
	if (!text) {
		throw new ToolError("Vision model returned no text output.");
	}

	return {
		text,
		model: `${model.provider}/${model.id}`,
		usage: response.usage,
	};
}
