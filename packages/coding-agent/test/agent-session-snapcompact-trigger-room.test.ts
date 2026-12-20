/**
 * Snapcompact archive size follows the room under the compaction trigger, not
 * the window: half of what the trigger leaves after the system prompt, kept
 * turns and the archive's text, planned within 60% of the trigger.
 */
import { describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { pendingRetainedPromptsBlock } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { rejectionOf } from "./helpers/rejection";
import {
	archiveResult,
	assistant,
	compactions,
	endTurn,
	latestArchive,
	pinnedModel,
	storedContextTokens,
	stubSummary,
	useSnapcompactSessions,
} from "./helpers/t-agent-session-6";

const SHARE = 0.5;
const TARGET = 0.6;
const NO_ROOM = "could not leave room under the compaction trigger";
const KEPT_ARCHIVE = "keeping its archive because no later summarizing compaction method is usable";
const FILLER = "the quick brown fox jumps over the lazy dog. ";
const CJK_FILLER = "请帮我检查这个函数为什么返回错误的结果并修复它。";
/** Snapcompact draws with installed fonts; a host without a CJK font (a bare CI image) cannot render CJK frames. */
const CJK_DRAWABLE = (await snapcompact.scanRenderability(CJK_FILLER)).isSafe;
/** A 1M window less the default reserve. */
const WINDOW_FIT = 1_000_000 - 16_384;
const OPUS = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000);
const OPUS_200K = pinnedModel("anthropic", "claude-opus-5-5");
const SMALL_TRIGGER = { "compaction.thresholdTokens": 12_000 };
/** A 100k trigger whose archive keeps no user prompts beside it, so the frames alone fill the room. */
const FRAMES_ONLY = { "compaction.thresholdTokens": 100_000, "compaction.v2RetainedMessageBudget": 0 };
// Reads an archive's text in place of its frames (catalog `snapcompact-text-archive`).
const DEEPSEEK = pinnedModel("opencode-go", "deepseek-v4.1-flash", 1_000_000);

const harness = useSnapcompactSessions();

/** What the frame cap charges per frame of `model`'s shape. */
function framePrice(model: Model): number {
	return snapcompact.plannedFrameTokens(snapcompact.resolveShape(model));
}

/** What the frame cap charges per frame of `model`'s shape for a reader of its text: the text a frame holds. */
function textPrice(model: Model): number {
	return Math.ceil((snapcompact.geometry(snapcompact.resolveShape(model)).capacity * 1.15) / 4);
}

function payloadCap(model: Model): number {
	return snapcompact.maxFramesForDataBudget(snapcompact.resolveShape(model), snapcompact.frameDataBytesBudget(model));
}

/** After an empty-archive commit: the tokens outside the frames plus the archive's text-edge reserve. */
function fixedTokens(session: AgentSession, model: Model): number {
	const summary = session.messages.find(message => message.role === "compactionSummary");
	if (!summary) throw new Error("Expected a compaction summary message");
	const archiveText =
		Math.ceil((2 * snapcompact.geometry(snapcompact.resolveShape(model)).capacity * 1.15) / 4) + 2000;
	return storedContextTokens(session) - session.agent.tokenizer.countMessage(summary) + archiveText;
}

/** The frames' room under the trigger: the archive's room less the retained prompts' reserve (at most half of it). */
function frameRoom(session: AgentSession, model: Model, thresholdTokens: number): number {
	const fixed = fixedTokens(session, model);
	const room = Math.min(SHARE * (thresholdTokens - fixed), TARGET * thresholdTokens - fixed);
	const firstKeptEntryId = compactions(session).at(-1)?.firstKeptEntryId ?? "";
	const prompts = pendingRetainedPromptsBlock(session.sessionManager.getModelBranch(), firstKeptEntryId);
	const promptTokens = prompts ? session.agent.tokenizer.countTokens(prompts.text) : 0;
	return room - Math.min(promptTokens, Math.floor(SHARE * room));
}

function expectOnlySummarized(session: AgentSession): void {
	expect(compactions(session)).toMatchObject([{ summary: "summarized" }]);
	expect(latestArchive(session)).toBeUndefined();
}

/** A session whose discarded history needs `turns × ~2.6k` chars of archive (of `filler`); `live` loads it into the agent. */
function createSession(
	model: Model,
	overrides: Record<string, unknown>,
	turns = 64,
	live = false,
	filler = FILLER.repeat(64),
) {
	const sessionManager = SessionManager.inMemory();
	for (let i = 0; i < turns; i++) {
		const timestamp = Date.now() - (turns - i) * 1000;
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `turn ${i}: ${filler}` }],
			timestamp,
		});
		sessionManager.appendMessage({
			...assistant(model, `reply ${i}: ${filler}`, 1000, 1000),
			timestamp: timestamp + 100,
		});
	}
	const session = harness.create(
		model,
		{
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 4000,
			...overrides,
		},
		{ sessionManager },
	);
	if (live) session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	const notices: string[] = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "compaction") notices.push(event.message);
	});
	const noticed = (fragment: string) => notices.some(notice => notice.includes(fragment));
	return { session, noticed };
}

/** maxFrames one manual snapcompact pass requests; a stub commits an empty archive. */
async function planFrames(model: Model, overrides: Record<string, unknown>, setup?: (session: AgentSession) => void) {
	const { session } = createSession(model, overrides);
	setup?.(session);
	const spy = vi
		.spyOn(snapcompact, "compact")
		.mockImplementation(async preparation => archiveResult(preparation.firstKeptEntryId, 0));
	await session.compact(undefined, { mode: "snapcompact" });
	const frames = spy.mock.calls[0]?.[1]?.maxFrames;
	spy.mockRestore();
	if (frames === undefined) throw new Error("snapcompact.compact was not called");
	return { frames, session };
}

/** A 500-turn history at a 100k trigger, prompted with `repeats` filler sentences that trigger pre-prompt compaction. */
async function promptLarge(overrides: Record<string, unknown>, repeats: number) {
	const settings = { "compaction.thresholdTokens": 100_000, "compaction.asyncEnabled": false, ...overrides };
	const { session, noticed } = createSession(OPUS, settings, 500, true);
	// Answer every request with "ok", recording the stored context and compaction count it saw.
	const requests: { tokens: number; compactions: number }[] = [];
	session.agent.streamFn = createMockModel({
		handler: () => {
			requests.push({ tokens: storedContextTokens(session), compactions: compactions(session).length });
			return { content: ["ok"] };
		},
	}).stream;
	const prompt = `please read this: ${FILLER.repeat(repeats)}`;
	const promptTokens = session.agent.tokenizer.countMessage({ role: "user", content: prompt, timestamp: Date.now() });
	await session.prompt(prompt);
	const first = requests[0];
	if (!first) throw new Error("Expected a model request");
	return { session, noticed, promptTokens, first };
}

/**
 * A 200-turn session of short `decision i` prompts beside long replies at a 100k trigger, with kept turns large
 * enough that the 60% target, not the archive share, bounds the room: frames sized first would fill it and leave
 * the ~6k tokens of prompts a cut remainder.
 */
function createDecisionSession(
	model: Model = OPUS_200K,
	overrides: Record<string, unknown> = {},
	body: (i: number) => string = () => FILLER.repeat(2),
): AgentSession {
	const sessionManager = SessionManager.inMemory();
	const turns = 200;
	for (let i = 0; i < turns; i++) {
		const timestamp = Date.now() - (turns - i) * 1000;
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `decision ${i}: keep rule ${i}. ${body(i)}` }],
			timestamp,
		});
		sessionManager.appendMessage({
			...assistant(model, `reply ${i}: ${FILLER.repeat(64)}`, 1000, 1000),
			timestamp: timestamp + 100,
		});
	}
	return harness.create(
		model,
		{
			"compaction.methodOrder": ["snapcompact", "soft"],
			"compaction.autoContinue": false,
			"compaction.keepRecentTokens": 8_000,
			"compaction.thresholdTokens": 100_000,
			...overrides,
		},
		{ sessionManager },
	);
}

/** The retained-prompt text beside the session's archive, or "" when it keeps none. */
function retainedPromptText(session: AgentSession): string {
	const summary = session.messages.find(message => message.role === "compactionSummary");
	const prompts = summary?.role === "compactionSummary" ? summary.retainedPrompts?.[0] : undefined;
	return prompts?.type === "text" ? prompts.text : "";
}

/** The oldest summarized prompt survives beside the archive, uncut, and the context stays under the 60% target. */
function expectEveryDecisionRetained(session: AgentSession): void {
	const retained = retainedPromptText(session);
	expect(retained).toContain("decision 0: keep rule 0");
	expect(retained).not.toContain("The retained budget ran out");
	expect(storedContextTokens(session)).toBeLessThanOrEqual(TARGET * 100_000);
}

/** A manual snapcompact pass at a 100k trigger lands between 40% and the 60% target. */
function expectInTargetBand(session: AgentSession): void {
	const stored = storedContextTokens(session);
	expect(stored).toBeLessThanOrEqual(TARGET * 100_000);
	// The archive still fills most of the allowed room rather than collapsing.
	expect(stored).toBeGreaterThan(0.4 * 100_000);
}

describe("snapcompact archive sized by the compaction trigger", () => {
	it("scales the frame budget with the trigger (global or per-model) and ignores the window above it", async () => {
		const low = (await planFrames(OPUS, { "compaction.thresholdTokens": 80_000 })).frames;
		const high = (await planFrames(OPUS, { "compaction.thresholdTokens": 160_000 })).frames;
		const smallWindow = (
			await planFrames(pinnedModel("anthropic", "claude-opus-5-5", 300_000), {
				"compaction.thresholdTokens": 160_000,
			})
		).frames;
		const perModel = await planFrames(OPUS, {
			"compaction.modelThresholds": { "anthropic/claude-opus-5-5": "f80000" },
		});

		expect(smallWindow).toBe(high);
		expect(perModel.frames).toBe(low);
		expect(low).toBeGreaterThan(0);
		expect(high).toBeGreaterThan(2 * low - 2);
		expect(low * framePrice(OPUS)).toBeLessThanOrEqual(SHARE * 80_000);
		expect(high * framePrice(OPUS)).toBeLessThanOrEqual(SHARE * 160_000);
		// The window alone would allow the full payload cap.
		expect(low).toBeLessThan(payloadCap(OPUS));
	});

	it("lets a large trigger plan past the default 3 MB of frames on the official endpoint", async () => {
		// A proxy keeps the default byte cap (agent-session-snapcompact-budget); the official endpoint does not.
		const frames = (await planFrames(OPUS, { "compaction.thresholdTokens": 600_000 })).frames;
		const shape = snapcompact.resolveShape(OPUS);
		expect(frames).toBeGreaterThan(
			snapcompact.maxFramesForDataBudget(shape, snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET),
		);
		// The trigger, not the 60 MB frame share, decides the official count.
		expect(frames).toBeLessThan(payloadCap(OPUS));
		expect(frames * framePrice(OPUS)).toBeLessThanOrEqual(SHARE * 600_000);
	});

	it("never plans the compacted context past 60% of the trigger when kept turns fill much of it", async () => {
		const { frames, session } = await planFrames(OPUS, {
			"compaction.thresholdTokens": 100_000,
			"compaction.keepRecentTokens": 30_000,
		});
		const fixed = fixedTokens(session, OPUS);
		// Half the room alone would allow another frame; the 60% target is what binds.
		expect(SHARE * (100_000 - fixed)).toBeGreaterThanOrEqual((frames + 1) * framePrice(OPUS));
		expect(frames).toBeGreaterThan(0);
		expect(frames * framePrice(OPUS)).toBeLessThanOrEqual(TARGET * 100_000 - fixed);
	});

	it("keeps every summarized user prompt beside an archive whose frames would fill the target", async () => {
		const session = createDecisionSession();
		await session.compact(undefined, { mode: "snapcompact" });

		expect(latestArchive(session)?.frames.length).toBeGreaterThan(1);
		expectEveryDecisionRetained(session);
	});

	it("sizes the trigger room without the kept turns' opaque reasoning replay bytes", async () => {
		const frames = async (signature: string): Promise<number> => {
			const planned = await planFrames(OPUS, { "compaction.thresholdTokens": 100_000 }, session => {
				// A kept assistant turn whose replay signature the trigger's stored count skips.
				session.sessionManager.appendMessage({
					...assistant(OPUS, "", 1000, 10),
					content: [
						{ type: "thinking", thinking: "short", thinkingSignature: signature },
						{ type: "text", text: "kept answer" },
					],
				});
			});
			return planned.frames;
		};
		// Both signatures outweigh keepRecentTokens, so the same turns stay kept.
		const plain = await frames("x".repeat(40_000));
		expect(plain).toBeGreaterThan(1);
		// ~30k more tokens of signature text, which the trigger never counts.
		expect(await frames("x".repeat(160_000))).toBe(plain);
	});

	it("follows the active model's trigger after a model switch", async () => {
		const haiku = pinnedModel("anthropic", "claude-haiku-4-5");
		// 20% of each model's window: 200k on Opus 1M, 40k on Haiku 200k.
		const { session } = createSession(OPUS, { "compaction.thresholdPercent": 20 });
		const requested: number[] = [];
		vi.spyOn(snapcompact, "compact").mockImplementation(async (_preparation, options) => {
			requested.push(options?.maxFrames ?? -1);
			throw new Error("stop after sizing");
		});
		const stopped = { message: "stop after sizing" };
		expect(await rejectionOf(session.compact(undefined, { mode: "snapcompact" }))).toMatchObject(stopped);
		session.agent.setModel(haiku);
		expect(await rejectionOf(session.compact(undefined, { mode: "snapcompact" }))).toMatchObject(stopped);

		const [onOpus, onHaiku] = requested;
		expect(onHaiku).toBeGreaterThan(0);
		expect(onHaiku * framePrice(haiku)).toBeLessThanOrEqual(SHARE * 40_000);
		expect(onOpus).toBeGreaterThan(onHaiku);
	});

	it("divides the room by a billing-verified frame price and keeps the ceiling for an unverified one", async () => {
		// gpt-5.5's rule is billing-verified, gpt-5.4's is not; both bill a 1568px frame alike.
		const verified = pinnedModel("openai", "gpt-5.5", 1_000_000);
		const unverified = pinnedModel("openai", "gpt-5.4", 1_000_000);
		const price = snapcompact.resolveShape(verified).frameTokenEstimate;
		expect(snapcompact.resolveShape(unverified).frameTokenEstimate).toBe(price);
		expect(price).toBe(2882);

		// Room for 15 frames at 2,882 but not at 3,000, so a near-miss divisor fails too.
		const thresholdTokens = 102_000;
		const plan = async (model: Model): Promise<{ frames: number; room: number }> => {
			const { frames, session } = await planFrames(model, { "compaction.thresholdTokens": thresholdTokens });
			return { frames, room: frameRoom(session, model, thresholdTokens) };
		};
		const atPrice = await plan(verified);
		const atCeiling = await plan(unverified);
		expect(atPrice.frames).toBe(Math.floor(atPrice.room / price));
		expect(atCeiling.frames).toBe(Math.floor(atCeiling.room / snapcompact.FRAME_TOKEN_ESTIMATE));
		expect(atPrice.frames).toBeGreaterThan(atCeiling.frames);
		expect(atPrice.frames).toBeLessThan(payloadCap(verified));
	});

	it("divides the room by the text a frame holds for a reader of the archive's text", async () => {
		// The room for two frames' worth of text; priced as images, the payload cap would decide.
		const thresholdTokens = 40_000;
		const { frames, session } = await planFrames(DEEPSEEK, { "compaction.thresholdTokens": thresholdTokens });
		const room = frameRoom(session, DEEPSEEK, thresholdTokens);
		expect(frames).toBe(Math.floor(room / textPrice(DEEPSEEK)));
		expect(frames).toBeLessThan(Math.min(Math.floor(room / framePrice(DEEPSEEK)), payloadCap(DEEPSEEK)));
	});

	it("commits a manual archive with no room under the trigger, but hands an automatic one to the next method", async () => {
		// Manual `/compact` keeps only its reduction and window-fit checks: a one-frame archive above a tiny trigger lands.
		const manual = createSession(OPUS, SMALL_TRIGGER).session;
		const compactSpy = vi.spyOn(snapcompact, "compact");
		await manual.compact(undefined, { mode: "snapcompact" });
		expect(compactSpy.mock.calls[0]?.[1]?.maxFrames).toBe(1);
		expect(latestArchive(manual)?.frames.length).toBe(1);
		expect(storedContextTokens(manual)).toBeGreaterThan(12_000);

		// Automatic: the kept turns, text edges and one frame already exceed 80% of the 12k trigger.
		const { session, noticed } = createSession(OPUS, SMALL_TRIGGER);
		const summarize = stubSummary();
		// The rejected snapcompact pass ends first; wait for the method that commits.
		await endTurn(session, assistant(OPUS, "Done.", 60_000, 100), { untilResult: true });
		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(compactSpy.mock.calls[1]?.[1]?.maxFrames).toBe(1);
		expect(noticed(NO_ROOM)).toBe(true);
		expect(summarize).toHaveBeenCalledTimes(1);
		expectOnlySummarized(session);
	});

	it.each([
		{ label: "snapcompact-only", methodOrder: ["snapcompact"] },
		// Shake finds nothing to drop in a text-only history, so it cannot replace the archive.
		{ label: "snapcompact-then-shake", methodOrder: ["snapcompact", "shake"] },
	])(
		"keeps a $label threshold archive that fits the window when even one frame leaves no room under the trigger",
		async ({ methodOrder }) => {
			const settings = { ...SMALL_TRIGGER, "compaction.methodOrder": methodOrder };
			const { session, noticed } = createSession(OPUS, settings, 64, true);
			const uncompacted = storedContextTokens(session);
			await endTurn(session, assistant(OPUS, "Done.", 60_000, 100));

			expect(noticed(KEPT_ARCHIVE)).toBe(true);
			expect(latestArchive(session)?.frames.length).toBe(1);
			const after = storedContextTokens(session);
			expect(after).toBeLessThan(uncompacted / 2);
			expect(after).toBeLessThanOrEqual(WINDOW_FIT);
		},
	);

	const overflow: Partial<AssistantMessage> = {
		stopReason: "error",
		errorMessage: "prompt is too long: 600000 tokens > 200000 maximum",
	};
	it.each([
		{ reason: "overflow", turns: 400, end: { ...assistant(OPUS_200K, "", 600_000), ...overflow }, retries: 1 },
		// Reported input below the 200k window and above the 12k trigger.
		{
			reason: "incomplete",
			turns: 100,
			end: { ...assistant(OPUS_200K, "", 150_000), stopReason: "length" as const },
			retries: 1,
		},
		{ reason: "idle", turns: 400, end: undefined, retries: 0 },
	])(
		"keeps $reason recovery on the window fit: an archive above the trigger is committed",
		async ({ reason, turns, end, retries }) => {
			const settings = {
				...SMALL_TRIGGER,
				"compaction.methodOrder": ["snapcompact"],
				"compaction.idleMethodOrder": ["snapcompact"],
				"contextPromotion.enabled": false,
			};
			const { session, noticed } = createSession(OPUS_200K, settings, turns, true);
			const retry = vi.spyOn(session.agent, "continue").mockResolvedValue();
			const reasons: string[] = [];
			session.subscribe(event => {
				if (event.type === "auto_compaction_start") reasons.push(event.reason);
			});
			if (end) await endTurn(session, end);
			else await session.runIdleCompaction();
			await session.waitForIdle();

			expect(reasons).toEqual([reason]);
			// Above the recovery band, inside the window: the archive lands and a turn recovery still retries.
			expect(latestArchive(session)?.frames.length).toBeGreaterThan(0);
			expect(storedContextTokens(session)).toBeGreaterThan(0.8 * 12_000);
			expect(noticed(NO_ROOM)).toBe(false);
			expect(retry).toHaveBeenCalledTimes(retries);
		},
	);

	it("counts a pending prompt toward the 60% target when it triggers pre-prompt compaction", async () => {
		// ~22k tokens of prompt, not yet in the session when the pre-prompt pass sizes the archive.
		const { session, promptTokens, first } = await promptLarge({}, 2_200);

		expect(latestArchive(session)?.frames.length).toBeGreaterThan(0);
		expect(first.compactions).toBe(1);
		// The stored context at request time is the compacted history; the prompt rides on top.
		expect(first.tokens + promptTokens).toBeLessThanOrEqual(TARGET * 100_000);
	});

	it("hands a pre-prompt archive the pending prompt pushes over the recovery band to the next method", async () => {
		const summarize = stubSummary();
		// ~70k tokens of prompt: even a one-frame archive plus the prompt is above 80% of the trigger.
		const { session, noticed, promptTokens, first } = await promptLarge({}, 7_000);

		expect(promptTokens).toBeGreaterThan(0.6 * 100_000);
		expect(noticed(`${NO_ROOM}; trying`)).toBe(true);
		expect(summarize).toHaveBeenCalledTimes(1);
		// The request went out on the next method's summary, not on the snapcompact archive.
		expect(first.compactions).toBe(1);
		expectOnlySummarized(session);
	});

	it("re-renders toward 60% of the trigger, dropping the oldest frames when a render overshoots", async () => {
		const { session } = createSession(OPUS, FRAMES_ONLY, 500);
		const compact = snapcompact.compact;
		const calls: number[] = [];
		vi.spyOn(snapcompact, "compact").mockImplementation((preparation, options) => {
			calls.push(options?.maxFrames ?? -1);
			// First render ignores the budget, as if the text estimate had run short.
			return compact(preparation, calls.length === 1 ? { ...options, maxFrames: 30 } : options);
		});

		await session.compact(undefined, { mode: "snapcompact" });

		expect(calls.length).toBeGreaterThanOrEqual(2);
		const last = calls.at(-1) ?? 0;
		expect(last).toBeGreaterThan(0);
		expect(last).toBeLessThan(30);
		expect(latestArchive(session)?.frames.length).toBe(last);
		expectInTargetBand(session);
	});

	it.skipIf(!CJK_DRAWABLE)("keeps the newest token-dense prompts when the block outgrows its reserve", async () => {
		// ~60k tokens of CJK prompts, ~3x their ~4 chars a token budget: past half the archive room, so the reserve caps them.
		const session = createDecisionSession(OPUS_200K, {}, () => CJK_FILLER.repeat(16));
		await session.compact(undefined, { mode: "snapcompact" });

		expect(latestArchive(session)).toBeDefined();
		const retained = retainedPromptText(session);
		// Cut to the reserve, by the prompts' real token count rather than their ~4 chars a token budget.
		expect(retained).toContain("The retained budget ran out");
		const firstKeptEntryId = compactions(session).at(-1)?.firstKeptEntryId ?? "";
		const newest = pendingRetainedPromptsBlock(session.sessionManager.getModelBranch(), firstKeptEntryId, 200)?.text;
		const newestDecision = newest?.match(/decision \d+: keep rule \d+\. \S+/g)?.at(-1);
		expect(newestDecision).toBeDefined();
		expect(retained).toContain(newestDecision ?? "");
		expect(storedContextTokens(session)).toBeLessThanOrEqual(TARGET * 100_000);
	});

	it("fits the retained prompts under a window whose reserve sits below the trigger's target", async () => {
		// The window less its 55k reserve (45k) holds less than 60% of the 99k trigger (59.4k), and ~23k tokens of
		// prompts would fill the trigger's room past it.
		const session = createDecisionSession(
			pinnedModel("anthropic", "claude-opus-5-5", 100_000),
			{ "compaction.thresholdTokens": 99_000, "compaction.reserveTokens": 55_000 },
			() => FILLER.repeat(10),
		);
		await session.compact(undefined, { mode: "snapcompact" });

		expect(latestArchive(session)).toBeDefined();
		expect(retainedPromptText(session)).toContain("decision");
		expect(storedContextTokens(session)).toBeLessThanOrEqual(100_000 - 55_000);
	});

	it("keeps the retained prompts' reserve when it re-renders an overshooting archive", async () => {
		const session = createDecisionSession();
		const compact = snapcompact.compact;
		const calls: number[] = [];
		vi.spyOn(snapcompact, "compact").mockImplementation((preparation, options) => {
			calls.push(options?.maxFrames ?? -1);
			// First render ignores the budget, as if the text estimate had run short.
			return compact(preparation, calls.length === 1 ? { ...options, maxFrames: 30 } : options);
		});

		await session.compact(undefined, { mode: "snapcompact" });

		// The cut-back fits the frames under the target less the prompts' reserve, not the whole target.
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(latestArchive(session)?.frames.length).toBeGreaterThan(1);
		expectEveryDecisionRetained(session);
	});

	it.each(
		[
			{ name: "English", filler: undefined },
			// CJK tokenizes at several times the chars-per-token estimate, so the cut-back measures the text per frame:
			// priced at ~4 chars a token the overshoot would cut a 30-frame render to one.
			{ name: "CJK", filler: CJK_FILLER.repeat(40) },
		].filter(row => CJK_DRAWABLE || row.filler === undefined),
	)(
		"cuts a reader of the archive's text back toward 60% by the text each frame holds when a render overshoots: $name",
		async ({ filler }) => {
			const { session } = createSession(DEEPSEEK, FRAMES_ONLY, 500, false, filler);
			const compact = snapcompact.compact;
			const calls: number[] = [];
			vi.spyOn(snapcompact, "compact").mockImplementation((preparation, options) => {
				calls.push(options?.maxFrames ?? -1);
				return compact(preparation, calls.length === 1 ? { ...options, maxFrames: 30 } : options);
			});

			await session.compact(undefined, { mode: "snapcompact" });

			// Measured as the text it reads, the overshoot is cut back under the target...
			expect(calls.length).toBeGreaterThanOrEqual(2);
			expect(compactions(session).at(-1)?.tokensAfter).toBeLessThanOrEqual(TARGET * 100_000);
			// ...at the text each frame holds, so it keeps the frames the plan fit, not one.
			const [planned = 0] = calls;
			expect(planned).toBeGreaterThan(1);
			expect(latestArchive(session)?.frames.length).toBeGreaterThanOrEqual(planned);
		},
	);

	it("lands a real archive under the target, priced as the trigger counts it", async () => {
		const { session } = createSession(OPUS, FRAMES_ONLY, 500);
		const spy = vi.spyOn(snapcompact, "compact");
		await session.compact(undefined, { mode: "snapcompact" });
		expect(spy).toHaveBeenCalledTimes(1);
		expectInTargetBand(session);
		const frames = latestArchive(session)?.frames.length ?? 0;
		expect(frames).toBeGreaterThan(3);
		// Tokens the tokenizer charges for the committed frames, i.e. the summary minus its text-only form.
		const summary = session.messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary") throw new Error("Expected a compaction summary message");
		const textOnly = { ...summary, blocks: (summary.blocks ?? []).filter(block => block.type === "text") };
		const frameTokens =
			session.agent.tokenizer.countMessage(summary) - session.agent.tokenizer.countMessage(textOnly);
		expect(frameTokens).toBeLessThanOrEqual(frames * framePrice(OPUS));
	});
});
