/**
 * On-disk record of an assistant turn the provider's classifier refused.
 *
 * A refused turn never becomes a session message: replaying it would feed the
 * classifier its own verdict and the partial output it stopped. `AgentSession`
 * writes this projection as a custom entry instead, which `buildSessionContext`
 * skips, so the refusal stays inspectable in the JSONL without reaching any
 * later request.
 */
import { basename } from "node:path";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import {
	collectAssistantFallbackCreditTokens,
	maskFallbackCreditTokens,
	maskFallbackCreditTokensInValue,
	rawHttpRequestDumpPath,
} from "@oh-my-pi/pi-ai/utils/http-inspector";
import type { SessionEntry } from "./session-entries";

export const PROVIDER_REFUSAL_CUSTOM_TYPE = "provider_refusal";

/** What a refused turn looked like when the provider stopped it. */
export interface ProviderRefusalData {
	api: AssistantMessage["api"];
	provider: string;
	model: string;
	/** `refusal`, or `sensitive` for a safety-filter stop. */
	stopType: string;
	/** Policy category such as `reasoning_extraction`; absent when the provider names none. */
	category?: string;
	explanation?: string;
	errorMessage?: string;
	requestId?: string;
	responseId?: string;
	/** Other models' reasoning blocks the refused request replayed as text. */
	demotedReasoningBlocks?: number;
	usage: Usage;
	/** Request start, ms since epoch. */
	timestamp: number;
	duration?: number;
	ttft?: number;
	/** Output streamed before the refusal, secrets as placeholders like persisted messages. */
	content: AssistantMessage["content"];
}

/**
 * Projects a refused turn for {@link PROVIDER_REFUSAL_CUSTOM_TYPE}. Drops the
 * fallback-credit token and the in-memory credit handle: both are redeemable
 * only for minutes and the handle holds the whole request body.
 */
export function providerRefusalData(message: AssistantMessage): ProviderRefusalData {
	const details = message.stopDetails;
	const tokens = collectAssistantFallbackCreditTokens(message);
	const explanation = details?.explanation ? maskFallbackCreditTokens(details.explanation, tokens) : undefined;
	const errorMessage =
		message.errorMessage !== undefined ? maskFallbackCreditTokens(message.errorMessage, tokens) : undefined;
	return {
		api: message.api,
		provider: message.provider,
		model: message.model,
		stopType: details?.type ?? message.stopReason,
		category: details?.category ?? undefined,
		explanation,
		errorMessage,
		requestId: message.requestId,
		responseId: message.responseId,
		demotedReasoningBlocks: message.demotedReasoningBlocks,
		usage: message.usage,
		timestamp: message.timestamp,
		duration: message.duration,
		ttft: message.ttft,
		content: maskFallbackCreditTokensInValue(message.content, tokens),
	};
}

/**
 * `provider/id` of the models `entries` record a `reasoning_extraction`
 * refusal from, of a request that replayed other models' reasoning as text:
 * the refusal after which a session leaves that reasoning out, so a resumed
 * session can pick the choice back up.
 */
export function demotedReasoningRefusals(entries: readonly SessionEntry[]): Set<string> {
	const models = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== PROVIDER_REFUSAL_CUSTOM_TYPE) continue;
		const data = entry.data as Partial<ProviderRefusalData> | undefined;
		if (data?.category === "reasoning_extraction" && (data.demotedReasoningBlocks ?? 0) > 0) {
			models.add(`${data.provider}/${data.model}`);
		}
	}
	return models;
}

/**
 * File name of a refused turn's report beside the session file
 * (`refusal-<provider request id>.txt`), keyed by the request id the provider
 * reports — the same one the rejected-request dump records as
 * `reply.requestId` — and by the refusal's timestamp when it names none. Keyed
 * rather than sequenced so a turn re-offered by mid-run compaction overwrites
 * its own report.
 */
export function refusalReportFileName(refusal: Pick<AssistantMessage, "requestId" | "timestamp">): string {
	const id = refusal.requestId?.trim() || String(refusal.timestamp);
	return `refusal-${id.replace(/[^\w.-]/g, "_")}.txt`;
}

/** Mask issued or quoted fallback-credit tokens in raw SSE frames captured for a refused turn. */
export function maskRefusalSseFrames(frames: string, message: AssistantMessage): string {
	return maskFallbackCreditTokens(frames, collectAssistantFallbackCreditTokens(message));
}

/** Support attachment for one refused response: provider IDs and observed event metadata, never frame payloads. */
export function formatRefusalReport(message: AssistantMessage): string {
	const details = message.stopDetails;
	const tokens = collectAssistantFallbackCreditTokens(message);
	const explanation = details?.explanation
		? maskFallbackCreditTokens(details.explanation, tokens).replace(/\s+/g, " ").trim()
		: undefined;
	const stop = details?.category ? `${details.type} (${details.category})` : (details?.type ?? message.stopReason);
	const dump = rawHttpRequestDumpPath(message.errorMessage ?? "");
	const timing = refusalTiming(message);
	const lines = [
		"omp refusal report",
		`request-id: ${message.requestId?.trim() || "not reported by the provider"}`,
		...(message.responseId ? [`message-id: ${message.responseId}`] : []),
		`client call start (UTC): ${new Date(message.timestamp).toISOString()}`,
		`model: ${message.provider}/${message.model} (${message.api})`,
		`stop: ${stop}`,
		...(explanation ? [`explanation: ${explanation}`] : []),
		...(timing ? [`client timing: ${timing}`] : []),
		`streamed: ${summarizeRefusedContent(message.content)}`,
		`usage: ${summarizeRefusalUsage(message.usage)}`,
		...((message.demotedReasoningBlocks ?? 0) > 0
			? [`demoted reasoning blocks: ${message.demotedReasoningBlocks}`]
			: []),
		...(dump ? [`local request dump (not attached): ${basename(dump)}`] : []),
		"",
		"--- response event timeline ---",
	];
	const timeline = message.refusalTimeline;
	if (!timeline) {
		lines.push("Individual events were not captured for this response. No events have been reconstructed.");
		return `${lines.join("\n")}\n`;
	}
	lines.push(
		`${timeline.events.length} observed ${timeline.source === "sse" ? "HTTP SSE frames" : "SDK-decoded events (not wire frames)"} for this response.`,
		`Clock origin (client UTC): ${new Date(timeline.startedAt).toISOString()} (${timeline.clock === "fetch" ? "HTTP fetch dispatch" : "provider client request start"}). Elapsed and gap are locally measured in ms.`,
		"Sizes are UTF-16 code units. Running delta totals are per block and delta type. Tool-use events are requests, not proof of execution.",
		"seq\telapsed_ms\tgap_ms\tevent\tdetails",
	);
	const blocks = new Map<number, { startMs?: number; deltas: number; chars?: Map<string, number> }>();
	const fields: string[] = [];
	let sequence = 0;
	let previous: number | undefined;
	for (const row of timeline.events) {
		fields.length = 0;
		if (row.index !== undefined) {
			fields.push(`block=${row.index}`);
			if (row.event === "content_block_start") {
				blocks.set(row.index, { startMs: row.elapsedMs, deltas: 0 });
			} else if (row.event === "content_block_stop") {
				const block = blocks.get(row.index);
				if (block) {
					if (block.startMs !== undefined)
						fields.push(`block_elapsed_ms=${(row.elapsedMs - block.startMs).toFixed(3)}`);
					fields.push(`observed_deltas=${block.deltas}`);
					blocks.delete(row.index);
				}
			}
		}
		if (row.blockType) fields.push(`kind=${row.blockType}`);
		if (row.deltaType) fields.push(`delta=${row.deltaType}`);
		if (row.toolName) fields.push(`tool=${row.toolName}`);
		if (row.toolId) fields.push(`tool_id=${row.toolId}`);
		if (row.messageId) fields.push(`message_id=${row.messageId}`);
		if (row.chars !== undefined) fields.push(`chars=${row.chars}`);
		if (row.event === "content_block_delta" && row.index !== undefined) {
			let block = blocks.get(row.index);
			if (!block) {
				block = { deltas: 0 };
				blocks.set(row.index, block);
			}
			block.deltas++;
			if (row.deltaType && row.chars !== undefined) {
				block.chars ??= new Map();
				const total = (block.chars.get(row.deltaType) ?? 0) + row.chars;
				block.chars.set(row.deltaType, total);
				fields.push(`delta_chars_total=${total}`);
			}
		}
		if (row.inputTokens !== undefined) fields.push(`input_tokens=${row.inputTokens}`);
		if (row.cacheReadTokens !== undefined) fields.push(`cache_read_tokens=${row.cacheReadTokens}`);
		if (row.cacheWriteTokens !== undefined) fields.push(`cache_write_tokens=${row.cacheWriteTokens}`);
		if (row.outputTokens !== undefined) fields.push(`output_tokens=${row.outputTokens}`);
		if (row.reasoningTokens !== undefined) fields.push(`reasoning_tokens=${row.reasoningTokens}`);
		if (row.stopReason) fields.push(`stop_reason=${row.stopReason}`);
		if (row.category) fields.push(`category=${row.category}`);
		if (row.replayed !== undefined) fields.push(`replayed=${row.replayed}`);
		if (row.incomplete !== undefined) fields.push(`incomplete=${row.incomplete}`);
		const gap = previous === undefined ? "-" : (row.elapsedMs - previous).toFixed(3);
		lines.push(`${++sequence}\t${row.elapsedMs.toFixed(3)}\t${gap}\t${row.event}\t${fields.join(" ") || "-"}`);
		previous = row.elapsedMs;
	}
	return `${lines.join("\n")}\n`;
}

/** Client measurements of the whole call; TTFT is not the first SSE frame's timestamp. */
function refusalTiming(message: AssistantMessage): string | undefined {
	const parts: string[] = [];
	if (message.duration !== undefined) parts.push(`elapsed ${formatRefusalDuration(message.duration)}`);
	if (message.ttft !== undefined) parts.push(`first token after ${formatRefusalDuration(message.ttft)}`);
	return parts.length > 0 ? parts.join(", ") : undefined;
}

/** `42.5s`, `7m 20s`, `1h 05m` — durations a support reader skims. */
function formatRefusalDuration(ms: number): string {
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const seconds = Math.round(ms / 1000);
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** `2 × thinking (30718 chars) · 1 × toolCall` — what streamed before the refusal stopped it. */
function summarizeRefusedContent(content: AssistantMessage["content"]): string {
	const counts = new Map<string, { blocks: number; chars: number }>();
	for (const block of content) {
		const seen = counts.get(block.type) ?? { blocks: 0, chars: 0 };
		seen.blocks += 1;
		if (block.type === "thinking") seen.chars += block.thinking.length;
		else if (block.type === "text") seen.chars += block.text.length;
		counts.set(block.type, seen);
	}
	if (counts.size === 0) return "nothing — the refusal arrived before any content";
	return [...counts]
		.map(([type, seen]) => `${seen.blocks} × ${type}${seen.chars > 0 ? ` (${seen.chars} chars)` : ""}`)
		.join(" · ");
}

/** The billable buckets of the refused turn; reasoning tokens are a subset of `output`. */
function summarizeRefusalUsage(usage: Usage): string {
	const parts = [
		`input ${usage.input}`,
		`cache read ${usage.cacheRead}`,
		`cache write ${usage.cacheWrite}`,
		`output ${usage.output}`,
	];
	if (usage.reasoningTokens !== undefined) parts.push(`reasoning ${usage.reasoningTokens}`);
	return parts.join(" · ");
}
