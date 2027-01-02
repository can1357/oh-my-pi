import { describe, expect, it } from "bun:test";
import { AGGRESSIVE_SHAKE_CONFIG, type SessionEntry, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { SpotlightError, type SpotlightRequest } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import {
	buildRegionBrief,
	planSpotlightCompaction,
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

	it.each([
		{ name: "a timeout", error: new SpotlightError("no answer", 0, "timeout"), calls: 2 },
		{ name: "a server error", error: new SpotlightError("HTTP 502", 502, null), calls: 2 },
		{ name: "a rate limit, which the client holds back", error: new SpotlightError("HTTP 429", 429, null), calls: 1 },
		{ name: "a refused account", error: new SpotlightError("HTTP 403", 403, "forbidden"), calls: 1 },
	])("sends $calls request(s) in total after $name", async ({ error, calls }) => {
		let requests = 0;
		const { ranking } = await planSpotlightCompaction(
			[
				userMsg("Profile parser"),
				assistantCall("c-1", "bash", { command: "bench-1" }),
				toolOut("c-1", "bash", bigBody("old benchmark run", 90)),
				assistantReply("Ready."),
			],
			tokenizer,
			{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 500 },
			{
				client: {
					rank: async () => {
						requests++;
						throw error;
					},
				},
				query: "optimize parser",
			},
		);
		expect(requests).toBe(calls);
		expect(ranking.usedSpotlight).toBe(false);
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

	it("ranks turns opened by a parent agent's messages against the newest of them", async () => {
		const entries: SessionEntry[] = [userMsg("List the sensors")];
		// 3 turns x 14 tool calls = 42 regions, enough for turn-level briefs.
		for (const [turn, message] of [undefined, "Check the pump driver", "Write the valve report"].entries()) {
			if (message) {
				entries.push({
					type: "custom_message",
					id: `e-${++seq}`,
					parentId: `e-${seq - 1}`,
					timestamp: new Date().toISOString(),
					customType: "irc:incoming",
					content: `<irc>\nIncoming IRC message from agent \`Main\`:\n\n${message}\n\nReply if expected.\n</irc>`,
					display: true,
					details: { from: "Main", message, fromParent: true },
				});
			}
			for (let i = 0; i < 14; i++) {
				const id = `c-parent-${turn}-${i}`;
				entries.push(assistantCall(id, "read", { path: `src/${turn}-${i}.ts` }));
				entries.push(toolOut(id, "read", bigBody(`file ${turn}-${i}`, 20)));
			}
		}
		entries.push(assistantReply("Done."));

		const seenRequests: SpotlightRequest[] = [];
		const ranker: SpotlightRanker = {
			rank: async req => {
				seenRequests.push(req);
				return {
					scores: { followup: req.items.map(() => 0.5), state: req.items.map(() => 0.5) },
					inputTokens: 100,
					costUsd: 0,
					ms: 1,
					requestId: "req-parent",
				};
			},
		};
		await planSpotlightCompaction(
			entries,
			tokenizer,
			{ ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 7_000 },
			{ client: ranker },
		);

		expect(seenRequests[0].state.intent).toBe("Write the valve report");
		expect(seenRequests[0].items).toHaveLength(3);
		expect(seenRequests[0].items[1]).toContain("[Turn #2] User: Check the pump driver");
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
