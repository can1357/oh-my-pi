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
	type AgentOperationOwner,
	resolveTelemetry,
	type StreamFn,
	type ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import {
	CompactionCancelledError,
	generateHandoffFromContext,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { markSideRequestStart } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { DispatchRefusalRecord } from "@oh-my-pi/pi-ai/utils/transport-fetch";
import { modelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger, Snowflake } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import { obfuscateProviderContext } from "../../secrets/message-transform";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { cfgCompactionHandoffSaveToDisk, cfgCompactionHandoffTimeoutSeconds } from "../context-settings";
import { journalCompletion } from "../model-usage-journal";
import type { SessionManager } from "../session-manager";

function createHandoffFileName(date = new Date()): string {
	const fileTimestamp = date.toISOString().replace(/[:.]/g, "-");
	return `handoff-${fileTimestamp}.md`;
}

/** Restore an accepted memory refusal before considering a later cancellation. */
function throwIfHandoffStopped(signal: AbortSignal, memoryRefusal: DispatchRefusalRecord): void {
	memoryRefusal.throwIfRefused();
	if (signal.aborted) throw new CompactionCancelledError(undefined, { cause: signal.reason });
}

/** A fired deadline is a failure, not a cancel, so automatic maintenance moves on to its next method. */
function throwIfHandoffTimedOut(deadline: AbortSignal | undefined, timeoutSeconds: number): void {
	if (deadline?.aborted) {
		throw new Error(`Handoff timed out after ${timeoutSeconds}s (compaction.handoffTimeoutSeconds)`);
	}
}

/**
 * The input authority a maintenance pass captured when it started: the handoff stops once `signal` aborts or
 * `canStart()` returns false, and another request cannot renew an expired pass. Any {@link AgentOperationOwner} is
 * one (such as `SpeculativeLaunchAuthorizer.owner`); a host without one builds it from the signal that cancels its
 * pass and a check of whether the pass may still start a model call.
 */
export type MaintenanceOwner = Pick<AgentOperationOwner, "signal" | "canStart">;

/** Request snapshot and cancellation owned by the compaction pass. */
export interface HandoffGenerationOptions {
	model: Model;
	signal: AbortSignal;
	messages?: readonly AgentMessage[];
	autoTriggered?: boolean;
	/** Sees every provider attempt's response, billed or failed, beside the spend journal. */
	onAttempt?: (message: AssistantMessage) => void;
	/** Authority captured by the owning maintenance pass. */
	owner: MaintenanceOwner;
	/** The compaction pass's shared memory refusal record, read before cancellation or result projection. */
	memoryRefusal: DispatchRefusalRecord;
}

/** Capabilities borrowed from the owning AgentSession. */
export interface SessionHandoffHost {
	agent: Agent;
	sessionManager: SessionManager;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sideStreamFn: StreamFn;
	/**
	 * Admits the handoff against the live prompt it sends, a per-turn override included. A refusal, the returned
	 * send-time check's included, is recorded through `onRefusal` before it is thrown.
	 */
	prepareMemoryRequest(signal?: AbortSignal, onRefusal?: (error: unknown) => void): Promise<() => void>;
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
		{
			model,
			signal: cancelSignal,
			messages,
			autoTriggered,
			onAttempt,
			memoryRefusal,
			owner,
		}: HandoffGenerationOptions,
	): Promise<string | undefined> {
		const timeoutSeconds = cfgCompactionHandoffTimeoutSeconds.get(this.#host.settings);
		const deadline = timeoutSeconds > 0 ? AbortSignal.timeout(timeoutSeconds * 1000) : undefined;
		const signal = AbortSignal.any([cancelSignal, owner.signal, ...(deadline ? [deadline] : [])]);
		const assertOwned = (): void => {
			throwIfHandoffStopped(cancelSignal, memoryRefusal);
			if (owner.signal.aborted) throw new CompactionCancelledError(undefined, { cause: owner.signal.reason });
			if (!owner.canStart()) throw new CompactionCancelledError();
		};
		try {
			assertOwned();

			const cacheSessionId = this.#host.sessionId();
			const handoffPromptText = renderHandoffPrompt(this.#host.obfuscateTextForProvider(customInstructions));
			const memoryReady = await this.#host.prepareMemoryRequest(signal, memoryRefusal.refuse);
			assertOwned();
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
			assertOwned();
			if (!apiKey) throw new Error(`No API key for ${model.provider}`);
			const handoffLlmMessages = await this.#host.convertMessagesToLlm(handoffSnapshot, signal, model);
			assertOwned();
			// The live system prompt and request shaping, as the main turn sends them: the handoff is one
			// more turn over the same prefix.
			const sideSessionId = `${cacheSessionId}:side:${Snowflake.next()}`;
			const handoffContext = await this.#host.agent.buildSideRequestContext(handoffLlmMessages, undefined, signal);
			assertOwned();
			memoryReady();
			const admit = (): void => {
				assertOwned();
				memoryReady();
			};
			const handoffRequest = this.#host.prepareConversationRequest(
				model,
				handoffContext,
				this.#host.sideRequestOptions(model, sideSessionId, {
					preferWebsockets: false,
					initiatorOverride: "agent",
					signal,
					beforeDispatch: admit,
				}),
			);
			assertOwned();
			let handoffText: string;
			try {
				handoffText = await generateHandoffFromContext(
					obfuscateProviderContext(this.#host.obfuscator(), handoffRequest.context),
					model,
					{
						streamOptions: handoffRequest.options,
						completeImpl: async (requestModel, requestContext, requestOptions) => {
							admit();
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
					},
				);
			} finally {
				this.#host.releaseSideSession(sideSessionId);
			}

			assertOwned();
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

			assertOwned();
			return handoffText;
		} catch (error) {
			assertOwned();
			throwIfHandoffTimedOut(deadline, timeoutSeconds);
			throw error;
		}
	}
}
