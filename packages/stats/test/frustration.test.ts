import { afterEach, describe, expect, it } from "bun:test";
import {
	type JudgmentRequest,
	type JudgmentResult,
	type Model,
	type Questions,
	type ScoreAnswer,
	tokenUsage,
} from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { initDb, insertUserMessageStats, upsertFrustrationVerdicts } from "@oh-my-pi/omp-stats/db";
import {
	cancelFrustrationRun,
	estimateFrustrationRun,
	getFrustrationDashboardStats,
	getFrustrationJobStatus,
	type StatsJudge,
	setStatsJudgeProvider,
	startFrustrationRun,
} from "@oh-my-pi/omp-stats/frustration";
import type { UserMessageStats } from "@oh-my-pi/omp-stats/types";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-frustration-");

afterEach(() => {
	setStatsJudgeProvider(undefined);
});

type Signals = Partial<
	Pick<UserMessageStats, "yelling" | "profanity" | "anguish" | "negation" | "repetition" | "blame">
>;

let entrySeq = 0;

function hashOf(prose: string): string {
	return prose ? Bun.hash(prose).toString(16) : "";
}

function userMessage(
	prose: string,
	signals: Signals = {},
	model: string | null = "gpt-5.4",
	provider: string | null = "openai",
	timestamp = Date.now(),
): UserMessageStats {
	return {
		sessionFile: "/tmp/frustration.jsonl",
		entryId: `user-${++entrySeq}`,
		folder: "/tmp/project",
		timestamp,
		model,
		provider,
		chars: prose.length,
		words: prose.split(/\s+/).length,
		yelling: 0,
		profanity: 0,
		anguish: 0,
		negation: 0,
		repetition: 0,
		blame: 0,
		...signals,
		prose,
		proseHash: hashOf(prose),
	};
}

function verdict(prose: string, pAnnoyed: number, pAngry: number, target: string): void {
	upsertFrustrationVerdicts([
		{
			proseHash: hashOf(prose),
			pAnnoyed,
			pAngry,
			target,
			judge: "test/judge",
			judgedAt: Date.now(),
		},
	]);
}

function testModel(): Model {
	const bundled = getBundledModel("openai", "gpt-5.4");
	if (!bundled) throw new Error("fixture model missing from catalog");
	return { ...bundled, cost: { ...bundled.cost, input: 1, output: 2 } };
}

/** Judge answering every text "angry at the assistant"; `gate` holds requests until released or aborted. */
class FakeJudge implements StatsJudge {
	readonly label = "fake";
	readonly states: string[] = [];
	readonly #entered = Promise.withResolvers<void>();
	/** Resolves when the first judgment starts. */
	readonly entered = this.#entered.promise;
	gate: Promise<void> | undefined;
	/** Reject calls beyond this many concurrent ones, as a rate-limited judge would. */
	capacity = Number.POSITIVE_INFINITY;
	delayMs = 0;
	inFlight = 0;
	maxInFlight = 0;

	primaryModel(): Model | undefined {
		return testModel();
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options: { signal?: AbortSignal } = {},
	): Promise<JudgmentResult<Q>> {
		if (typeof request.state === "string") this.states.push(request.state);
		this.#entered.resolve();
		this.inFlight++;
		this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
		try {
			if (this.inFlight > this.capacity) throw new Error("429 rate limited");
			if (this.delayMs) await Bun.sleep(this.delayMs);
		} finally {
			this.inFlight--;
		}
		if (this.gate) {
			const signal = options.signal;
			await Promise.race([
				this.gate,
				new Promise<never>((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
			]);
		}
		const annoyed: ScoreAnswer = {
			type: "score",
			score: 2.5,
			probabilities: { "0": 0.05, "1": 0.05, "2": 0.3, "3": 0.6 },
			confidence: 0.6,
		};
		const target = {
			type: "choice",
			choice: "assistant",
			probabilities: { assistant: 0.9, other: 0.05, none: 0.05 },
			confidence: 0.9,
		};
		return {
			api: "typesafe",
			provider: "fake",
			model: "judge-1",
			answers: { annoyed, target } as JudgmentResult<Q>["answers"],
			usage: tokenUsage(600, 0, 0.001),
		};
	}
}

describe("frustration dashboard", () => {
	it("classifies by cached verdict first and by regex signals otherwise", async () => {
		await initDb();
		insertUserMessageStats([
			// Regex says at-assistant, the verdict says neutral: the verdict wins.
			userMessage("no, stop doing that", { negation: 1 }),
			// Regex: yelling + blame → annoyed, at assistant, angry.
			userMessage("WHY DID YOU DELETE IT", { yelling: 1, blame: 1 }),
			// Regex: anguish alone → annoyed, not at the assistant.
			userMessage("ugh this build tool", { anguish: 1 }),
			// Regex: profanity without negation/repetition/blame is not aimed at the assistant.
			userMessage("damn flaky ci", { profanity: 1 }),
			// Verdict: annoyed at something else, even though it sounds hostile.
			userMessage("the library is broken"),
			// Verdict: annoyed at the assistant but not angry.
			userMessage("you missed the file again"),
			// No prose (markup only): excluded everywhere.
			userMessage("", { yelling: 1 }),
			// Never answered: overall only.
			userMessage("HELLO??? ANYONE", { yelling: 1 }, null, null),
		]);
		verdict("no, stop doing that", 0.1, 0, "none");
		verdict("the library is broken", 0.9, 0.6, "other");
		verdict("you missed the file again", 0.7, 0.2, "assistant");

		const stats = await getFrustrationDashboardStats("all");

		expect(stats.overall).toEqual({ messages: 7, judged: 3, annoyed: 6, atAssistant: 2, angry: 1 });
		expect(stats.byModel).toHaveLength(1);
		expect(stats.byModel[0]).toMatchObject({
			label: "gpt 5.4",
			messages: 6,
			judged: 3,
			annoyed: 5,
			atAssistant: 2,
			angry: 1,
		});
		expect(stats.judgeAvailable).toBe(false);
	});

	it("merges provider/spelling variants and orders by class, revision, then family", async () => {
		await initDb();
		const t = Date.now() - 60_000;
		insertUserMessageStats([
			userMessage("m0", {}, "weird-model", "custom", t),
			userMessage("m1", {}, "gpt-5.4", "openai", t + 1),
			userMessage("m2", {}, "claude-opus-5-5", "anthropic", t + 2),
			userMessage("m3", {}, "claude-opus-5", "anthropic", t + 3),
			userMessage("m4", {}, "claude-fable-5", "anthropic", t + 4),
			userMessage("m5", {}, "claude-opus-4-8", "anthropic", t + 5),
			userMessage("m6", {}, "claude-opus-4-6", "anthropic", t + 6),
			userMessage("m7", {}, "claude-opus-4.6", "anthropic", t + 7),
		]);

		const { byModel } = await getFrustrationDashboardStats("all");

		expect(byModel.map(row => row.label)).toEqual([
			"opus 4.6",
			"opus 4.8",
			"fable 5",
			"opus 5",
			"opus 5.5",
			"gpt 5.4",
			"weird-model",
		]);
		expect(byModel[0]).toMatchObject({
			key: "anthropic/opus/4.6.0",
			modelClass: "anthropic",
			family: "opus",
			revision: "4.6.0",
			messages: 2,
			firstSeen: t + 6,
		});
		expect(byModel[0].models.toSorted()).toEqual(["claude-opus-4-6", "claude-opus-4.6"]);
		expect(byModel.at(-1)).toMatchObject({ key: "weird-model", modelClass: "unknown", revision: null });
	});

	it("groups DeepSeek Flash aliases and V4 provider variants without merging Pro or V4.1 into V4", async () => {
		await initDb();
		const t = Date.now() - 60_000;
		insertUserMessageStats([
			userMessage("m0", {}, "deepseek-v4-flash-free", "opencode-zen", t),
			userMessage("m1", {}, "deepseek/deepseek-v4-flash-0731", "openrouter", t + 1),
			userMessage("m2", {}, "deepseek-v4-flash", "cline-pass", t + 2),
			userMessage("m3", {}, "deepseek-v4-flash-0731", "crofai", t + 3),
			userMessage("m4", {}, "cline-free/deepseek-v4-flash", "cline-pass", t + 4),
			userMessage("m5", {}, "deepseek-v4-pro", "cline-pass", t + 5),
			userMessage("m6", {}, "deepseek-v4.1-flash", "cline-pass", t + 6),
			userMessage("m7", {}, "deepseek-flash", "deepseek", t + 7),
			userMessage("m8", {}, "deepseek-flash", "opencode-go", t + 8),
		]);

		const { byModel } = await getFrustrationDashboardStats("all");
		expect(byModel.map(row => [row.key, row.label, row.messages])).toEqual([
			["deepseek/flash/4.0.0", "flash 4", 3],
			["deepseek/flash/4.0.0/0731", "flash 4-0731", 2],
			["deepseek/pro/4.0.0", "pro 4", 1],
			["deepseek/flash/4.1.0/1017", "flash 4.1-1017", 1],
			["deepseek/flash/4.1.0", "flash 4.1", 2],
		]);
		expect(byModel[0].models.toSorted()).toEqual([
			"cline-free/deepseek-v4-flash",
			"deepseek-v4-flash",
			"deepseek-v4-flash-free",
		]);
		expect(byModel[1].models.toSorted()).toEqual(["deepseek-v4-flash-0731", "deepseek/deepseek-v4-flash-0731"]);
		expect(byModel[3].models).toEqual(["deepseek-flash"]);
		expect(byModel[4].models.toSorted()).toEqual(["deepseek-flash", "deepseek-v4.1-flash"]);
	});

	it("splits GPT tiers, merges Kimi namespace variants, and classifies Muse Glimmer", async () => {
		await initDb();
		const t = Date.now() - 60_000;
		insertUserMessageStats([
			userMessage("m0", {}, "gpt-5.6-luna", "openai", t),
			userMessage("m1", {}, "gpt-5.6-luna", "openai-codex", t + 1),
			userMessage("m2", {}, "gpt-5.6-sol", "openai", t + 2),
			userMessage("m3", {}, "gpt-5.6-luna-high", "openai", t + 3),
			userMessage("m4", {}, "gpt-6.2-sol", "openai", t + 4),
			userMessage("m5", {}, "cline-pass/kimi-k3", "cline-pass", t + 5),
			userMessage("m6", {}, "kimi-k3", "moonshotai", t + 6),
			userMessage("m7", {}, "muse-glimmer-30b", "ollama", t + 7),
			userMessage("m8", {}, "glimmer-3.0bpw-uncensored", "lmstudio", t + 8),
			userMessage("m9", {}, "stealth/ox-alpha", "openrouter", t + 9),
		]);

		const { byModel } = await getFrustrationDashboardStats("all");
		expect(byModel.map(row => [row.key, row.label, row.family, row.messages])).toEqual([
			["openai/luna/5.6.0", "luna 5.6", "luna", 3],
			["openai/sol/5.6.0", "sol 5.6", "sol", 1],
			["openai/sol/6.2.0", "sol 6.2", "sol", 1],
			["kimi/kimi-k3", "kimi-k3", "k3", 2],
			["meta/muse-glimmer-30b", "muse-glimmer-30b", "muse-glimmer", 1],
			["meta/glimmer-3.0bpw-uncensored", "glimmer-3.0bpw-uncensored", "muse-glimmer", 1],
			["stealth/ox-alpha", "stealth/ox-alpha", null, 1],
		]);
		expect(byModel[0].models.toSorted()).toEqual(["gpt-5.6-luna", "gpt-5.6-luna-high"]);
	});

	it("merges namespaced, dash-spelled and serving-variant GPT tier ids into one row", async () => {
		await initDb();
		const t = Date.now() - 60_000;
		insertUserMessageStats([
			userMessage("m0", {}, "gpt-5.6-luna", "openai", t),
			userMessage("m1", {}, "openai/gpt-5.6-luna", "openrouter", t + 1),
			userMessage("m2", {}, "gpt-5-6-luna", "devin", t + 2),
			userMessage("m3", {}, "openai/gpt-5.6-sol", "vercel-ai-gateway", t + 3),
			userMessage("m4", {}, "gpt-5.6-luna:batch", "openai", t + 4),
			userMessage("m5", {}, "gpt-5.6-luna-1m", "openai", t + 5),
			userMessage("m6", {}, "gpt-5.6-luna-fast", "cursor", t + 6),
			// Dated ids have no tier token: the date is not a tier.
			userMessage("m7", {}, "gpt-5-mini-2025-08-07", "openai", t + 7),
		]);

		const { byModel } = await getFrustrationDashboardStats("all");
		expect(byModel.map(row => [row.key, row.label, row.messages])).toEqual([
			["openai/gpt/5.0.0", "gpt 5", 1],
			["openai/luna/5.6.0", "luna 5.6", 6],
			["openai/sol/5.6.0", "sol 5.6", 1],
		]);
		expect(byModel[1].models.toSorted()).toEqual([
			"gpt-5-6-luna",
			"gpt-5.6-luna",
			"gpt-5.6-luna-1m",
			"gpt-5.6-luna-fast",
			"gpt-5.6-luna:batch",
			"openai/gpt-5.6-luna",
		]);
	});

	it("keeps distinct revision-less models apart while namespace variants merge", async () => {
		await initDb();
		const t = Date.now() - 60_000;
		insertUserMessageStats([
			userMessage("m0", {}, "llama-3.1-8b", "ollama", t),
			userMessage("m1", {}, "meta-llama/llama-3.1-8b", "openrouter", t + 1),
			userMessage("m2", {}, "llama-4-maverick", "ollama", t + 2),
			userMessage("m3", {}, "gpt-4o", "openai", t + 3),
			userMessage("m4", {}, "gpt-4o-mini", "openai", t + 4),
		]);

		const { byModel } = await getFrustrationDashboardStats("all");
		expect(byModel.map(row => [row.key, row.messages])).toEqual([
			["meta/llama-3.1-8b", 2],
			["meta/llama-4-maverick", 1],
			["openai/gpt-4o", 1],
			["openai/gpt-4o-mini", 1],
		]);
	});

	it("groups DeepSeek release dates across billing, frontier and serving suffixes", async () => {
		await initDb();
		const t = Date.now() - 60_000;
		insertUserMessageStats([
			userMessage("m0", {}, "deepseek/deepseek-v4-flash-0731:free", "openrouter", t),
			userMessage("m1", {}, "deepseek-ai/DeepSeek-V4-Flash-0731-TEE", "openrouter", t + 1),
			userMessage("m2", {}, "deepseek/deepseek-v4.1-flash-1214:tee", "openrouter", t + 2),
			userMessage("m3", {}, "deepseek/deepseek-v4.1-flash-1214-fast", "openrouter", t + 3),
			userMessage("m4", {}, "deepseek-ai/deepseek-v4.1-flash-1017-maas", "openrouter", t + 4),
			userMessage("m5", {}, "deepseek-v4.1-flash", "cline-pass", t + 5),
		]);

		const { byModel } = await getFrustrationDashboardStats("all");
		expect(byModel.map(row => [row.key, row.label, row.messages])).toEqual([
			["deepseek/flash/4.0.0/0731", "flash 4-0731", 2],
			["deepseek/flash/4.1.0/1017", "flash 4.1-1017", 1],
			["deepseek/flash/4.1.0", "flash 4.1", 1],
			["deepseek/flash/4.1.0/1214", "flash 4.1-1214", 2],
		]);
	});

	it("quotes and runs the judge once per unique unjudged prose, streaming verdicts into the dashboard", async () => {
		await initDb();
		const repeated = "why did you do that again";
		const single = "please rename it";
		const judged = "already judged text";
		insertUserMessageStats([userMessage(repeated), userMessage(repeated), userMessage(single), userMessage(judged)]);
		verdict(judged, 0, 0, "none");
		const judge = new FakeJudge();
		setStatsJudgeProvider(async () => judge);

		const estimate = await estimateFrustrationRun("all");
		const chars = repeated.length + single.length;
		const inputTokens = 2 * 561 + Math.ceil(chars / 5.9);
		expect(estimate).toEqual({
			available: true,
			messages: 2,
			chars,
			inputTokens,
			cost: (inputTokens * 1) / 1e6 + (2 * 8 * 2) / 1e6,
			judge: "openai/gpt-5.4",
		});

		const started = await startFrustrationRun("all");
		if (!started.started) throw new Error(started.error);
		await started.finished;

		expect(judge.states.toSorted()).toEqual([single, repeated].toSorted());
		expect(getFrustrationJobStatus()).toMatchObject({
			state: "done",
			total: 2,
			done: 2,
			failed: 0,
			cost: 0.002,
			judge: "fake/judge-1",
		});
		const stats = await getFrustrationDashboardStats("all");
		expect(stats.overall).toEqual({ messages: 4, judged: 4, annoyed: 3, atAssistant: 3, angry: 3 });
		expect(stats.judgeAvailable).toBe(true);
		expect(await estimateFrustrationRun("all")).toMatchObject({ available: true, messages: 0 });
	});

	it("refuses a second run while one is active and cancels in-flight judgments", async () => {
		await initDb();
		insertUserMessageStats([userMessage("stop it")]);
		const judge = new FakeJudge();
		const { promise: gate } = Promise.withResolvers<void>();
		judge.gate = gate;
		setStatsJudgeProvider(async () => judge);

		const started = await startFrustrationRun("all");
		if (!started.started) throw new Error(started.error);
		expect(await startFrustrationRun("all")).toMatchObject({ started: false, status: 409 });
		await judge.entered;

		expect(cancelFrustrationRun().state).toBe("cancelled");
		await started.finished;

		expect(judge.states).toHaveLength(1);
		expect(getFrustrationJobStatus()).toMatchObject({ state: "cancelled", done: 0 });
		expect((await getFrustrationDashboardStats("all")).overall.judged).toBe(0);
	});

	it("raises concurrency past its starting point, rides out rate limits, and persists every verdict", async () => {
		await initDb();
		const texts = Array.from({ length: 400 }, (_, i) => `text number ${i}`);
		insertUserMessageStats(texts.map(text => userMessage(text)));
		const judge = new FakeJudge();
		judge.delayMs = 5;
		judge.capacity = 64;
		setStatsJudgeProvider(async () => judge);

		const started = await startFrustrationRun("all");
		if (!started.started) throw new Error(started.error);
		await started.finished;

		expect(getFrustrationJobStatus()).toMatchObject({ state: "done", total: 400, done: 400, failed: 0 });
		// The run starts at 32 in flight; a latency-bound judge should be driven harder.
		expect(judge.maxInFlight).toBeGreaterThan(32);
		expect((await getFrustrationDashboardStats("all")).overall.judged).toBe(400);
	});

	it("reports why a run is unavailable without a host judge", async () => {
		expect(await estimateFrustrationRun("all")).toMatchObject({ available: false });
		expect(await startFrustrationRun("all")).toMatchObject({ started: false, status: 503 });
	});
});
