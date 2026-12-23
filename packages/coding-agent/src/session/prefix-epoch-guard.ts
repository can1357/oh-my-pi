import { claudeBillingHeaderPrefix } from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import {
	extractOpenAIWireCacheRoot,
	type OpenAICursorRole,
	type OpenAIWireApi,
} from "@oh-my-pi/pi-ai/providers/openai-wire-prefix";
import { logger } from "@oh-my-pi/pi-utils";

export type GuardedWireApi = OpenAIWireApi | "anthropic-messages";

/** Per-request OpenAI root fields that legitimately vary within a single sanctioned epoch. */
const OPENAI_EPOCH_TRANSIENT_ROOT_KEYS: Readonly<Record<string, true>> = {
	tool_choice: true,
	access_programs: true,
	// Carried after the cached prefix by the fold model's `toolsOnly` ("tool-change") path without bumping sentFormEpoch.
	additional_tools: true,
};

/** Anthropic Messages top-level fields excluded from the cache-defining prefix root. */
const ANTHROPIC_NON_CACHE_ROOT_KEYS: Readonly<Record<string, true>> = {
	messages: true,
	stream: true,
	max_tokens: true,
	metadata: true,
	temperature: true,
	top_p: true,
	top_k: true,
	stop_sequences: true,
	speed: true,
	service_tier: true,
	tool_choice: true,
	context_management: true,
	compaction: true,
	output_config: true,
	fallbacks: true,
	anthropic_beta: true,
	diagnostics: true,
};

export function isGuardedWireApi(api: string): api is GuardedWireApi {
	return (
		api === "openai-responses" ||
		api === "azure-openai-responses" ||
		api === "openai-codex-responses" ||
		api === "anthropic-messages"
	);
}

function stripAnthropicBillingHeader(system: unknown): unknown {
	if (!Array.isArray(system)) return system;
	return system.filter(
		block =>
			!(
				typeof block === "object" &&
				block !== null &&
				typeof (block as { text?: unknown }).text === "string" &&
				(block as { text: string }).text.startsWith(claudeBillingHeaderPrefix)
			),
	);
}

function extractWireCacheRoot(api: GuardedWireApi, body: Readonly<Record<string, unknown>>): Record<string, unknown> {
	if (api !== "anthropic-messages") return extractOpenAIWireCacheRoot(body);
	const root: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(body)) {
		if (ANTHROPIC_NON_CACHE_ROOT_KEYS[key] || value === undefined) continue;
		root[key] = key === "system" ? stripAnthropicBillingHeader(value) : value;
	}
	return root;
}

function isForcedToolChoice(toolChoice: unknown): boolean {
	if (toolChoice === undefined || toolChoice === "auto") return false;
	if (typeof toolChoice === "object" && toolChoice !== null && "type" in toolChoice) {
		return (toolChoice as { type?: unknown }).type !== "auto";
	}
	return true;
}

function isSanctionedToolSubset(
	api: GuardedWireApi,
	body: Readonly<Record<string, unknown>>,
	role: OpenAICursorRole,
): boolean {
	if (role === "fork") {
		if (Array.isArray(body.tools) && body.tools.length === 0) return true;
		// Anthropic omits `tools` entirely when a fork (e.g. `/btw`) sends an empty tool roster.
		if (api === "anthropic-messages" && body.tools === undefined) return true;
	}
	return isForcedToolChoice(body.tool_choice);
}

/**
 * Verifies that outgoing OpenAI Responses / Codex and Anthropic Messages wire roots stay
 * unchanged within `AgentSession.sentFormEpochFor(model)`. Never touches or freezes
 * `body.input` or `body.messages`.
 */
export class PrefixEpochGuard {
	readonly #committed = new Map<
		string,
		{ readonly epoch: number; readonly root: Record<string, unknown>; unforcedCommitted: boolean }
	>();

	observe(args: {
		api: GuardedWireApi;
		modelKey: string;
		epoch: number;
		body: Readonly<Record<string, unknown>>;
		role: OpenAICursorRole;
		/** When true, top-level OpenAI `reasoning` is pinned via `configuration_update` and must not mutate mid-epoch. */
		reasoningStable?: boolean;
	}): void {
		const isAnthropic = args.api === "anthropic-messages";
		const root = extractWireCacheRoot(args.api, args.body);
		const existing = this.#committed.get(args.modelKey);
		const forcedTool = isForcedToolChoice(args.body.tool_choice);
		const subset = isSanctionedToolSubset(args.api, args.body, args.role);
		// Anthropic's `disableThinkingIfToolChoiceForced` strips `thinking` on forced-tool turns.
		const thinkingSuppressed = isAnthropic && forcedTool;

		if (args.role === "main") {
			if (!existing || existing.epoch !== args.epoch) {
				if (subset) delete root.tools;
				if (thinkingSuppressed) delete root.thinking;
				this.#committed.set(args.modelKey, { epoch: args.epoch, root, unforcedCommitted: !subset });
				return;
			}
			if (!existing.unforcedCommitted && !subset) {
				if (root.tools !== undefined) existing.root.tools = root.tools;
				if (isAnthropic && root.thinking !== undefined) existing.root.thinking = root.thinking;
				existing.unforcedCommitted = true;
			}
		} else if (!existing || existing.epoch !== args.epoch) {
			return;
		}

		const changedKeys: string[] = [];
		for (const key of new Set([...Object.keys(existing.root), ...Object.keys(root)])) {
			if (!isAnthropic && OPENAI_EPOCH_TRANSIENT_ROOT_KEYS[key]) continue;
			if (!isAnthropic && key === "reasoning" && !args.reasoningStable) continue;
			if (key === "tools" && (subset || !existing.unforcedCommitted)) continue;
			if (isAnthropic && key === "thinking" && (thinkingSuppressed || !existing.unforcedCommitted)) continue;
			if (!Bun.deepEquals(existing.root[key], root[key])) changedKeys.push(key);
		}
		if (changedKeys.length === 0) return;

		changedKeys.sort();
		if (args.role === "main") {
			if (subset) {
				if (existing.unforcedCommitted && existing.root.tools !== undefined) root.tools = existing.root.tools;
				else delete root.tools;
			}
			if (thinkingSuppressed) {
				if (existing.unforcedCommitted && existing.root.thinking !== undefined) {
					root.thinking = existing.root.thinking;
				} else {
					delete root.thinking;
				}
			}
			this.#committed.set(args.modelKey, {
				epoch: args.epoch,
				root,
				unforcedCommitted: !subset || existing.unforcedCommitted,
			});
		}
		logger.warn("Unsanctioned wire prefix root mutation within active epoch", {
			modelKey: args.modelKey,
			epoch: args.epoch,
			role: args.role,
			changedKeys,
		});
	}

	reset(): void {
		this.#committed.clear();
	}
}
