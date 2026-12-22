import {
	extractOpenAIWireCacheRoot,
	type OpenAICursorRole,
	type OpenAIWireApi,
} from "@oh-my-pi/pi-ai/providers/openai-wire-prefix";
import { logger } from "@oh-my-pi/pi-utils";

/** Per-request root fields that legitimately vary within a single sanctioned epoch. */
const EPOCH_TRANSIENT_ROOT_KEYS: Readonly<Record<string, true>> = {
	tool_choice: true,
	access_programs: true,
	reasoning: true,
	// Carried after the cached prefix by the fold model's `toolsOnly` ("tool-change") path without bumping sentFormEpoch.
	additional_tools: true,
};

export function isOpenAIWireApi(api: string): api is OpenAIWireApi {
	return api === "openai-responses" || api === "azure-openai-responses" || api === "openai-codex-responses";
}

function isSanctionedToolSubset(body: Readonly<Record<string, unknown>>, role: OpenAICursorRole): boolean {
	if (role === "fork" && Array.isArray(body.tools) && body.tools.length === 0) return true;
	return body.tool_choice !== undefined && body.tool_choice !== "auto";
}

/**
 * Verifies that outgoing OpenAI Responses / Codex wire roots stay unchanged within
 * `AgentSession.sentFormEpochFor(model)`. Never touches or freezes `body.input`.
 */
export class PrefixEpochGuard {
	readonly #committed = new Map<
		string,
		{ readonly epoch: number; readonly root: Record<string, unknown>; toolsCommitted: boolean }
	>();

	observe(args: {
		modelKey: string;
		epoch: number;
		body: Readonly<Record<string, unknown>>;
		role: OpenAICursorRole;
	}): void {
		const root = extractOpenAIWireCacheRoot(args.body);
		const existing = this.#committed.get(args.modelKey);
		const subset = isSanctionedToolSubset(args.body, args.role);

		if (args.role === "main") {
			if (!existing || existing.epoch !== args.epoch) {
				if (subset) delete root.tools;
				this.#committed.set(args.modelKey, { epoch: args.epoch, root, toolsCommitted: !subset });
				return;
			}
			if (!existing.toolsCommitted && !subset) {
				if (root.tools !== undefined) existing.root.tools = root.tools;
				existing.toolsCommitted = true;
			}
		} else if (!existing || existing.epoch !== args.epoch) {
			return;
		}

		const changedKeys: string[] = [];
		for (const key of new Set([...Object.keys(existing.root), ...Object.keys(root)])) {
			if (EPOCH_TRANSIENT_ROOT_KEYS[key]) continue;
			if (key === "tools" && (subset || !existing.toolsCommitted)) continue;
			if (!Bun.deepEquals(existing.root[key], root[key])) changedKeys.push(key);
		}
		if (changedKeys.length === 0) return;

		changedKeys.sort();
		if (args.role === "main") {
			if (subset) {
				if (existing.toolsCommitted && existing.root.tools !== undefined) root.tools = existing.root.tools;
				else delete root.tools;
			}
			this.#committed.set(args.modelKey, {
				epoch: args.epoch,
				root,
				toolsCommitted: !subset || existing.toolsCommitted,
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
