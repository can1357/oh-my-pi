import { describe, expect, it, vi } from "bun:test";
import { Agent, RESCUE_SHAKE_CONFIG } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as snapcompact from "@oh-my-pi/snapcompact";
import {
	archiveResult,
	assistant,
	compactions,
	endTurn,
	frames,
	pinnedModel,
	useSnapcompactSessions,
} from "./helpers/t-agent-session-6";

/**
 * Regression test for the snapcompact frame dead-end: a branch ending on a snapcompact archive billed past the
 * threshold leaves prepareCompaction nothing to summarize, and the elide/image tiers only inspect messages, so the
 * no-progress warning re-fired on every resume (a shape #4786's rescue missed). The rescue rebuilds the trailing
 * archive at a threshold-derived frame budget, persists it, and skips the misleading warning.
 */
const NO_PROGRESS = "Compaction freed too little context to make progress";
const IMAGE_REMEDY = "reduce archived image frames (";
const SEEDED = 16;
const CJK_QUESTION = "请帮我检查这个函数为什么返回错误的结果并修复它。";
const CJK_ANSWER = "我查看了代码，问题在于循环边界条件，已经修改并通过测试。";
/** Snapcompact draws with installed fonts; a host without a CJK font (a bare CI image) cannot render this archive. */
const CJK_DRAWABLE = (await snapcompact.scanRenderability(`¶user: 第0轮 ${CJK_QUESTION}\n¶ai: 回复0 ${CJK_ANSWER}`))
	.isSafe;
const SONNET = pinnedModel("anthropic", "claude-sonnet-4-5");
/** End a threshold-tripping turn against the 60k trigger; `resume` runs maintenance without extending the branch. */
function maintain(session: AgentSession, resume = true): Promise<void> {
	return endTurn(session, assistant(SONNET, "Done.", 190_000, 1000), { resume });
}

const harness = useSnapcompactSessions();

/**
 * An archive of 40 turns carrying assistant reasoning, or of `text`, on `frame` (a tiny PNG by default); `textless`
 * keeps only its text edges, as one written before `Archive.text` does.
 */
function archiveData(frameCount = SEEDED, text = defaultArchiveText(), frame?: snapcompact.Frame, textless = false) {
	return {
		snapcompact: {
			frames: frame ? Array.from({ length: frameCount }, () => frame) : frames(frameCount),
			...(textless ? { textHead: text.slice(0, 200), textTail: text.slice(-200) } : { text }),
			totalChars: text.length,
			truncatedChars: 0,
		},
	};
}

function defaultArchiveText(): string {
	return Array.from(
		{ length: 40 },
		(_, i) => `¶user: turn ${i}\n¶think: private plan ${i}\n\nstill planning ${i}\n¶ai: reply ${i}`,
	).join("\n");
}

interface Setup {
	frameCount?: number;
	/** The stale archive's kept source text. */
	text?: string;
	/** The archive's frame, repeated `frameCount` times. */
	frame?: snapcompact.Frame;
	/** The stale archive keeps text edges but no source text (written before `Archive.text`). */
	textless?: boolean;
	model?: Model;
	/** Seed no archive; a `session_before_compact` hook writes one (post-pass dead-end). */
	hookArchive?: boolean;
	/** A kept tool result after the archive, or before it (still re-emitted by buildSessionContext). */
	kept?: { text: string; beforeArchive?: boolean };
	/** Context usage stays over the band even after a rebuild. */
	stuck?: boolean;
	/** The compaction trigger (60k by default). */
	thresholdTokens?: number;
}

/** A session whose branch ends on a stale snapcompact archive, with turn/shake/usage stubs and notice capture. */
async function setup(options: Setup = {}) {
	const sessionManager = SessionManager.inMemory();
	let extensionRunner: ExtensionRunner | undefined;
	if (options.hookArchive) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("session_before_compact", async ({ preparation }) => ({
					compaction: {
						summary: "compacted",
						firstKeptEntryId: preparation.firstKeptEntryId,
						tokensBefore: preparation.tokensBefore,
						preserveData: archiveData(options.frameCount, options.text, options.frame, options.textless),
					},
				}));
			},
			process.cwd(),
			new EventBus(),
			runtime,
		);
		extensionRunner = new ExtensionRunner([extension], runtime, process.cwd(), sessionManager, harness.modelRegistry);
	}
	const userId = sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	const { kept } = options;
	const appendKept = () =>
		kept &&
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call-kept",
			toolName: "bash",
			content: [{ type: "text", text: kept.text }],
			isError: false,
			timestamp: Date.now(),
		});
	if (kept?.beforeArchive) appendKept();
	if (!options.hookArchive) {
		const legend = "- `¶user:`, `¶think:`, `¶ai:`, `¶call:`: user, assistant reasoning, assistant reply, tool call.";
		sessionManager.appendCompaction(legend, "stale", userId, 150_000, {
			preserveData: archiveData(options.frameCount, options.text, options.frame, options.textless),
		});
	}
	if (!kept?.beforeArchive) appendKept();

	const session = harness.create(
		options.model ?? SONNET,
		{
			"compaction.autoContinue": true,
			"compaction.methodOrder": ["snapcompact", "soft"],
			// Fixed trigger: the 0.8 × 60k band leaves well under 16 frames, so the rebuild must shrink.
			"compaction.thresholdTokens": options.thresholdTokens ?? 60_000,
		},
		{ sessionManager, extensionRunner },
	);
	const prompt = vi.spyOn(session.agent, "prompt").mockResolvedValue();
	const resume = vi.spyOn(session.agent, "continue").mockResolvedValue();
	// Over the band until a rebuilt archive lands: the rescue only counts when it creates real headroom.
	const usage = vi
		.spyOn(session, "getContextUsage")
		.mockImplementation(() =>
			!options.stuck && compactions(session).length > 1
				? { tokens: 30000, contextWindow: 200000, percent: 15 }
				: { tokens: 190000, contextWindow: 200000, percent: 95 },
		);
	const shake = vi
		.spyOn(session, "shake")
		.mockResolvedValue({ mode: "elide", toolResultsDropped: 0, blocksDropped: 0, tokensFreed: 0 });
	const compact = vi.spyOn(snapcompact, "compact");
	const notices: { level: string; message: string }[] = [];
	session.subscribe(event => {
		if (event.type === "notice" && event.source === "compaction") notices.push(event);
	});
	const noticesWith = (fragment: string) => notices.filter(notice => notice.message.includes(fragment));
	return { session, userId, prompt, resume, usage, shake, compact, noticesWith };
}

describe("AgentSession snapcompact frame dead-end rescue", () => {
	it("rebuilds a stale trailing archive for the active reader and skips the no-progress warning", async () => {
		const { session, shake, compact, noticesWith } = await setup();
		const ends: { result?: compactionModule.CompactionResult; skipped?: boolean }[] = [];
		session.subscribe(event => {
			if (event.type === "auto_compaction_end") ends.push(event);
		});
		await maintain(session);

		expect(compact).toHaveBeenCalledTimes(1);
		const maxFrames = compact.mock.calls[0][1]?.maxFrames ?? 0;
		expect(maxFrames).toBeLessThan(SEEDED);
		// The rescue rewrote history: the pass surfaces a real result (TUI rebuilds on it), not a skip.
		expect(ends).toHaveLength(1);
		expect(ends[0].result).toBeTruthy();
		expect(ends[0].skipped).toBeFalsy();
		expect(ends[0].result?.preserveData).toBeUndefined();
		// The rebuilt entry supersedes the stale one without destroying it (a later rewind needs it).
		const [stale, rebuilt, ...rest] = compactions(session);
		expect(rest).toHaveLength(0);
		expect(snapcompact.getPreservedArchive(stale.preserveData)?.frames.length).toBe(SEEDED);
		const archive = snapcompact.getPreservedArchive(rebuilt.preserveData)!;
		expect(archive.frames.length).toBeLessThanOrEqual(maxFrames);
		// Re-rendered under the active model's reasoning policy: an Anthropic reader gets no `¶think:` scope.
		expect(rebuilt.summary).not.toContain("¶think:");
		expect(snapcompact.archiveSourceText(archive)).toContain("reply 39");
		expect(snapcompact.archiveSourceText(archive)).not.toContain("planning");
		// The provably no-op elide/image tiers were skipped, and no misleading warning.
		expect(shake).not.toHaveBeenCalled();
		expect(noticesWith(NO_PROGRESS)).toHaveLength(0);
		expect(noticesWith("dead-end recovery")).toMatchObject([{ level: "info" }]);
	});

	it("rebuilds at a billing-verified reader's own frame price", async () => {
		// gpt-5.5's rule is billing-verified, gpt-5.4's is not; both bill a frame alike (pinned in trigger-room).
		const verified = pinnedModel("openai", "gpt-5.5");
		const price = snapcompact.resolveShape(verified).frameTokenEstimate;
		const rebuild = async (model: Model) => {
			const { session, userId, compact } = await setup({ model });
			const [first] = session.sessionManager.getBranch();
			if (first?.type !== "message") throw new Error("Expected the seeded user turn first");
			// The 80% band of the 60k trigger, less fixed context, the kept turn, text edges and summary template.
			const budget =
				Math.floor(60_000 * 0.8) -
				computeNonMessageTokens(session, session.agent.tokenizer, session.settings.revision) -
				session.agent.tokenizer.countMessage(first.message) -
				Math.ceil((2 * snapcompact.geometry(snapcompact.resolveShape(model)).capacity * 1.15) / 4) -
				2000;
			compact.mockResolvedValue(archiveResult(userId, 4));
			await maintain(session);
			return { frames: compact.mock.calls.at(-1)?.[1]?.maxFrames ?? 0, budget };
		};
		const atCeiling = await rebuild(pinnedModel("openai", "gpt-5.4"));
		const atPrice = await rebuild(verified);

		expect(atPrice.frames).toBe(Math.floor(atPrice.budget / price));
		expect(atCeiling.frames).toBe(Math.floor(atCeiling.budget / snapcompact.FRAME_TOKEN_ESTIMATE));
		expect(atPrice.frames).toBeGreaterThan(atCeiling.frames);
		expect(atPrice.frames).toBeLessThan(SEEDED);
	});

	it("rebuilds a reader of the archive's text at the text each frame holds", async () => {
		// DeepSeek V4.1 Flash reads the archive's text in place of its frames (catalog `snapcompact-text-archive`).
		const model = pinnedModel("opencode-go", "deepseek-v4.1-flash");
		const shape = snapcompact.resolveShape(model);
		const textPerFrame = Math.ceil((snapcompact.geometry(shape).capacity * 1.15) / 4);
		// A kept tool result before the archive leaves room for fewer text-priced frames than the
		// host's image budget (5) allows, so the frame price, not that cap, decides the count.
		const { session, userId, compact } = await setup({
			model,
			kept: { text: "kept output line\n".repeat(5_000), beforeArchive: true },
		});
		const keptTokens = session.sessionManager
			.getBranch()
			.reduce(
				(sum, entry) =>
					entry.type === "message" ? sum + session.agent.tokenizer.countMessage(entry.message) : sum,
				0,
			);
		// The 80% band of the 60k trigger, less fixed context, the kept entries, text edges and summary template.
		const budget =
			Math.floor(60_000 * 0.8) -
			computeNonMessageTokens(session, session.agent.tokenizer, session.settings.revision) -
			keptTokens -
			Math.ceil((2 * snapcompact.geometry(shape).capacity * 1.15) / 4) -
			2000;
		compact.mockResolvedValue(archiveResult(userId, 1));
		await maintain(session);

		const frames = compact.mock.calls.at(-1)?.[1]?.maxFrames ?? 0;
		expect(frames).toBe(Math.floor(budget / textPerFrame));
		expect(frames).toBeGreaterThan(0);
		expect(frames).toBeLessThan(
			Math.min(snapcompact.providerFrameBudget(model), budget / snapcompact.plannedFrameTokens(shape)),
		);
	});

	const promptOf = (lines: number) => "Please keep reviewing the loop bounds.\n".repeat(lines);
	// `renders`: dense text needs one cut-back; a pending prompt's room is planned before the first render.
	it.each(
		[
			{ name: "after a turn", renders: 2 },
			// ~11.7k tokens: at the after-turn rebuild's 44.1k the request would reach 55.8k of the 48k band.
			{ name: "before a prompt that shares the band", prompt: promptOf(1_200), renders: 1 },
			// A 200k trigger leaves room for enough frames that the planned rebuild still overshoots what the
			// ~39k-token prompt leaves of the band, so the cut-back must count the prompt too.
			{
				name: "before a prompt, when the dense text still overshoots the room the prompt leaves",
				prompt: promptOf(4_000),
				renders: 2,
				turns: 1_200,
				keptLines: 10_000,
				thresholdTokens: 200_000,
				contextWindow: 1_000_000,
			},
			// ~17.6k tokens: no rebuild fits beside it, so the rescue (and the dead-end tiers' retry of it) declines.
			{ name: "before a prompt no rebuild fits beside", prompt: promptOf(1_800), renders: 0, declined: true },
			// The pass's own (hook-written) archive leaves the session under the band as read (46.1k of 48k), but not
			// with the ~14.6k-token prompt; the post-commit headroom check and its rescue count it too.
			{
				name: "after a pre-prompt pass commits its own archive",
				prompt: promptOf(1_500),
				renders: 1,
				hook: true,
				hookLines: 2_500,
			},
			// The pass's own archive holds one frame in front of the text DeepSeek is sent: with the ~2.9k-token prompt
			// 20.7k of the 48k band as frames, 51.2k as read, so the post-commit check finds no headroom, and no
			// rebuild can shrink a single frame.
			{
				name: "after a pre-prompt pass commits a one-frame archive",
				prompt: promptOf(300),
				renders: 0,
				hook: true,
				frameCount: 1,
				declined: true,
			},
			// A pass inside a running turn commits an archive of 80 full-size frames holding ~190 tokens of text; session
			// stats rebase the turn's usage onto the rebuilt messages, pricing the frames (~72k of the 48k band), but
			// DeepSeek reads the text, so the session has headroom and nothing is re-rendered.
			{
				name: "after a turn in flight commits an archive whose text is small",
				renders: 0,
				hook: true,
				hookLines: 500,
				inFlight: true,
			},
			// The same, with usage reporting ~60k tokens of the in-flight request past the stored messages: beside the text
			// DeepSeek reads it is over the band, so the session has no headroom; the rescue's rebuild cannot make any, and
			// maintenance stops on the dead-end warning.
			{
				name: "after a turn in flight commits an archive whose text is small, beside a large request",
				renders: 1,
				hook: true,
				hookLines: 500,
				inFlight: true,
				unstoredTokens: 60_000,
			},
			// A row that commits a rebuilt archive needs the CJK text drawn; declined and in-flight rows never commit one.
		].filter(row => CJK_DRAWABLE || row.declined || row.inFlight),
	)(
		"cuts a reader of the archive's text back under the band when its frames hold more text than their price: $name",
		async ({
			prompt,
			renders,
			turns = 300,
			keptLines = 4_000,
			thresholdTokens = 60_000,
			contextWindow = 200_000,
			hook = false,
			frameCount = 40,
			declined = false,
			hookLines = 3_000,
			inFlight = false,
			unstoredTokens = 0,
		}) => {
			// CJK text tokenizes densely, so each frame DeepSeek V4.1 Flash reads as text costs more than its planned price.
			const text = Array.from(
				{ length: turns },
				(_, i) => `¶user: 第${i}轮 ${CJK_QUESTION.repeat(8)}\n¶ai: 回复${i} ${CJK_ANSWER.repeat(14)}`,
			).join("\n");
			const model = pinnedModel("openrouter", "deepseek/deepseek-v4.1-flash", contextWindow);
			// A full-size frame, priced as an image far above the text it holds.
			const page = inFlight
				? (
						await snapcompact.renderMany("larger image data with representative text".repeat(200), {
							shape: snapcompact.resolveShape(model),
						})
					)[0]
				: undefined;
			const frame = page && { ...page, variant: "bw" as const, cols: 196, rows: 71, chars: 8_000 };
			const {
				session,
				prompt: agentPrompt,
				usage,
				compact,
				noticesWith,
			} = await setup({
				model,
				...(frame
					? { frameCount: 80, frame, text: "¶user: Archived question. ¶ai: Archived answer." }
					: { frameCount, text }),
				thresholdTokens,
				hookArchive: hook,
				...(hook ? {} : { kept: { text: "kept output line\n".repeat(keptLines), beforeArchive: true } }),
			});
			harness.modelRegistry.authStorage.keys.setRuntime("openrouter", "test-key");
			if (hook) {
				for (let turn = 0; turn < 5; turn++) {
					session.sessionManager.appendMessage({
						role: "user",
						content: "kept output line\n".repeat(hookLines),
						timestamp: Date.now(),
					});
					session.sessionManager.appendMessage(assistant(model, "reply"));
				}
				// Real usage (counting the committed archive's frames; an in-flight request rebases onto them), plus any
				// the row reports past the stored messages.
				usage.mockRestore();
				const realUsage = session.getContextUsage.bind(session);
				vi.spyOn(session, "getContextUsage").mockImplementation(options => {
					const reported = realUsage(options);
					return reported && { ...reported, tokens: reported.tokens + unstoredTokens };
				});
			}
			if (inFlight) {
				// The threshold pass runs while the turn is still in flight.
				session.agent.replaceMessages(session.sessionManager.buildSessionContext({ model }).messages);
				agentPrompt.mockImplementationOnce(() => endTurn(session, assistant(model, "Done.", 199_000, 1000)));
				await session.prompt("Continue.");
			} else if (prompt) {
				// A pre-prompt pass: the prompt is not in the session yet, but the request carries it.
				session.agent.replaceMessages(session.sessionManager.buildSessionContext({ model }).messages);
				await session.prompt(prompt);
			} else await maintain(session);

			const pending = prompt
				? session.agent.tokenizer.countMessages([{ role: "user", content: prompt, timestamp: 0 }])
				: 0;
			const [, rebuilt, ...rest] = compactions(session);
			expect(rest).toHaveLength(0);
			expect(compact).toHaveBeenCalledTimes(renders);
			if (declined || inFlight) {
				if (renders === 0) expect(rebuilt).toBeUndefined();
				expect(noticesWith("Compaction freed too little")).toHaveLength(declined || unstoredTokens > 0 ? 1 : 0);
				return;
			}
			expect(snapcompact.getPreservedArchive(rebuilt?.preserveData)?.frames.length).toBeGreaterThan(0);
			expect((rebuilt?.tokensAfter ?? Number.POSITIVE_INFINITY) + pending).toBeLessThanOrEqual(
				thresholdTokens * 0.8,
			);
		},
	);

	it("rebuilds the just-written archive when a completed pass dead-ends on its own frames", async () => {
		// POST-PASS shape (seen live on 17.0.8): the archive the pass just wrote is itself the over-budget cost.
		const { session, userId, shake, compact, noticesWith } = await setup({ hookArchive: true });
		compact.mockResolvedValue(archiveResult(userId, 4));
		const emit = vi.spyOn(ExtensionRunner.prototype, "emit");
		await maintain(session, false);

		expect(compact).toHaveBeenCalledTimes(1);
		const [hookWritten, rebuilt, ...rest] = compactions(session);
		expect(rest).toHaveLength(0);
		expect(hookWritten.summary).toBe("compacted");
		expect(snapcompact.getPreservedArchive(hookWritten.preserveData)?.frames.length).toBe(SEEDED);
		expect(snapcompact.getPreservedArchive(rebuilt.preserveData)?.frames.length).toBe(4);
		// Extensions hear about the entry now active, not only the superseded hook-written one.
		expect(emit).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "session_compact",
				compactionEntry: expect.objectContaining({ id: rebuilt.id }),
			}),
		);
		expect(shake).not.toHaveBeenCalled();
		expect(noticesWith(NO_PROGRESS)).toHaveLength(0);
		expect(noticesWith("dead-end recovery")).toHaveLength(1);
	});

	it("still runs the elide tiers and warns when the frame rebuild frees too little", async () => {
		// #6362: the latest archive may not be the oversized tail, so a frame shrink alone is not success.
		const { session, userId, shake, compact, noticesWith } = await setup({ stuck: true });
		compact.mockResolvedValue(archiveResult(userId, 4));
		await maintain(session);

		expect(shake).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));
		const [warning, ...rest] = noticesWith(NO_PROGRESS);
		expect(rest).toHaveLength(0);
		expect(warning.level).toBe("warning");
		expect(warning.message).toContain(IMAGE_REMEDY);
		// The dead-end badge lives on the ACTIVE (rebuilt) entry: the collapsed transcript shows only that divider.
		const active = compactions(session).at(-1);
		expect(snapcompact.getPreservedArchive(active?.preserveData)?.frames.length).toBe(4);
		expect(active?.warning).toContain(NO_PROGRESS);
		expect(active?.warning).toContain(IMAGE_REMEDY);
	});

	// Failure mode: a follow-up whose dequeue check refused it stays deliverable, so a frame rescue that frees too little
	// schedules its queued-message continuation, which sends the follow-up although no new input asked for it.
	it("schedules no queued-message continuation for a follow-up whose dequeue check refused it", async () => {
		const { session, userId, resume, compact } = await setup({ stuck: true });
		compact.mockResolvedValue(archiveResult(userId, 4));
		// A continuation the rescue schedules takes the queued input, as the real one would deliver it.
		resume.mockImplementation(async () => {
			session.agent.clearFollowUpQueue();
		});
		let refused = false;
		const refusal = new RangeError("usage denied");
		session.agent.addBeforeQueuedMessageDequeueHook((_signal, onRefusal) => {
			if (refused) return;
			refused = true;
			onRefusal?.(refusal);
			throw refusal;
		});
		const followUp = "Queued behind the refused check.";
		session.agent.followUp({ role: "user", content: followUp, timestamp: Date.now() });
		// The check refuses the follow-up's dequeue before any run (the session's `continue` is stubbed, so the agent's
		// own runs here): the follow-up stays queued.
		await expect(Agent.prototype.continue.call(session.agent, undefined, { queuedOnly: true })).rejects.toBe(refusal);
		expect(session.getQueuedMessages().followUp).toEqual([followUp]);
		let compactionStarted = false;
		session.subscribe(event => {
			if (event.type === "auto_compaction_start") compactionStarted = true;
		});
		// The accepted refusal holds automatic maintenance: the turn's end starts no compaction to wait for.
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistant(SONNET, "Done.", 190_000, 1000)] });
		await session.waitForIdle();
		expect(compactionStarted).toBe(false);

		expect(resume).not.toHaveBeenCalled();
		expect(session.getQueuedMessages().followUp).toEqual([followUp]);
		expect(session.takeQueuedMessage(followUp, "followUp")).toBeDefined();
		expect(session.getQueuedMessages().followUp).toEqual([]);
	});

	it("identifies irreducible fixed context instead of blaming tool output", async () => {
		const { session, compact } = await setup();
		session.agent.setSystemPrompt(["fixed instructions ".repeat(40_000)]);
		// The fixed-context gate blocks before any pass starts, so wait for the warning itself.
		const { promise: warned, resolve } = Promise.withResolvers<string>();
		session.subscribe(event => {
			if (event.type === "notice" && event.source === "compaction" && event.message.includes("fixed context")) {
				resolve(event.message);
			}
		});
		session.agent.emitExternalEvent({ type: "agent_end", messages: [assistant(SONNET, "Done.", 190_000, 1000)] });
		const warning = await warned;
		await session.waitForIdle();
		expect(warning).toContain("compaction.modelThresholds");
		expect(warning).not.toContain("clear large tool output");
		expect(compact).not.toHaveBeenCalled();
	});

	it.each<[string, Setup]>([
		// #6362 round 5: the budget charges the kept tail, so a tail just under the band still bails.
		["the kept tail plus fixed context leaves no frame budget", { kept: { text: "y".repeat(160_000) } }],
		// #6362 round 6: the kept region BEFORE the archive is re-emitted, so it is charged too.
		["the kept region before the archive leaves none", { kept: { text: "y".repeat(160_000), beforeArchive: true } }],
		// #6362 round 4: a rebuild appended after an oversized tail would wedge prepareCompaction's last-entry guard.
		["the post-archive tail alone exceeds the band", { kept: { text: "x".repeat(400_000) } }],
		["the archive is already at the minimum frame count", { frameCount: 1 }],
		["the active model is not vision-capable", { model: { ...SONNET, input: ["text"] } }],
		// Declares image input, so only the wire predicate tells it apart from a vision model.
		["the active model's wire strips image input", { model: pinnedModel("fireworks", "deepseek-v4-flash") }],
		// DeepSeek V4.1 Flash is sent this archive's frames (it keeps no source text to read), so it is priced as a
		// reader of frames: the band holds all 16 (the host's cap of 26 at 994 tokens each, where the 4,001 tokens a
		// frame's text costs would allow 9), and a rebuild from the text edges alone would drop the imaged middle.
		[
			"DeepSeek V4.1 Flash keeps the frames of an archive without source text, and they fit",
			{ model: pinnedModel("openrouter", "deepseek/deepseek-v4.1-flash"), textless: true },
		],
	])("skips the frame rescue and warns once when %s", async (_label, options) => {
		// The oversized turn leaves nothing summarizable (as in the #4786 guard tests).
		if (options.kept) vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(undefined);
		const { session, prompt, resume, shake, compact, noticesWith } = await setup(options);
		await maintain(session);

		expect(compact).not.toHaveBeenCalled();
		expect(compactions(session)).toHaveLength(1);
		expect(shake).toHaveBeenCalledWith("elide", expect.objectContaining({ config: RESCUE_SHAKE_CONFIG }));
		expect(noticesWith(NO_PROGRESS)).toMatchObject([{ level: "warning" }]);
		expect(prompt).not.toHaveBeenCalled();
		expect(resume).not.toHaveBeenCalled();
	});
});
