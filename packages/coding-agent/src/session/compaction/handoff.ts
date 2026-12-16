/**
 * Handoff document compaction driver (`handoff`).
 *
 * Reads the active model's cached conversation prefix (`requiresWarmPrefix: true`)
 * via a cache-friendly oneshot LLM call so idle compaction fires on the idle
 * timer before prompt-cache expiry. Committing the resulting document as a
 * compaction entry is owned by `SessionMaintenance`.
 */

import * as path from "node:path";
import {
	type Agent,
	type AgentMessage,
	resolveTelemetry,
	type StreamFn,
	type ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	generateHandoffFromContext,
	type NumberCheckReport,
	renderHandoffPrompt,
	SummaryNumberCheck,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger, ptree, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import { obfuscateProviderContext } from "../../secrets/message-transform";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import {
	cfgCompactionHandoffSaveToDisk,
	cfgCompactionHandoffTimeoutSeconds,
	cfgCompactionNumberCheck,
} from "../context-settings";
import { journalCompletion } from "../model-usage-journal";
import type { SessionManager } from "../session-manager";

function createHandoffFileName(date = new Date()): string {
	const fileTimestamp = date.toISOString().replace(/[:.]/g, "-");
	return `handoff-${fileTimestamp}.md`;
}

function throwIfHandoffAborted(signal: AbortSignal): void {
	if (signal.aborted) throw new CompactionCancelledError(undefined, { cause: signal.reason });
}

/** A fired deadline is a failure, not a cancel, so automatic maintenance moves on to its next method. */
function throwIfHandoffTimedOut(deadline: AbortSignal | undefined, timeoutSeconds: number): void {
	if (deadline?.aborted) {
		throw new Error(`Handoff timed out after ${timeoutSeconds}s (compaction.handoffTimeoutSeconds)`);
	}
}

/** Request snapshot and cancellation owned by the compaction pass. */
export interface HandoffGenerationOptions {
	model: Model;
	signal: AbortSignal;
	messages?: readonly AgentMessage[];
	autoTriggered?: boolean;
	/** Sees every provider attempt's response, billed or failed, beside the spend journal. */
	onAttempt?: (message: AssistantMessage) => void;
}

/** A generated handoff document, with the number check's findings when it ran and found any. */
export interface HandoffDocument {
	text: string;
	/** Numbers the document gave that its input never showed, when `compaction.numberCheck` found any. */
	numberCheck?: NumberCheckReport;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionHandoffHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sideStreamFn: StreamFn;
	obfuscator(): SecretObfuscator | undefined;
	thinkingLevel(): ThinkingLevel | undefined;
	sessionId(): string;
	obfuscateTextForProvider(text: string | undefined): string | undefined;
	convertMessagesToLlm(messages: AgentMessage[], signal: AbortSignal | undefined, model: Model): Promise<Message[]>;
	/** See `AgentSession.sideRequestOptions`. */
	sideRequestOptions(model: Model, sessionId: string, request?: SimpleStreamOptions): SimpleStreamOptions;
	/** See `AgentSession.prepareConversationRequest`. */
	prepareConversationRequest(
		model: Model,
		context: Context,
		options: SimpleStreamOptions,
	): { context: Context; options: SimpleStreamOptions };
	/** See `AgentSession.releaseSideSession`. */
	releaseSideSession(sessionId: string): void;
}

/** Generates handoff documents with a cache-friendly oneshot LLM call. */
export class SessionHandoff {
	readonly #host: SessionHandoffHost;

	constructor(host: SessionHandoffHost) {
		this.#host = host;
	}

	/**
	 * Generate a handoff document with a oneshot LLM call.
	 *
	 * The request is built through the same pipeline a live turn uses so the
	 * oneshot reads the provider prompt cache the main turn populated. The
	 * caller (SessionMaintenance) commits the returned document as a compaction
	 * entry; this method rewrites no history.
	 *
	 * Auto generation returns undefined for unusable output so maintenance can try its next method.
	 */
	async generateDocument(
		customInstructions: string | undefined,
		{ model, signal: cancelSignal, messages, autoTriggered, onAttempt }: HandoffGenerationOptions,
	): Promise<HandoffDocument | undefined> {
		const timeoutSeconds = cfgCompactionHandoffTimeoutSeconds.get(this.#host.settings);
		const deadline = timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
		const signal = ptree.combineSignals(cancelSignal, deadline) ?? cancelSignal;
		try {
			throwIfHandoffAborted(cancelSignal);

			const cacheSessionId = this.#host.sessionId();
			const handoffPromptText = renderHandoffPrompt(this.#host.obfuscateTextForProvider(customInstructions));
			const handoffPrompt: AgentMessage = {
				role: "user",
				content: [{ type: "text", text: handoffPromptText }],
				attribution: "agent",
				timestamp: Date.now(),
			};
			markSideRequestStart(handoffPrompt);
			const handoffSnapshot: AgentMessage[] = [...(messages ?? this.#host.agent.state.messages), handoffPrompt];
			const journal = journalCompletion(this.#host.sessionManager, {
				purpose: "compaction:handoff",
				usageOnly: true,
			});
			const apiKey = await this.#host.modelRegistry.getApiKey(model, cacheSessionId);
			if (!apiKey) throw new Error(`No API key for ${model.provider}`);
			const handoffLlmMessages = await this.#host.convertMessagesToLlm(handoffSnapshot, signal, model);
			// The live system prompt and request shaping, as the main turn sends them: the handoff is one
			// more turn over the same prefix.
			const sideSessionId = `${cacheSessionId}:side:${Snowflake.next()}`;
			const handoffRequest = this.#host.prepareConversationRequest(
				model,
				await this.#host.agent.buildSideRequestContext(handoffLlmMessages, undefined, signal),
				this.#host.sideRequestOptions(model, sideSessionId, {
					preferWebsockets: false,
					initiatorOverride: "agent",
					signal,
				}),
			);
			throwIfHandoffAborted(cancelSignal);
			// Checked in the provider's (obfuscated) text space, where both the
			// document and its input live.
			const numberCheck = cfgCompactionNumberCheck.get(this.#host.settings) ? new SummaryNumberCheck() : undefined;
			let handoffText: string;
			try {
				handoffText = await generateHandoffFromContext(
					obfuscateProviderContext(this.#host.obfuscator(), handoffRequest.context),
					model,
					{
						streamOptions: handoffRequest.options,
						completeImpl: async (requestModel, requestContext, requestOptions) => {
							const stream = await this.#host.sideStreamFn(requestModel, requestContext, requestOptions);
							const message = await stream.result();
							journal?.(message);
							onAttempt?.(message);
							return message;
						},
						telemetry: resolveTelemetry(this.#host.agent.telemetry, cacheSessionId),
						thinkingLevel: this.#host.thinkingLevel(),
						// One more turn over the live conversation: keep its reasoning.
						conversationShaped: modelsAreEqual(model, this.#host.agent.state.model),
						numberCheck,
					},
				);
			} finally {
				this.#host.releaseSideSession(sideSessionId);
			}

			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			const failure = !handoffText?.trim()
				? "no content"
				: !/^## Goal[ \t]*\r?$/m.test(handoffText)
					? "an invalid document"
					: undefined;
			if (failure) {
				logger.warn(`Handoff generation produced ${failure}`, {
					providerSessionId: cacheSessionId,
					autoTriggered: autoTriggered ?? false,
				});
				if (autoTriggered) {
					return undefined;
				}
				throw new Error(`Handoff generation produced ${failure}`);
			}

			if (autoTriggered && cfgCompactionHandoffSaveToDisk.get(this.#host.settings)) {
				const artifactsDir = this.#host.sessionManager.getArtifactsDir();
				if (artifactsDir) {
					const handoffFilePath = path.join(artifactsDir, createHandoffFileName());
					try {
						await Bun.write(handoffFilePath, `${handoffText}\n`);
					} catch (error) {
						logger.warn("Failed to save handoff document to disk", {
							path: handoffFilePath,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				} else {
					logger.debug("Skipping handoff document save because session is not persisted");
				}
			}

			throwIfHandoffAborted(cancelSignal);
			return { text: handoffText, ...(numberCheck?.report ? { numberCheck: numberCheck.report } : {}) };
		} catch (error) {
			throwIfHandoffAborted(cancelSignal);
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			throw error;
		}
	}
}
