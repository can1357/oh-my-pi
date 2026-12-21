/**
 * Judgment Labs span attributes (`OMP_OTEL_JUDGMENT_ATTRIBUTES`).
 *
 * Judgment's built-in GenAI mapping reads `gen_ai.usage.input_tokens` as the
 * non-cached input count and ignores the dotted semconv cache keys, so cached
 * input is priced as fresh input. Its project mappers can copy keys but not
 * subtract, so omp emits the `judgment.*` keys itself. Judgment also groups
 * sessions by `gen_ai.conversation.id`, which differs per subagent, and reads
 * its end user only from `judgment.customer_user_id`.
 */
import type { AgentTelemetryConfig, ChatUsageEvent } from "@oh-my-pi/pi-agent-core";
import type { Attributes } from "@opentelemetry/api";

/** Judgment ingest keys; see https://docs.judgmentlabs.ai/documentation/reference/attribute-keys-and-mappers. */
export const enum JudgmentAttr {
	UsageNonCachedInputTokens = "judgment.usage.non_cached_input_tokens",
	UsageCacheReadInputTokens = "judgment.usage.cache_read_input_tokens",
	UsageCacheCreationInputTokens = "judgment.usage.cache_creation_input_tokens",
	UsageTotalCostUsd = "judgment.usage.total_cost_usd",
	CustomerUserId = "judgment.customer_user_id",
	SessionId = "judgment.session_id",
}

/**
 * Wrap `config` so every span carries the trace session and user as
 * `judgment.*` keys, and model-call spans carry Judgment's token split and
 * omp's cost.
 */
export function withJudgmentAttributes(config: AgentTelemetryConfig): AgentTelemetryConfig {
	const { resolveAttributes, onChatUsage } = config;
	return {
		...config,
		resolveAttributes: ctx => {
			const attrs: Attributes = { ...resolveAttributes?.(ctx) };
			if (ctx.sessionId) attrs[JudgmentAttr.SessionId] = ctx.sessionId;
			if (ctx.userId) attrs[JudgmentAttr.CustomerUserId] = ctx.userId;
			return attrs;
		},
		onChatUsage: async event => {
			applyJudgmentUsage(event);
			await onChatUsage?.(event);
		},
	};
}

function applyJudgmentUsage({ span, usage, cost }: ChatUsageEvent): void {
	const cacheRead = usage.cachedInputTokens ?? 0;
	const cacheWrite = usage.cacheWriteTokens ?? 0;
	span.setAttribute(JudgmentAttr.UsageNonCachedInputTokens, usage.inputTokens - cacheRead - cacheWrite);
	span.setAttribute(JudgmentAttr.UsageCacheReadInputTokens, cacheRead);
	span.setAttribute(JudgmentAttr.UsageCacheCreationInputTokens, cacheWrite);
	// An explicit total overrides Judgment's own pricing, so a zero (unpriced model,
	// unbilled judgment attempt) would erase a price Judgment could compute itself.
	if (cost && "usd" in cost && cost.usd > 0) span.setAttribute(JudgmentAttr.UsageTotalCostUsd, cost.usd);
}
