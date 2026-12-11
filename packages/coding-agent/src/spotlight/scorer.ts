import type { SpotlightRequestParams } from "../tools/details/spotlight";
import { logger } from "@oh-my-pi/pi-utils";
import type { SpotlightClient } from "./client";
import { SpotlightError } from "./client";
import { shapeProbeFor } from "./shape";
import type { CallContext, Scorer, SpotlightThinking } from "./types";

/** The score-free coin's scorer: answers null without asking Spotlight, so the no-score rules decide the cut. */
export const SCORE_FREE_SCORER: Scorer = { scoreFree: true, score: async () => null };

/** What a {@link RecordingScorer} spent, for the session journal. */
export interface ScorerUsage {
	/** Requests sent. */
	calls: number;
	/** Requests that failed (no credential, timeout, HTTP error); the caller fell back to unranked rules. */
	failures: number;
	/**
	 * Failed requests by cause: the error code Spotlight or the client gave (`no_credential`, `timeout`, `transport`,
	 * `bad_reply`, `rate_limited`, …), else `http_<status>`; absent while none failed.
	 */
	failureCauses?: Record<string, number>;
	/** Wall time of the requests, summed. */
	ms: number;
	/** Prompt tokens Spotlight billed. */
	tokens: number;
	costUsd: number;
}

/** Ranks each set of items together so scores are comparable, and records usage for the tool result. */
export class RecordingScorer implements Scorer {
	readonly usage: ScorerUsage = { calls: 0, failures: 0, ms: 0, tokens: 0, costUsd: 0 };
	/** What its requests sent besides the items (the same for every request of one result); unset until one is sent. */
	params: SpotlightRequestParams | undefined;
	readonly #client: SpotlightClient;
	readonly #thinking: SpotlightThinking;

	constructor(client: SpotlightClient, thinking: SpotlightThinking) {
		this.#client = client;
		this.#thinking = thinking;
	}

	async score(items: readonly string[], ctx: CallContext, signal?: AbortSignal): Promise<number[] | null> {
		if (items.length === 0) return [];
		const state = { task: ctx.task, commands: ctx.commands, said: ctx.said, intent: ctx.intent };
		const probe = shapeProbeFor(ctx.intent);
		this.params ??= {
			...state,
			source: ctx.source,
			probe,
			model: this.#client.model,
			thinking: this.#thinking,
		};
		this.usage.calls++;
		try {
			const reply = await this.#client.rank(
				{ state, source: ctx.source, items, questions: { line: probe }, thinking: this.#thinking },
				signal,
			);
			this.usage.ms += reply.ms;
			this.usage.tokens += reply.inputTokens;
			this.usage.costUsd += reply.costUsd;
			return reply.scores.line!;
		} catch (error) {
			if (!(error instanceof SpotlightError)) throw error;
			this.usage.failures++;
			const cause = error.code ?? `http_${error.status}`;
			this.usage.failureCauses ??= {};
			this.usage.failureCauses[cause] = (this.usage.failureCauses[cause] ?? 0) + 1;
			logger.debug("spotlight ranking failed", { status: error.status, code: error.code, error: error.message });
			// A cold or unreachable endpoint may be ready for the next tool call.
			if (error.status === 0 && error.code !== "no_credential" && error.code !== "policy" && !signal?.aborted) {
				this.#client.warm();
			}
			return null;
		}
	}
}
