/**
 * End-to-end session coverage for Antigravity CLI's 150,000-byte conversation
 * replay limit across retry fallback selection, cooldown-expiry primary
 * restoration, pending messages, and advisor fallback/restore.
 */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { planTurn, replayPrompt, transcriptDigest } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import {
	bundled,
	errorStream,
	GPT4O,
	lastAssistant,
	MINI,
	type Reply,
	scriptedAgent,
	sel,
	SONNET,
	textStream,
	turn,
	useRetryFallbackHarness,
} from "./helpers/retry-fallback-harness";

const REPLAY_TEXT_LIMIT = 150_000;
const AGY_CARBON = "antigravity-cli/gemini-4-carbon";
const RATE_LIMITED = { throw: "rate limit exceeded retry-after-ms=200" };
const OVERSIZED_TEXT = "x".repeat(REPLAY_TEXT_LIMIT + 10_000);

function frozenClock(): (ms: number) => void {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return ms => {
		now += ms;
	};
}

function registryOf(tools: AgentTool<any, any>[]): Map<string, AgentTool> {
	return new Map(tools.map(tool => [tool.name, tool as AgentTool]));
}

function growAndWaitTool(advance: (ms: number) => void) {
	const toolSchema = type({ ms: type("number"), bytes: type("number") });
	const tool: AgentTool<typeof toolSchema, { ms: number; bytes: number }> = {
		name: "step_work",
		label: "StepWork",
		description: "Advance clock and emit payload",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			advance(params.ms);
			return { content: [{ type: "text", text: "w".repeat(params.bytes) }], details: params };
		},
	};
	return tool;
}

function stepCall(id: string, ms: number, bytes: number): ToolCall {
	return { type: "toolCall", id, name: "step_work", arguments: { ms, bytes } };
}

describe("AgentSession Antigravity CLI replay fit", () => {
	const h = useRetryFallbackHarness();
	beforeEach(() => {
		h.authStorage.keys.setRuntime("antigravity-cli", "test-token");
	});

	it("keeps a continuing tool loop and subsequent prompts on the fallback past cooldown once replay exceeds REPLAY_TEXT_LIMIT, then restores after compaction", async () => {
		const advance = frozenClock();
		const tool = growAndWaitTool(advance);
		const cooldownMs = 5 * 60 * 1000;
		const { session, requested } = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"retry.maxRetries": 1,
				"retry.fallbackRevertPolicy": "cooldown-expiry",
			},
			agent: { state: { tools: [tool] } },
			session: {
				toolRegistry: registryOf([tool]),
				sideStreamFn: model => textStream(model, "Concise summary of the fallback tool loop."),
			},
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) {
						return errorStream(model, {
							errorMessage: "Antigravity backend unavailable",
							errorStatus: 503,
						});
					}
					// Validate that a real replayPrompt on the restored call fits REPLAY_TEXT_LIMIT.
					replayPrompt(context.messages);
					return { content: [`restored:${sel(model)}`] };
				}
				if (attempt === 0) return { content: [stepCall("c1", 1_000, 90_000)] };
				if (attempt === 1) return { content: [stepCall("c2", cooldownMs, 80_000)] };
				return { content: [`served:${sel(model)}`] };
			},
		});

		await turn(session, "Run the tool loop across the 5-minute primary cooldown");

		// Step c2 grew the transcript past 150 KB and crossed the 5-minute cooldown; the session MUST
		// stay on SONNET instead of reverting into a guaranteed REPLAY_TEXT_LIMIT error on AGY_CARBON.
		expect(requested).toEqual([AGY_CARBON, SONNET, SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(session.servingModel).toMatchObject({ selector: SONNET, isFallback: true });

		// A follow-up prompt while still above REPLAY_TEXT_LIMIT also stays on the working fallback.
		advance(cooldownMs);
		await turn(session, "Follow-up while transcript still exceeds REPLAY_TEXT_LIMIT");
		expect(requested).toEqual([AGY_CARBON, SONNET, SONNET, SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);

		// Compacting the history brings the replay back under REPLAY_TEXT_LIMIT, allowing restoration.
		await session.compact();
		await turn(session, "Prompt after compaction");
		expect(sel(session.model!)).toBe(AGY_CARBON);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: `restored:${AGY_CARBON}` }]);
	});

	it("stays on the fallback when an incoming prompt itself pushes the replay past REPLAY_TEXT_LIMIT", async () => {
		const advance = frozenClock();
		const { session, requested } = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) return RATE_LIMITED;
					replayPrompt(context.messages);
					return { content: ["agy-ok"] };
				}
				return { content: ["x".repeat(120_000)] };
			},
		});

		await turn(session, "First turn falls back and writes 120 KB");
		expect(requested).toEqual([AGY_CARBON, SONNET]);

		advance(60_000);
		await turn(session, "y".repeat(40_000));
		expect(requested).toEqual([AGY_CARBON, SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
	});

	it("stays on the fallback when a queued followUp pushes replay past REPLAY_TEXT_LIMIT, and restores when a checkpoint covers the prefix", async () => {
		const advance = frozenClock();
		const { session, requested } = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) return { content: ["x".repeat(120_000)] };
					if (attempt === 1) return RATE_LIMITED;
					const plan = planTurn(context.messages, undefined);
					if (plan.kind !== "resume") replayPrompt(plan.replay);
					return { content: ["restored-from-checkpoint"] };
				}
				return { content: ["short-fallback-reply"] };
			},
		});

		// Turn 1 runs on AGY_CARBON and leaves a checkpoint covering its 120 KB prefix.
		await turn(session, "Seed 120 KB on primary");
		const seededAssistant = lastAssistant(session);
		const prefixDigest = transcriptDigest([
			{ role: "user", content: [{ type: "text", text: "Seed 120 KB on primary" }], timestamp: 0 },
			seededAssistant,
		]);
		seededAssistant.providerPayload = {
			type: "antigravityCli",
			conversationId: "00000000-0000-4000-8000-000000000009",
			digest: prefixDigest,
			checkpoint: { steps: 2, generations: 1, executions: 0 },
		};

		// Turn 2 rate-limits on AGY_CARBON and falls back to SONNET (short reply).
		await turn(session, "Trigger fallback after checkpoint");
		expect(requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET]);

		// Cooldown expires; a queued followUp exceeding REPLAY_TEXT_LIMIT stays on SONNET.
		advance(60_000);
		await session.followUp("z".repeat(REPLAY_TEXT_LIMIT + 5_000));
		await session.waitForIdle();
		expect(requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET, SONNET]);

		// Control: in a fresh session where a checkpoint covers an oversized prefix and the post-checkpoint
		// tail is small, cooldown expiry restores AGY_CARBON without replaying the prefix.
		const run2 = h.fallback({
			model: AGY_CARBON,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: (model, { attempt, context }) => {
				if (sel(model) === AGY_CARBON) {
					if (attempt === 0) return { content: [OVERSIZED_TEXT] };
					if (attempt === 1) return RATE_LIMITED;
					const plan = planTurn(context.messages, undefined);
					if (plan.kind !== "resume") replayPrompt(plan.replay);
					return { content: ["restored-via-checkpoint"] };
				}
				return { content: ["short-fallback-reply"] };
			},
		});
		await turn(run2.session, "Seed oversized turn with checkpoint");
		const ckptAssistant = lastAssistant(run2.session);
		ckptAssistant.providerPayload = {
			type: "antigravityCli",
			conversationId: "00000000-0000-4000-8000-000000000010",
			digest: transcriptDigest([
				{ role: "user", content: [{ type: "text", text: "Seed oversized turn with checkpoint" }], timestamp: 0 },
				ckptAssistant,
			]),
			checkpoint: { steps: 2, generations: 1, executions: 0 },
		};
		await turn(run2.session, "Trigger fallback");
		expect(run2.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET]);

		advance(60_000);
		await run2.session.followUp("Small follow-up after checkpoint");
		await run2.session.waitForIdle();
		expect(run2.requested).toEqual([AGY_CARBON, AGY_CARBON, SONNET, AGY_CARBON]);
		expect(sel(run2.session.model!)).toBe(AGY_CARBON);
	});

	it("skips an antigravity-acp fallback candidate whose replay would exceed REPLAY_TEXT_LIMIT", async () => {
		const { session, requested } = h.fallback({
			model: SONNET,
			chains: [AGY_CARBON, GPT4O],
			settings: { "retry.maxRetries": 1 },
			respond: {
				[SONNET]: [RATE_LIMITED],
				[AGY_CARBON]: [{ throw: "should not be selected for oversized replay" }],
				[GPT4O]: [{ content: ["recovered on fitting fallback"] }],
			},
		});

		await turn(session, OVERSIZED_TEXT);

		expect(requested).toEqual([SONNET, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
	});

	it("keeps an advisor on its fallback past cooldown and skips antigravity-acp advisor fallbacks when replay exceeds REPLAY_TEXT_LIMIT", async () => {
		const advance = frozenClock();
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const quota1s =
			"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";
		const readSchema = type({ bytes: type("number") });
		const readTool: AgentTool<typeof readSchema, { bytes: number }> = {
			name: "read",
			label: "Read",
			description: "Read payload",
			parameters: readSchema,
			async execute(_id, params) {
				advance(2_000);
				return { content: [{ type: "text", text: "r".repeat(params.bytes) }], details: params };
			},
		};
		const advisor = scriptedAgent(bundled(AGY_CARBON), (model, { attempt }): Reply => {
			if (sel(model) === AGY_CARBON && attempt === 0) return { throw: quota1s };
			if (sel(model) === SONNET && attempt === 0) {
				return {
					content: [
						{ type: "toolCall", id: "adv-r1", name: "read", arguments: { bytes: REPLAY_TEXT_LIMIT + 5_000 } },
					],
				};
			}
			return { content: [`advisor:${sel(model)}`] };
		});
		const run = h.fallback({
			model: MINI,
			chains: { advisor: [SONNET] },
			roles: { advisor: `${AGY_CARBON}:high` },
			settings: { "advisor.syncBacklog": "1", "retry.fallbackRevertPolicy": "cooldown-expiry" },
			session: {
				advisorStreamFn: advisor.agent.streamFn,
				advisorTools: fixedAdvisorTools(readTool),
			},
		});
		run.session.setAdvisorEnabled(true);

		await turn(run.session, "First primary turn triggers advisor fallback and oversized advisor tool result");
		expect(await run.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		advance(5_000);
		await turn(run.session, "Second primary turn runs after advisor cooldown expired");
		expect(await run.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisor.requested).toEqual([AGY_CARBON, SONNET, SONNET, SONNET]);
		expect(sel(run.session.getAdvisorAgent()!.requireModel())).toBe(SONNET);

		// Also verify advisor fallback selection skips an antigravity-acp candidate on an oversized history.
		const advisor2 = scriptedAgent(bundled(SONNET), (model, { attempt }): Reply => {
			if (sel(model) === SONNET && attempt === 0) {
				return {
					content: [
						{ type: "toolCall", id: "adv2-r1", name: "read", arguments: { bytes: REPLAY_TEXT_LIMIT + 5_000 } },
					],
				};
			}
			if (sel(model) === SONNET && attempt === 2) return { throw: quota1s };
			if (sel(model) === AGY_CARBON) return { throw: "should not select antigravity-acp advisor fallback" };
			return { content: [`advisor2:${sel(model)}`] };
		});
		const run2 = h.fallback({
			model: MINI,
			chains: { advisor: [AGY_CARBON, GPT4O] },
			roles: { advisor: SONNET },
			settings: { "advisor.syncBacklog": "1" },
			session: {
				advisorStreamFn: advisor2.agent.streamFn,
				advisorTools: fixedAdvisorTools(readTool),
			},
		});
		run2.session.setAdvisorEnabled(true);

		await turn(run2.session, "Grow advisor history past REPLAY_TEXT_LIMIT");
		expect(await run2.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		await turn(run2.session, "Trigger advisor fallback on oversized advisor history");
		expect(await run2.session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisor2.requested).toEqual([SONNET, SONNET, SONNET, GPT4O]);
		expect(sel(run2.session.getAdvisorAgent()!.requireModel())).toBe(GPT4O);
	});
});
