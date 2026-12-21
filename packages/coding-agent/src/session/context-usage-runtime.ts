import { type CompactionSettings, resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	computeCompactionBoundaries,
	computeContextBreakdown,
	type CompactionBoundaries,
	type ContextBreakdown,
	type ContextSavingsEstimate,
} from "./context-usage";
import type { ContextBreakdown as RpcContextBreakdown } from "../modes/rpc/wire/rpc-wire.generated";
import { logger } from "@oh-my-pi/pi-utils";
import type { ScopeLike } from "../config/registry";
import { cfgImagesEvictionStep } from "../modes/settings";
import type { AgentSession } from "./agent-session";
import { resolveSpeculationMethod } from "./compaction";
import { estimateInlineSavings } from "./snapcompact-inline";
import { resolveModelCompactionSettings } from "./model-compaction-threshold";
import { resolveSpeculationLeadTokens } from "./speculation-lead";

import { cfgSnapcompactShape, cfgSnapcompactSystemPrompt, cfgSnapcompactToolResults } from "./context-settings";

/** Resolve session policy before handing pure boundary arithmetic to the UI. */
export function getSessionCompactionBoundaries(
	settings: ScopeLike,
	contextWindow: number,
	model?: Model | null,
): CompactionBoundaries | null {
	if (!(contextWindow > 0)) return null;
	const configured = resolveModelCompactionSettings(settings, model);
	const compaction: CompactionSettings = configured;
	if (!compaction.enabled || compaction.strategy === "off") return null;
	const threshold = resolveThresholdTokens(contextWindow, compaction);
	if (!(threshold > 0) || threshold > contextWindow) return null;
	const speculates = configured.asyncEnabled !== false && resolveSpeculationMethod(model, configured) !== undefined;
	return computeCompactionBoundaries(
		compaction,
		contextWindow,
		speculates ? resolveSpeculationLeadTokens(threshold) : undefined,
	);
}

/**
 * Run the provider's inline-image planner over the session's next request, for the
 * `/context` savings lines. Undefined when no snapcompact inline setting is on;
 * otherwise counting frames resolves an installed font on a native worker.
 */
export function estimateSessionSnapcompactSavings(
	session: AgentSession,
): Promise<ContextSavingsEstimate | undefined> | undefined {
	const renderSystemPrompt = cfgSnapcompactSystemPrompt.get(session.settings);
	const renderToolResults = cfgSnapcompactToolResults.get(session.settings);
	if (renderSystemPrompt === "none" && !renderToolResults) return undefined;
	return estimateInlineSavings({
		options: {
			renderSystemPrompt,
			renderToolResults,
			shape: cfgSnapcompactShape.get(session.settings),
			evictionStepPercent: cfgImagesEvictionStep.get(session.settings),
		},
		model: session.model,
		systemPrompt: session.systemPrompt ?? [],
		messages: session.messages ?? [],
	}).catch(err => {
		// Savings are advisory, and a malformed prompt section must not sink the
		// whole breakdown (issue #9331).
		logger.warn("snapcompact savings estimate failed", { error: err });
		return undefined;
	});
}

/** Read host settings into the context breakdown, attaching a precomputed snapcompact savings estimate. */
export function computeSessionContextBreakdown(
	session: AgentSession,
	snapcompact?: ContextSavingsEstimate,
): ContextBreakdown {
	return computeContextBreakdown(session, {
		compaction: resolveModelCompactionSettings(session.settings, session.model),
		sourceRevision: session.settings.revision,
		snapcompact,
	});
}

/** The breakdown with its snapcompact savings estimate, as `/context` shows it. */
export async function computeSessionContextBreakdownWithSavings(session: AgentSession): Promise<ContextBreakdown> {
	return computeSessionContextBreakdown(session, await estimateSessionSnapcompactSavings(session));
}

/** Last `get_state` breakdown per session, keyed on every input that can change it. */
const rpcBreakdownCache = new WeakMap<AgentSession, { key: string; value: RpcContextBreakdown }>();

/**
 * The per-category context breakdown that RPC `get_state` reports as
 * `contextBreakdown` (called from `modes/rpc/rpc-mode.ts`).
 *
 * Same numbers as `/context`, without the snapcompact savings planner and
 * without the `Model` object (the state snapshot already carries `model`).
 * Between turns the inputs are fixed, so a repeat poll returns the cached value;
 * while streaming the last message grows in place, so the cache is skipped.
 */
export function getRpcContextBreakdown(session: AgentSession): RpcContextBreakdown {
	const messages = session.messages ?? [];
	const key = [
		session.model?.provider,
		session.model?.id,
		session.model?.contextWindow,
		session.settings.revision,
		session.contextUsageRevision,
		messages.length,
	].join("|");
	const cached = rpcBreakdownCache.get(session);
	if (!session.isStreaming && cached?.key === key) return cached.value;
	const breakdown = computeSessionContextBreakdown(session);
	const value: RpcContextBreakdown = {
		contextWindow: breakdown.contextWindow,
		categories: breakdown.categories.map(({ id, label, tokens }) => ({ id, label, tokens })),
		usedTokens: breakdown.usedTokens,
		autoCompactBufferTokens: breakdown.autoCompactBufferTokens,
		freeTokens: breakdown.freeTokens,
		...(breakdown.thresholdTokens === undefined ? {} : { thresholdTokens: breakdown.thresholdTokens }),
	};
	rpcBreakdownCache.set(session, { key, value });
	return value;
}
