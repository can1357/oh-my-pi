/**
 * Helper for wiring the `compact` action of an {@link ExtensionContext}.
 *
 * Extension-facing APIs accept `string | CompactOptions`, but `AgentSession.compact`
 * takes two positional arguments `(instructions, options)`. This helper splits the
 * union so the same adapter can be reused by print-mode, rpc-mode, and the executor.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import type { CompactOptions } from "./types";

interface CompactableSession {
	compact(instructions?: string, options?: CompactOptions): Promise<unknown>;
}

/**
 * The options a host passes on for an extension's `compact` call: marked as an extension request
 * ({@link CompactOptions.extensionRequest}), with a string call's instructions carried in the marker. Every host binding
 * of the action goes through it, so the session can hold the compaction after a refused run.
 */
export function extensionCompactOptions(instructionsOrOptions: string | CompactOptions | undefined): CompactOptions {
	return typeof instructionsOrOptions === "string"
		? { extensionRequest: { instructions: instructionsOrOptions } }
		: { ...instructionsOrOptions, extensionRequest: {} };
}

export async function runExtensionCompact(
	session: CompactableSession,
	instructionsOrOptions: string | CompactOptions | undefined,
): Promise<void> {
	await session.compact(undefined, extensionCompactOptions(instructionsOrOptions));
}

interface SetModelCapableSession {
	modelRegistry: { getApiKey(model: Model): Promise<string | undefined> };
	setModel(model: Model): Promise<unknown>;
}

/**
 * Helper for wiring the `setModel` action of an {@link ExtensionContext}.
 *
 * Returns false when no API key is available for the requested model.
 */
export async function runExtensionSetModel(session: SetModelCapableSession, model: Model): Promise<boolean> {
	const key = await session.modelRegistry.getApiKey(model);
	if (!key) return false;
	await session.setModel(model);
	return true;
}
