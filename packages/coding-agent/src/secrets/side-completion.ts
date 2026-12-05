import { AsyncLocalStorage } from "node:async_hooks";
import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import {
	redactSensitiveCredentials,
	redactSensitiveCredentialsInMessages,
	withCredentialRedaction,
} from "@oh-my-pi/pi-ai/providers/transform-messages";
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

function redactCredentialsInContext(context: Context): Context {
	const messages = redactSensitiveCredentialsInMessages(context.messages);
	const messagesChanged = messages !== context.messages;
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

export type ScopedSideCompletionBoundary = (
	context: Context,
	run: (safeContext: Context, meta: PreparedSideCompletion) => Promise<AssistantMessage>,
	options?: Pick<SideCompletionBoundaryOptions, "obfuscateSystemPrompt" | "maskReply">,
) => Promise<AssistantMessage>;

const scopedSideCompletionBoundary = new AsyncLocalStorage<ScopedSideCompletionBoundary>();

/**
 * Scope a narrow, one-way side-completion boundary (outbound obfuscation and reply/error
 * masking only, never `.deobfuscate()`) to internal callers such as bundled custom commands
 * without exposing `SecretObfuscator` or `Settings` on public command contexts.
 */
export function withScopedSideCompletionBoundary<T>(boundary: ScopedSideCompletionBoundary, fn: () => T): T {
	return scopedSideCompletionBoundary.run(boundary, fn);
}

/** Return the active scoped side-completion boundary, if any. */
export function getScopedSideCompletionBoundary(): ScopedSideCompletionBoundary | undefined {
	return scopedSideCompletionBoundary.getStore();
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
