import { describe, expect, it } from "bun:test";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	collectAllShakeRegions,
	type SessionEntry,
	type ShakeRegion,
	shakeRegionKey,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { SpotlightError, type SpotlightRequest } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import {
	buildRegionBrief,
	buildTurnBrief,
	planSpotlightCompaction,
	rankShakeRegionsWithSpotlight,
	type RankShakeRegionsOptions,
	type SpotlightRanker,
} from "@oh-my-pi/pi-coding-agent/session/compaction";

const tokenizer = new Tokenizer();

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

let seq = 0;
function entryOf(message: UserMessage | AssistantMessage | ToolResultMessage): SessionEntry {
	const id = `e-${++seq}`;
	return {
		type: "message",
		id,
		parentId: seq > 1 ? `e-${seq - 1}` : null,
		timestamp: new Date().toISOString(),
		message,
	};
}

function userMsg(text: string): SessionEntry {
	return entryOf({ role: "user", content: text, timestamp: Date.now() });
}

function assistantCall(callId: string, tool: string, args: Record<string, unknown>, text = ""): SessionEntry {
	return entryOf({
		role: "assistant",
		content: [
			...(text ? [{ type: "text" as const, text }] : []),
			{ type: "toolCall" as const, id: callId, name: tool, arguments: args },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "toolUse",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
	});
}

function assistantReply(text: string): SessionEntry {
	return entryOf({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "stop",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
	});
}

function toolOut(callId: string, toolName: string, body: string, isError = false): SessionEntry {
	return entryOf({
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text: body }],
		isError,
		timestamp: Date.now(),
	});
}

function bigBody(topic: string, lines = 90): string {
	return [
		`${topic} header`,
		...Array.from({ length: lines }, (_, i) => `${topic} line ${i}: details about ${topic} implementation and state`),
		`${topic} done`,
	].join("\n");
}

function resultRegions(entries: SessionEntry[]) {
	return collectAllShakeRegions(entries, tokenizer, AGGRESSIVE_SHAKE_CONFIG).filter(
		region => region.kind === "toolResult",
	);
}

async function captureRanking(
	entries: SessionEntry[],
	regions: ShakeRegion[],
	options: Omit<RankShakeRegionsOptions, "client">,
) {
	const requests: SpotlightRequest[] = [];
	const ranking = await rankShakeRegionsWithSpotlight(entries, regions, {
		...options,
		client: {
			async rank(request) {
				requests.push(request);
				const scores = request.items.map(item => (item.startsWith("[Turn #2]") ? 0.99 : 0.01));
				return { scores: { state: scores, followup: scores }, inputTokens: 0, costUsd: 0, ms: 0, requestId: null };
			},
		},
	});
	expect(requests).toHaveLength(1);
	return { request: requests[0], scores: ranking.scores };
}

describe("Spotlight turn briefs", () => {
	it("keeps absolute turns across blank users, gaps and a mid-turn boundary, even with unordered regions", async () => {
		const entries: SessionEntry[] = [
			assistantCall("intro", "read", { path: "intro.ts" }, "Before users"),
			toolOut("intro", "read", bigBody("preamble")),
			userMsg("Old task"),
			userMsg("  \t"),
			assistantReply("Private prefix"),
			assistantCall("a", "read", { path: "a.ts" }, "Check\n  source"),
			toolOut("a", "read", bigBody("unrelated")),
			{ type: "custom", id: "event", customType: "note", parentId: null, timestamp: new Date(0).toISOString() },
			assistantReply("Done."),
			userMsg("No regions here"),
			userMsg("Final  task"),
			assistantCall("b", "read", { path: "b.ts" }),
			toolOut("b", "read", bigBody("other")),
			assistantReply("Last reply"),
		];
		const [intro, a, b] = resultRegions(entries);
		const { request } = await captureRanking(entries, [b, intro, a], { granularity: "turn" });
		expect(request.items).toEqual(
			[intro, a, b].map(region => buildTurnBrief(region.turnIndex, entries, 0, [region], 500)),
		);
		expect(request.items[0]).toContain("Assistant: Before users");
		expect(request.state).toEqual({ task: "Old task", said: "Last reply", intent: "Final  task" });

		const kept = await captureRanking(entries, [b, a], { granularity: "turn", boundaryIndex: 5, query: " check a " });
		expect(kept.request.items).toEqual([
			"[Turn #2] Assistant: Check source / Done. | Tools: read(a.ts)",
			"[Turn #4] User: Final task | Assistant: Last reply | Tools: read(b.ts)",
		]);
		expect(kept.request.state).toEqual({ task: "No regions here", said: "Last reply", intent: "check a" });
		expect(kept.scores.get(shakeRegionKey(a))).toBeGreaterThan(kept.scores.get(shakeRegionKey(b))!);
	});

	it("uses only region metadata and the first three nonempty error lines without reading discarded tool bodies", async () => {
		const entries = [userMsg("Inspect results")];
		for (const [i, line] of ["first  error", "", "second", "third", "fourth"].entries()) {
			entries.push(assistantCall(String(i), "bash", { command: "check" }));
			entries.push(toolOut(String(i), "bash", `${line}\n${bigBody("secret tail", 5)}`, true));
		}
		const regions = resultRegions(entries);
		regions[2].originalText = "second";
		let reads = 0;
		for (const region of regions) {
			const { message } = region.entry;
			if (message.role !== "toolResult") throw new Error("Expected tool result");
			const content = message.content;
			Object.defineProperty(message, "content", {
				get() {
					reads++;
					return content;
				},
			});
		}
		const { request } = await captureRanking(entries, regions, { granularity: "turn" });
		expect(request.items).toEqual([
			"[Turn #1] User: Inspect results | Tools: bash(check)! | Errors: first error; second; third",
		]);
		expect(reads).toBe(0);
	});

	it("clips a split surrogate to well-formed text and leaves missing turns empty", () => {
		const prefix = "x".repeat(28);
		const entries = [userMsg(`${prefix}\u{1D11E}tail`)];
		expect(buildTurnBrief(1, entries, 0, [], 120)).toContain(`${prefix}\uFFFD…`);
		expect(buildTurnBrief(2, entries, 0, [], 120)).toBe("[Turn #2] ");
	});

	it("switches auto mode at three turns and forty primary results, not paired exchanges", async () => {
		for (const [turns, count] of [
			[2, 40],
			[3, 39],
			[3, 40],
		]) {
			const entries: SessionEntry[] = [];
			for (let i = 0; i < count; i++) {
				if (i < turns) entries.push(userMsg(`Inspect ${i}`));
				entries.push(
					assistantCall(String(i), "read", { path: `${i}.ts` }),
					toolOut(String(i), "read", bigBody("output", 10)),
				);
			}
			const regions = collectAllShakeRegions(entries, tokenizer, { ...AGGRESSIVE_SHAKE_CONFIG, targetTokens: 1000 });
			expect(regions.some(region => region.kind === "toolExchange")).toBe(true);
			const auto = await captureRanking(entries, regions, { granularity: "auto" });
			const forced = await captureRanking(entries, regions, {
				granularity: turns === 3 && count === 40 ? "turn" : "region",
			});
			expect(auto.request.items).toEqual(forced.request.items);
			expect(auto.request.items).toHaveLength(turns === 3 && count === 40 ? turns : count);
		}
	});

	it("keeps entry reads linear as the number of turns doubles", async () => {
		async function countReads(turns: number) {
			const entries: SessionEntry[] = [];
			for (let i = 0; i < turns; i++) {
				entries.push(userMsg(`Inspect ${i}`), toolOut(String(i), "read", bigBody("body", 5)));
			}
			const regions = resultRegions(entries);
			let reads = 0;
			const counted = new Proxy(entries, {
				get(target, key, receiver) {
					if (typeof key === "string" && /^\d+$/.test(key)) reads++;
					return Reflect.get(target, key, receiver);
				},
			});
			const { request } = await captureRanking(counted, regions, { granularity: "turn" });
			expect(request.items).toHaveLength(turns);
			expect(request.items.at(-1)).toContain(`Inspect ${turns - 1}`);
			return reads;
		}
		const small = await countReads(8);
		expect(await countReads(16)).toBeLessThanOrEqual(2 * small + 1);
	});
});

describe("planSpotlightCompaction", () => {
	it("passes followup query as intent, ranks via Spotlight, and preserves query-relevant earlier context verbatim", async () => {
		const entries: SessionEntry[] = [
			userMsg("Investigate auth and billing pipelines"),
			assistantCall("c-auth", "read", { path: "src/auth/dpop.ts" }),
			toolOut("c-auth", "read", bigBody("DPoP token proof verification")),
			assistantReply("Checked DPoP flow in src/auth/dpop.ts."),
			userMsg("Also check billing invoices"),
			assistantCall("c-bill", "read", { path: "src/billing/invoice.ts" }),
			toolOut("c-bill", "read", bigBody("Stripe invoice PDF generator")),
			assistantReply("Checked billing invoice generator."),
			userMsg("Also check theme colors"),
			assistantCall("c-theme", "read", { path: "src/ui/theme.ts" }),
			toolOut("c-theme", "read", bigBody("CSS color palette variables")),
			assistantReply("Checked theme palette. Ready for next step."),
		];

		const seenRequests: SpotlightRequest[] = [];
		const ranker: SpotlightRanker = {
			rank: async req => {
				seenRequests.push(req);
				return {
					scores: {
						followup: req.items.map(item => (item.includes("dpop.ts") ? 0.99 : 0.05)),
						state: req.items.map(() => 0.1),
					},
					inputTokens: 420,
					costUsd: 0.0001,
					ms: 120,
					requestId: "req-1",
				};
			},
		};

		const { plan, ranking } = await planSpotlightCompaction(
			entries,
			tokenizer,
			{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 2_800 },
			{ client: ranker, query: "does DPoP replay check validate jti?", artifactId: "art-spot" },
		);

		expect(ranking.usedSpotlight).toBe(true);
		expect(ranking.calls).toBe(1);
		expect(seenRequests[0].state.intent).toBe("does DPoP replay check validate jti?");
		expect(seenRequests[0].state.said).toContain("Checked theme palette");
		expect(seenRequests[0].questions.followup).toContain("{intent}");
		expect(seenRequests[0].questions.state).toBeTruthy();

		// The oldest turn (dpop.ts) matched the followup query and MUST stay untouched,
		// while newer unrelated billing/theme results are shed to meet the budget.
		expect(plan.tokensAfter).toBeLessThanOrEqual(2_800);
		expect(plan.items.some(item => item.region.entry === entries[2])).toBe(false);
		expect(plan.items.some(item => item.region.entry === entries[6])).toBe(true);
		expect(plan.items.some(item => item.region.entry === entries[10])).toBe(true);
	});

	it("sends large single-turn audits in one unsplit long-context Spotlight request under the proxy byte cap", async () => {
		const entries: SessionEntry[] = [userMsg("Large multi-file audit")];
		for (let i = 0; i < 600; i++) {
			const id = `c-${i}`;
			const path = i === 540 ? "src/target-cache-bug.ts" : `src/noise-${i}.ts`;
			entries.push(assistantCall(id, "read", { path }));
			entries.push(toolOut(id, "read", bigBody(path, 25)));
		}
		entries.push(assistantReply("Finished scanning 600 files."));

		const seenRequests: SpotlightRequest[] = [];
		const ranker: SpotlightRanker = {
			rank: async req => {
				seenRequests.push(req);
				return {
					scores: {
						followup: req.items.map(item => (item.includes("target-cache-bug.ts") ? 0.99 : 0.05)),
						state: req.items.map(() => 0.05),
					},
					inputTokens: 120_000,
					costUsd: 0.004,
					ms: 900,
					requestId: "req-unsplit",
				};
			},
		};

		const { plan, ranking } = await planSpotlightCompaction(
			entries,
			tokenizer,
			{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 20_000 },
			{ client: ranker, query: "fix target-cache-bug.ts" },
		);

		expect(ranking.usedSpotlight).toBe(true);
		expect(ranking.calls).toBe(1);
		expect(seenRequests[0].items).toHaveLength(600);
		expect(JSON.stringify(seenRequests[0]).length).toBeLessThan(1_048_576);
		expect(plan.tokensAfter).toBeLessThanOrEqual(20_000);
		// Target region (index 1 + 540*2 + 1 = 1082) stays preserved verbatim while noise is dropped.
		const targetEntry = entries[1 + 540 * 2 + 1];
		expect(plan.items.some(item => item.region.entry === targetEntry)).toBe(false);
		expect(plan.items.some(item => item.region.entry === entries[4])).toBe(true);
	});

	it("falls back to algorithmic ranking on SpotlightError and still trims to targetTokens", async () => {
		const entries: SessionEntry[] = [
			userMsg("Profile parser"),
			assistantCall("c-1", "bash", { command: "bench-1" }),
			toolOut("c-1", "bash", bigBody("old benchmark run", 90)),
			assistantCall("c-2", "bash", { command: "bench-2" }),
			toolOut("c-2", "bash", bigBody("latest benchmark run", 90)),
			assistantReply("Latest run ready."),
		];

		const failingRanker: SpotlightRanker = {
			rank: async () => {
				throw new SpotlightError("no stencil credential", 0, "no_credential");
			},
		};

		const { plan, ranking } = await planSpotlightCompaction(
			entries,
			tokenizer,
			{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 1_500 },
			{ client: failingRanker, query: "optimize parser" },
		);

		expect(ranking.usedSpotlight).toBe(false);
		expect(ranking.fallbackCause).toBe("no_credential");
		expect(plan.tokensAfter).toBeLessThanOrEqual(1_500);
		expect(plan.tokensFreed).toBeGreaterThan(0);
	});

	it("switches to single-pass turn-level rich briefs on large multi-turn sessions", async () => {
		const entries: SessionEntry[] = [];
		// 6 user turns x 10 tool calls each = 60 regions (>= 40 regions and >= 3 turns -> turn-level mode).
		for (let t = 1; t <= 6; t++) {
			const topic = t === 2 ? "widget-bar-bottom-fade" : `unrelated-topic-${t}`;
			entries.push(userMsg(`Investigate ${topic}`));
			for (let j = 0; j < 10; j++) {
				const id = `t${t}-c${j}`;
				entries.push(assistantCall(id, "read", { path: `src/${topic}-${j}.ts` }));
				entries.push(toolOut(id, "read", bigBody(`${topic} detail`, 20)));
			}
			entries.push(assistantReply(`Finished checking ${topic}.`));
		}

		const seenRequests: SpotlightRequest[] = [];
		const ranker: SpotlightRanker = {
			rank: async req => {
				seenRequests.push(req);
				return {
					scores: {
						followup: req.items.map(item => (item.includes("widget-bar-bottom-fade") ? 0.99 : 0.05)),
						state: req.items.map(() => 0.05),
					},
					inputTokens: 1_500,
					costUsd: 0.0005,
					ms: 400,
					requestId: "req-turn",
				};
			},
		};

		const { plan, ranking } = await planSpotlightCompaction(
			entries,
			tokenizer,
			// Collapsed exchanges still ship as stub pairs, so the five shed turns leave ~6.8k tokens.
			{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 7_000 },
			{ client: ranker, query: "fix widget-bar-bottom-fade spacing" },
		);

		expect(ranking.usedSpotlight).toBe(true);
		// Single unbatched request covering 6 turns instead of 60 individual regions.
		expect(ranking.calls).toBe(1);
		expect(seenRequests[0].items).toHaveLength(6);
		expect(seenRequests[0].items[1]).toContain("[Turn #2]");
		expect(seenRequests[0].items[1]).toContain("widget-bar-bottom-fade");
		expect(plan.tokensAfter).toBeLessThanOrEqual(7_000);
		// Turn 2's tool results stay preserved while Turn 1's unrelated tool results are shed.
		const turn1FirstResult = entries[2];
		const turn2FirstResult = entries[22 + 2];
		expect(plan.items.some(item => item.region.entry === turn1FirstResult)).toBe(true);
		expect(plan.items.some(item => item.region.entry === turn2FirstResult)).toBe(false);
	});

	it("renders concise region briefs containing tool target, error flag, and structural signal lines", () => {
		const brief = buildRegionBrief(
			{
				kind: "toolResult",
				entry: toolOut("c1", "bash", "cmd start\nline 1\nERROR: boom at line 42\nexit 1", true) as Extract<
					SessionEntry,
					{ type: "message" }
				>,
				entryIndex: 3,
				turnIndex: 2,
				inProtectTail: false,
				tokens: 500,
				originalText: "cmd start\nline 1\nline 2\nline 3\nline 4\nERROR: boom at line 42\nfinal line exit 1",
				label: "bash",
				toolCallId: "c1",
				toolName: "bash",
				toolArgsSummary: "bun test",
				isError: true,
				useless: false,
				superseded: false,
			},
			220,
		);
		expect(brief).toContain("[t2 bash bun test ERROR]");
		expect(brief).toContain("ERROR: boom at line 42");
		expect(brief.length).toBeLessThanOrEqual(220);
	});
});
