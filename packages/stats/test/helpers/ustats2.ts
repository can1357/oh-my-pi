import type { MessageStats } from "@oh-my-pi/omp-stats/types";

export const HOUR = 60 * 60 * 1000;
/** Five whole hours ago: tests add minutes so a cutoff can split an hour. */
export const BASE = Math.floor(Date.now() / HOUR) * HOUR - 5 * HOUR;
export const minutes = (n: number) => BASE + n * 60_000;

export const USAGE: MessageStats["usage"] = {
	input: 100,
	output: 40,
	cacheRead: 60,
	cacheWrite: 0,
	totalTokens: 200,
	cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
};

/** A stored assistant turn at `BASE + 10m` with {@link USAGE}. */
export function message(entryId: string, over: Partial<MessageStats> = {}): MessageStats {
	return {
		sessionFile: `/tmp/${entryId}.jsonl`,
		entryId,
		folder: "/work/a",
		model: "model-x",
		provider: "prov",
		api: "openai-responses",
		timestamp: minutes(10),
		duration: 2000,
		ttft: 300,
		stopReason: "stop",
		errorMessage: null,
		usage: USAGE,
		agentType: "main",
		...over,
	};
}
