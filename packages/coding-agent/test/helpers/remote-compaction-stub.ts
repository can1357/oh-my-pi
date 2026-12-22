import { vi } from "bun:test";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";

function remoteUsage(model: Model, cost: number): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/**
 * Makes every compaction a remote one (OpenAI `/responses/compact` or V2 streaming) that bypasses `completeImpl`:
 * it admits its request through `beforeDispatch` as it sends it, reporting a refusal through `onDispatchRefusal`,
 * and reports the request's priced usage, costing `cost`, through `onRemoteUsage`.
 * @returns the `provider/id` of each compaction model whose request went out.
 */
export function stubRemoteCompaction(cost: number): string[] {
	const sent: string[] = [];
	vi.spyOn(compactionModule, "compact").mockImplementation(
		async (preparation, model, _apiKey, _customInstructions, _signal, options) => {
			try {
				options?.beforeDispatch?.();
			} catch (error) {
				options?.onDispatchRefusal?.(error);
				throw error;
			}
			sent.push(`${model.provider}/${model.id}`);
			options?.onRemoteUsage?.(remoteUsage(model, cost));
			return {
				summary: "remote compaction summary",
				shortSummary: "remote compaction summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: 42,
			};
		},
	);
	return sent;
}
