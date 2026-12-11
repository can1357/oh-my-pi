import type {
	AssistantMessage,
	Context,
	DeveloperMessage,
	Message,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import {
	redactSensitiveCredentials,
	redactSensitiveInObject,
	withCredentialRedaction,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
import { dropReasoningDetailsEnvelopes } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import type { Settings } from "../config/settings";
import { collectMessageRegexSecretValues, obfuscateProviderContext } from "./message-transform";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { SecretValueSet } from "./placeholder";
import { collectJsonRegexSecretValues, mapJsonStrings } from "./placeholder-scan";
import { maskAssistantMessage, obfuscateProviderError } from "./provider-stream";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "./settings";

export interface SideCompletionBoundaryOptions {
	obfuscator: SecretObfuscator | undefined;
	settings?: Settings;
	/** Redact `context.systemPrompt` entries too (for callers injecting dynamic text into systemPrompt). */
	obfuscateSystemPrompt?: boolean;
	/** Mask the returned assistant message (default true). Set false when the caller parses JSON before redacting. */
	maskReply?: boolean;
}

/** Send-time snapshot produced by {@link prepareSideCompletionContext}. */
export interface PreparedSideCompletion {
	readonly context: Context;
	readonly obfuscator: SecretObfuscator | undefined;
	readonly wasObfuscating: boolean;
	readonly credentialRedaction: boolean;
}

function redactCredentialsInMessage(msg: Message): Message {
	if (msg.role === "user" || msg.role === "developer") {
		const userMsg = msg as UserMessage | DeveloperMessage;
		if (typeof userMsg.content === "string") {
			const redacted = redactSensitiveCredentials(userMsg.content);
			return redacted === userMsg.content ? msg : ({ ...userMsg, content: redacted } as Message);
		}
		let changed = false;
		const content = userMsg.content.map((block): UserMessage["content"][number] => {
			if (block.type === "text") {
				const redacted = redactSensitiveCredentials(block.text);
				if (redacted !== block.text) {
					changed = true;
					return { ...block, text: redacted };
				}
			}
			return block;
		});
		return (changed ? { ...userMsg, content } : userMsg) as Message;
	}

	if (msg.role === "toolResult") {
		const toolResultMsg = msg as ToolResultMessage;
		let changed = false;
		const content = toolResultMsg.content.map((block): ToolResultMessage["content"][number] => {
			if (block.type === "text") {
				const redacted = redactSensitiveCredentials(block.text);
				if (redacted !== block.text) {
					changed = true;
					return { ...block, text: redacted };
				}
			}
			return block;
		});
		return (changed ? { ...toolResultMsg, content } : toolResultMsg) as Message;
	}

	if (msg.role === "assistant") {
		const assistantMsg = msg as AssistantMessage;
		let changed = false;
		let replayStateChanged = false;
		const content = assistantMsg.content.map((block): AssistantMessage["content"][number] => {
			if (block.type === "text") {
				const redacted = redactSensitiveCredentials(block.text);
				if (redacted !== block.text) {
					changed = true;
					return { ...block, text: redacted };
				}
			} else if (block.type === "thinking") {
				const redacted = redactSensitiveCredentials(block.thinking);
				if (redacted !== block.thinking) {
					changed = true;
					replayStateChanged = true;
					return { ...block, thinking: redacted, thinkingSignature: undefined };
				}
			} else if (block.type === "toolCall" && block.arguments) {
				const { result: redactedArgs, changed: argsChanged } = redactSensitiveInObject(block.arguments);
				if (argsChanged) {
					changed = true;
					replayStateChanged = true;
					const castArgs =
						redactedArgs && typeof redactedArgs === "object" && !Array.isArray(redactedArgs)
							? (redactedArgs as Record<string, unknown>)
							: undefined;
					return {
						...block,
						arguments: castArgs,
						thoughtSignature: undefined,
					} as AssistantMessage["content"][number];
				}
			}
			return block;
		});
		if (!changed) return assistantMsg as Message;
		return {
			...assistantMsg,
			content: replayStateChanged ? dropReasoningDetailsEnvelopes(content) : content,
		} as Message;
	}

	return msg;
}

function redactCredentialsInContext(context: Context): Context {
	let messagesChanged = false;
	const messages = context.messages.map(msg => {
		const next = redactCredentialsInMessage(msg);
		if (next !== msg) messagesChanged = true;
		return next;
	});
	let systemChanged = false;
	const systemPrompt = context.systemPrompt?.map(block => {
		const next = redactSensitiveCredentials(block);
		if (next !== block) systemChanged = true;
		return next;
	});
	if (!messagesChanged && !systemChanged) return context;
	return {
		...context,
		...(messagesChanged ? { messages } : {}),
		...(systemChanged && systemPrompt ? { systemPrompt } : {}),
	};
}

/**
 * Snapshot the active secret boundary and prepare the outbound context before
 * executing a side completion. Applies both `SecretObfuscator` and (when scanner
 * mode is enabled) transport `redactSensitiveCredentials`, so callers that inspect
 * or journal `prepared.context` see the exact post-redaction payload sent on the wire.
 */
export function prepareSideCompletionContext(
	context: Context,
	options: SideCompletionBoundaryOptions,
): PreparedSideCompletion {
	const { obfuscator, settings } = options;
	const wasObfuscating = obfuscator?.obfuscates() === true;
	const credentialRedaction = settings ? isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)) : false;
	let safeContext = context;
	if (wasObfuscating && obfuscator) {
		safeContext = obfuscator.batch(() => {
			if (options.obfuscateSystemPrompt && context.systemPrompt?.length) {
				const sharedRegexSecretValues = collectMessageRegexSecretValues(obfuscator, context.messages);
				for (const block of context.systemPrompt) {
					for (const value of obfuscator.collectRegexSecretValuesForObfuscation(block)) {
						sharedRegexSecretValues.add(value);
					}
				}
				let nextContext = obfuscateProviderContext(obfuscator, context, sharedRegexSecretValues);
				let changed = false;
				const systemPrompt = nextContext.systemPrompt!.map(block => {
					const next = obfuscator.obfuscate(block, sharedRegexSecretValues);
					if (next !== block) changed = true;
					return next;
				});
				if (changed) nextContext = { ...nextContext, systemPrompt };
				return nextContext;
			}
			return obfuscateProviderContext(obfuscator, context);
		});
	}
	if (credentialRedaction) {
		safeContext = withCredentialRedaction(true, () => redactCredentialsInContext(safeContext));
	}
	return { context: safeContext, obfuscator, wasObfuscating, credentialRedaction };
}

/**
 * Execute a side completion using a pre-prepared {@link PreparedSideCompletion}
 * snapshot so pre-send inspection, wire redaction, and reply/error masking all share
 * one send-time obfuscator state.
 */
export async function completePreparedWithSecretBoundary(
	prepared: PreparedSideCompletion,
	run: (safeContext: Context, meta: PreparedSideCompletion) => Promise<AssistantMessage>,
	options?: Pick<SideCompletionBoundaryOptions, "maskReply">,
): Promise<AssistantMessage> {
	const { obfuscator, wasObfuscating, credentialRedaction } = prepared;
	try {
		const message = await withCredentialRedaction(credentialRedaction, () => run(prepared.context, prepared));
		return options?.maskReply !== false && wasObfuscating && obfuscator?.hasSecrets()
			? obfuscator.withOutputRedaction(() => maskAssistantMessage(obfuscator, message))
			: message;
	} catch (error) {
		throw wasObfuscating && obfuscator?.hasSecrets()
			? obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error))
			: error;
	}
}

/**
 * Wrap a non-streaming side completion with the same secret redaction boundary as
 * the main agent turn: obfuscate outbound context (and optional dynamic systemPrompt),
 * enforce `withCredentialRedaction` for transport credentials, and mask returned
 * messages or thrown provider errors.
 */
export async function completeWithSecretBoundary(
	context: Context,
	options: SideCompletionBoundaryOptions,
	run: (safeContext: Context, meta: PreparedSideCompletion) => Promise<AssistantMessage>,
): Promise<AssistantMessage> {
	const prepared = prepareSideCompletionContext(context, options);
	return completePreparedWithSecretBoundary(prepared, run, options);
}

export function obfuscateTextWithBoundary(obfuscator: SecretObfuscator | undefined, text: string): string {
	return obfuscator?.obfuscates() ? obfuscator.obfuscate(text) : text;
}

/**
 * Obfuscate multiple related strings (for example a dynamic system prompt and
 * user prompt) in one `obfuscator.batch()` using a shared regex collision set so
 * regex-detected secrets in one text cannot collide with friendly names in another.
 */
export function obfuscateTextsWithBoundary<const T extends readonly (string | undefined)[]>(
	obfuscator: SecretObfuscator | undefined,
	texts: T,
): { [K in keyof T]: T[K] extends undefined ? undefined : T[K] extends string ? string : string | undefined } {
	if (!obfuscator?.obfuscates()) {
		return texts as unknown as {
			[K in keyof T]: T[K] extends undefined ? undefined : T[K] extends string ? string : string | undefined;
		};
	}
	return obfuscator.batch(() => {
		const sharedRegexSecretValues = new SecretValueSet();
		for (const text of texts) {
			if (text === undefined) continue;
			for (const value of obfuscator.collectRegexSecretValuesForObfuscation(text)) {
				sharedRegexSecretValues.add(value);
			}
		}
		return texts.map(text =>
			text === undefined ? undefined : obfuscator.obfuscate(text, sharedRegexSecretValues),
		) as unknown as {
			[K in keyof T]: T[K] extends undefined ? undefined : T[K] extends string ? string : string | undefined;
		};
	});
}

export function obfuscateValueWithBoundary<T>(obfuscator: SecretObfuscator | undefined, value: T): T {
	if (!obfuscator?.obfuscates()) return value;
	return obfuscator.batch(() => {
		const sharedRegexSecretValues = collectJsonRegexSecretValues(obfuscator, value as JsonValue);
		return mapJsonStrings(value as JsonValue, text => obfuscator.obfuscate(text, sharedRegexSecretValues)) as T;
	});
}
