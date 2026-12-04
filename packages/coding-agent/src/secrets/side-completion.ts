import type { AssistantMessage, Context } from "@oh-my-pi/pi-ai";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type { Settings } from "../config/settings";
import { obfuscateProviderContext } from "./message-transform";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { mapJsonStrings } from "./placeholder-scan";
import { maskAssistantMessage, obfuscateProviderError } from "./provider-stream";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "./settings";

export interface SideCompletionBoundaryOptions {
	obfuscator: SecretObfuscator | undefined;
	settings?: Settings;
	/** Redact `context.systemPrompt` entries too (for callers injecting dynamic text into systemPrompt). */
	obfuscateSystemPrompt?: boolean;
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
	run: (safeContext: Context) => Promise<AssistantMessage>,
): Promise<AssistantMessage> {
	const { obfuscator, settings } = options;
	const wasObfuscating = obfuscator?.obfuscates() === true;
	let safeContext = context;
	if (wasObfuscating) {
		safeContext = obfuscator.batch(() => {
			let nextContext = obfuscateProviderContext(obfuscator, context);
			if (options.obfuscateSystemPrompt && nextContext.systemPrompt?.length) {
				let changed = false;
				const systemPrompt = nextContext.systemPrompt.map(block => {
					const next = obfuscator.obfuscate(block);
					if (next !== block) changed = true;
					return next;
				});
				if (changed) nextContext = { ...nextContext, systemPrompt };
			}
			return nextContext;
		});
	}
	try {
		const message = await withCredentialRedaction(
			settings ? isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)) : false,
			() => run(safeContext),
		);
		return wasObfuscating && obfuscator?.hasSecrets()
			? obfuscator.withOutputRedaction(() => maskAssistantMessage(obfuscator, message))
			: message;
	} catch (error) {
		throw wasObfuscating && obfuscator?.hasSecrets()
			? obfuscator.withOutputRedaction(() => obfuscateProviderError(obfuscator, error))
			: error;
	}
}

export function obfuscateTextWithBoundary(obfuscator: SecretObfuscator | undefined, text: string): string {
	return obfuscator?.obfuscates() ? obfuscator.obfuscate(text) : text;
}

export function obfuscateValueWithBoundary<T>(obfuscator: SecretObfuscator | undefined, value: T): T {
	if (!obfuscator?.obfuscates()) return value;
	return obfuscator.batch(() => mapJsonStrings(value as JsonValue, text => obfuscator.obfuscate(text)) as T);
}
