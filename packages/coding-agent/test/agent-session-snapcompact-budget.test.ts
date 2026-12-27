import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage, CompactionSummaryMessage } from "@oh-my-pi/pi-agent-core";
import { effectiveReserveTokens, prepareCompaction, resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import { base64ImageSize } from "@oh-my-pi/pi-agent-core/image-tokens";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { DEVIN_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/wire/devin";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { encodeRpcFrame, MAX_RPC_FRAME_BYTES } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { buildAsyncNotifyBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-notify";
import { cfgSnapcompactShape } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { computeNonMessageTokens } from "@oh-my-pi/pi-coding-agent/session/context-usage";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestSession, disposeTestSessions, sonnet } from "./helpers/t-agent-session-7";

/**
 * Regression for #3247: snapcompact's default 80-frame cap (~402k tokens) overflowed every sub-1M window, so each
 * threshold tick fell back to an LLM summary. AgentSession must size `maxFrames` from the live model window.
 */
describe("AgentSession snapcompact frame-budget sizing", () => {
	const compaction = { enabled: true as const, reserveTokens: 16384, keepRecentTokens: 4000 };
	const settings = {
		"compaction.enabled": true,
		"compaction.methodOrder": ["snapcompact", "soft"],
		"compaction.idleMethodOrder": ["snapcompact", "soft"],
		"compaction.autoContinue": false,
		"compaction.keepRecentTokens": 4000,
	};
	const pngFrame = { mimeType: "image/png", cols: 8, rows: 8, chars: 8 };
	let session: AgentSession;
	let sessionManager: SessionManager;

	beforeEach(() => {
		// Many filler turn-pairs, so prepareCompaction() splits discard from kept-recent.
		sessionManager = SessionManager.inMemory();
		const filler = "the quick brown fox jumps over the lazy dog. ".repeat(64);
		for (let i = 0; i < 64; i++) {
			const timestamp = Date.now() - (64 - i) * 1000;
			userTurn(`turn ${i}: ${filler}`, timestamp);
			const reply = createAssistantMessage(`reply ${i}: ${filler}`);
			const usage = { ...reply.usage, input: 1000, output: 1000, totalTokens: 2000 };
			sessionManager.appendMessage({ ...reply, model: "claude-sonnet-4-5", usage, timestamp: timestamp + 100 });
		}
		// Pinned 200k window: catalog regeneration must not move the budget math under test.
		session = startSession({ ...sonnet(), contextWindow: 200_000, maxTokens: 64_000 }, settings);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeTestSessions();
	});

	function startSession(model: Model, settings?: Record<string, unknown>, extensionRunner?: ExtensionRunner) {
		return createTestSession({ model, sessionManager, messages: [], settings, config: { extensionRunner } }).session;
	}

	function userTurn(text: string, timestamp = Date.now()): void {
		sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp });
	}

	function archiveResult(frames: snapcompact.Frame[] = [], totalChars = 0, preserveData: object = {}) {
		return {
			summary: "stubbed snapcompact",
			shortSummary: "stub",
			firstKeptEntryId: sessionManager.getBranch().at(-1)!.id,
			tokensBefore: 100_000,
			details: { readFiles: [], modifiedFiles: [] },
			preserveData: { ...preserveData, [snapcompact.PRESERVE_KEY]: { frames, totalChars, truncatedChars: 0 } },
		};
	}

	/** Runs a manual snapcompact with `compact` stubbed; returns the `maxFrames` it was asked for. */
	async function compactMaxFrames(): Promise<number | undefined> {
		const compactSpy = vi.spyOn(snapcompact, "compact").mockResolvedValue(archiveResult());
		await session.compact(undefined, { mode: "snapcompact" });
		expect(compactSpy).toHaveBeenCalledTimes(1);
		return compactSpy.mock.calls[0]?.[1]?.maxFrames;
	}

	/** Projected context after compaction: non-message + kept-recent + frames + worst-case text edges + 2k template. */
	function projectedTokens(branch: SessionEntry[], shape: snapcompact.Shape, frames: number, frameTokens: number) {
		const preparation = prepareCompaction(branch, compaction)!;
		const tokenizer = session.agent.tokenizer;
		const edgeTokens = Math.ceil((2 * snapcompact.geometry(shape).capacity) / 4) + 2000;
		const base = computeNonMessageTokens(session, tokenizer, session.settings.revision);
		return base + tokenizer.countMessages(preparation.recentMessages) + frames * frameTokens + edgeTokens;
	}

	function compactionEntry() {
		const entry = sessionManager.getBranch().findLast(e => e.type === "compaction");
		if (entry?.type !== "compaction") throw new Error("Expected a committed compaction entry");
		return entry;
	}

	/** Appends a 4.8 MB three-frame archive: over the 3 MB default, inside half of Anthropic's 120 MB budget. */
	function appendFrameArchive(): string {
		const frames = ["a", "b", "c"].map(fill => ({ ...pngFrame, data: fill.repeat(1_600_000) }));
		const firstKept = sessionManager.getBranch().at(-1)!.id;
		return sessionManager.appendCompaction("Archived history.", "archive", firstKept, 150_000, {
			preserveData: { [snapcompact.PRESERVE_KEY]: { frames, totalChars: 24, truncatedChars: 0 } },
		});
	}

	function summaryMessage(messages: readonly AgentMessage[]): CompactionSummaryMessage {
		const summary = messages.find(message => message.role === "compactionSummary");
		if (summary?.role !== "compactionSummary") throw new Error("Expected a compaction summary");
		return summary;
	}

	function archiveImages(messages: readonly AgentMessage[]): number {
		return summaryMessage(messages).blocks?.filter(block => block.type === "image").length ?? 0;
	}

	it("archives delivered job reports as bounded output without copying unrelated or excluded notices", async () => {
		const results = buildAsyncResultBatchMessage(
			["compile", "lint", "bundle"].map(jobId => ({
				jobId,
				result: jobId === "lint" ? "lint finished: no errors" : "y".repeat(1500),
				job: undefined,
				durationMs: 10,
				epoch: 0,
			})),
		)!;
		const matches = buildAsyncNotifyBatchMessage(
			["server", "worker", "cache"].map(id => ({
				id,
				type: "service" as const,
				pattern: "listening",
				running: () => true,
				lines: [id === "worker" ? "worker listening on port 8181" : "z".repeat(1500)],
				omitted: 0,
				stopped: false,
			})),
		)!;
		const build = buildAsyncResultBatchMessage([
			{
				jobId: "release",
				result: `build log: ${"x".repeat(3000)}link failed`,
				job: {
					id: "release",
					type: "bash",
					generation: 1,
					label: "build",
					status: "failed",
					startTime: 0,
					abortController: new AbortController(),
					promise: Promise.resolve(),
					latestDetails: { exitCode: 17 },
				},
				durationMs: 20,
				epoch: 0,
			},
		])!;
		for (const notice of [results, matches, build]) {
			sessionManager.appendCustomMessageEntry(notice.customType, notice.content, notice.display, notice.details);
		}
		sessionManager.appendCustomMessageEntry(
			"async-result",
			"hidden result",
			false,
			undefined,
			"agent",
			undefined,
			true,
		);
		sessionManager.appendCustomMessageEntry("session-agent-notice", "transient reminder", true);
		userTurn("continue ".repeat(6000));
		await session.compact(undefined, { mode: "snapcompact" });
		const archive = snapcompact.getPreservedArchive(compactionEntry().preserveData)!;
		const text = snapcompact.archiveSourceText(archive)!;
		expect(text).toContain("lint finished: no errors");
		expect(text).toContain("worker listening on port 8181");
		expect(text).toContain("Background job release has completed");
		expect(text).not.toContain("system-notice");
		expect(text).not.toContain("Resume your work");
		expect(text).toContain("build log:");
		expect(text).toContain("link failed");
		expect(text).toContain("failed, exit 17");
		expect(text).not.toContain("x".repeat(2500));
		expect(text).not.toContain("hidden result");
		expect(text).not.toContain("transient reminder");
	});

	it("passes a maxFrames whose full projection (frames + text edges + base) fits the budget", async () => {
		// ~100k tokens of kept-recent leaves ~70k headroom: the regime where a too-small cap reserve overflows (#3249).
		const model = session.model!;
		userTurn("x".repeat(400_000));
		const branch = sessionManager.getBranch();

		const maxFrames = (await compactMaxFrames()) ?? 0;

		expect(maxFrames).toBeGreaterThan(0);
		expect(maxFrames).toBeLessThan(snapcompact.MAX_FRAMES_DEFAULT);
		const shape = snapcompact.resolveShape(model);
		const byteCap = snapcompact.maxFramesForDataBudget(shape, snapcompact.frameDataBytesBudget(model));
		expect(maxFrames).toBeLessThanOrEqual(byteCap);
		const ctxWindow = model.contextWindow ?? 0;
		const budget = ctxWindow - effectiveReserveTokens(ctxWindow, compaction);
		expect(projectedTokens(branch, shape, maxFrames, snapcompact.FRAME_TOKEN_ESTIMATE)).toBeLessThanOrEqual(budget);
	});

	it("still invokes snapcompact with maxFrames=1 when residual headroom is below the summary-text reserve", async () => {
		// 1500 tokens of headroom: positive, but under the 4k cap reserve. A text-only archive still fits, so the skip
		// decision uses raw headroom and the cap floors at 1 (#3249).
		const ctxWindow = session.model!.contextWindow ?? 0;
		const reserve = Math.max(Math.floor(ctxWindow * 0.15), 16384);
		userTurn("x".repeat((ctxWindow - reserve - 1500) * 4));

		expect(await compactMaxFrames()).toBe(1);
	});

	it("applies the frame byte cap when the model context window is unknown", async () => {
		const model = session.model!;
		// A rerouted baseUrl has no catalog inline-image budget, so the default byte cap binds.
		const proxied = buildModel({ ...toModelSpec(model), baseUrl: "https://anthropic-proxy.example" });
		session.agent.setModel({ ...proxied, contextWindow: 0 });

		const maxFrames = await compactMaxFrames();

		// Sonnet 4.5's 1568px frames cost less of the byte budget than the per-frame estimate assumes.
		const shape = snapcompact.resolveShape(model);
		expect(maxFrames).toBe(snapcompact.maxFramesForDataBudget(shape, snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET));
		expect(maxFrames).toBeGreaterThan(
			Math.floor(snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET / snapcompact.FRAME_DATA_BYTES_ESTIMATE),
		);
	});

	it("caps maxFrames at half the provider image budget so unknown gateways keep room for live images", async () => {
		session.agent.setModel({ ...session.model!, provider: "ramp", contextWindow: 500_000 });

		expect(await compactMaxFrames()).toBe(Math.floor(snapcompact.DEFAULT_PROVIDER_IMAGE_BUDGET / 2));
	});

	it("leaves half of Devin's 80 Gemini images for live turns", async () => {
		const model = buildModel({
			id: "gemini-4-hydrogen",
			name: "Gemini 4 Hydrogen",
			api: "devin-agent",
			provider: "devin",
			baseUrl: DEVIN_DEFAULT_BASE_URL,
			reasoning: true,
			input: ["text", "image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 1_048_576,
			maxTokens: 64_000,
		});
		session.agent.setModel({ ...model, snapcompactShape: { variant: "8on22-bw", frameSize: 1568 } });

		expect(await compactMaxFrames()).toBe(40);
	});

	it.each([
		["the official endpoint attaches every frame", "https://api.anthropic.com", 3],
		["a rerouted baseUrl attaches the newest frames within the default", "https://anthropic-proxy.example", 1],
	] as const)("rebuilds the archive at the active model's frame byte budget: %s", async (_, baseUrl, frames) => {
		const model = buildModel({ ...toModelSpec(session.model!), baseUrl });
		session.agent.setModel(model);
		appendFrameArchive();
		expect(archiveImages(session.buildDisplaySessionContext().messages)).toBe(frames);

		// Tree navigation with a session_tree handler installs and returns the archive at the same budget.
		sessionManager = SessionManager.inMemory();
		userTurn("before the archive");
		const onTree = { hasHandlers: (type: string) => type === "session_tree", emit: async () => undefined };
		const navigating = startSession(model, {}, onTree as unknown as ExtensionRunner);
		const archiveId = appendFrameArchive();
		userTurn("after the archive");

		const result = await navigating.navigateTree(archiveId);

		expect(result.cancelled).toBe(false);
		expect(archiveImages(navigating.messages)).toBe(frames);
		expect(archiveImages(result.sessionContext?.messages ?? [])).toBe(frames);
	});

	it("sizes a forced 2576px shape on OpenAI by the price the tokenizer will charge each frame", async () => {
		// `5x8-bw` forces 2576px frames; OpenAI bills them 81² × 1.2 = 7,874 each, above the 5,024 default estimate.
		const model = { ...getBundledModel("openai-codex", "gpt-6.1-sol")!, contextWindow: 400_000, maxTokens: 32_000 };
		session.agent.setModel(model);
		cfgSnapcompactShape.set(session.settings, "5x8-bw");
		const shape = snapcompact.resolveShape(model, "5x8-bw");
		expect(shape.frameTokenEstimate).toBe(Math.ceil(81 ** 2 * 1.2));
		// ~45k kept-recent tokens: the token budget, not the byte or provider caps, decides the count.
		userTurn("the quick brown fox jumps over the lazy dog. ".repeat(4_000));
		const branch = sessionManager.getBranch();

		const maxFrames = (await compactMaxFrames()) ?? 0;

		expect(maxFrames).toBeGreaterThan(1);
		const byteCap = snapcompact.maxFramesForDataBudget(shape, snapcompact.frameDataBytesBudget(model));
		expect(maxFrames).toBeLessThan(byteCap);
		// The archive plans within 60% of the trigger.
		const budget = 0.6 * resolveThresholdTokens(model.contextWindow ?? 0, compaction);
		expect(projectedTokens(branch, shape, maxFrames, shape.frameTokenEstimate)).toBeLessThanOrEqual(budget);
	});

	it.each([
		["the RPC compact result", "manual", 1, 10],
		// A zero-frame archive clears the auto path's payload/projection gates; the strip still removes it.
		["the auto_compaction_end event", "auto", 0, 1000],
	] as const)("keeps the frame archive out of %s after persisting it", async (_, mode, frameCount, totalChars) => {
		const frame = { ...pngFrame, data: "A".repeat(MAX_RPC_FRAME_BYTES) };
		const stub = archiveResult(Array(frameCount).fill(frame), totalChars, { extensionState: "keep-me" });
		vi.spyOn(snapcompact, "compact").mockResolvedValue(stub);
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => events.push(event));

		if (mode === "manual") {
			const result = await session.compact(undefined, { mode: "snapcompact" });
			const rpc = encodeRpcFrame({ id: "c1", type: "response", command: "compact", success: true, data: result });
			expect(JSON.parse(rpc)).toMatchObject({ success: true });
			expect(result.preserveData).toEqual({ extensionState: "keep-me" });
		} else {
			await session.runIdleCompaction();
			const end = events.find(event => event.type === "auto_compaction_end" && event.result);
			expect(end?.type === "auto_compaction_end" && end.result?.preserveData).toEqual({ extensionState: "keep-me" });
		}
		expect(compactionEntry().preserveData).toEqual(stub.preserveData);
	});

	it("re-renders an archive over the frame payload budget at fewer frames instead of rejecting it", async () => {
		const frame = { ...pngFrame, data: "A".repeat(20_000_000) };
		// 4 frames of 20 MB overshoot official Anthropic's 60 MB frame budget; 4 × 60 / 80 = 3 frames fit.
		const compactSpy = vi
			.spyOn(snapcompact, "compact")
			.mockResolvedValueOnce(archiveResult(Array(4).fill(frame), 10))
			.mockResolvedValueOnce(archiveResult(Array(3).fill(frame), 10));

		await session.compact(undefined, { mode: "snapcompact" });

		expect(compactSpy).toHaveBeenCalledTimes(2);
		expect(compactSpy.mock.calls[1]?.[1]).toEqual({ ...compactSpy.mock.calls[0]?.[1], maxFrames: 3 });
		expect(snapcompact.getPreservedArchive(compactionEntry().preserveData)?.frames).toHaveLength(3);
	});

	it.each([
		// Gemini 3 bills a fixed 1,120 per image at any size.
		["google", "gemini-3.1-pro-preview", 2048, () => 1120],
		// GPT bills 32px patches × 1.2 over the frame's real height (the last frame hugs its rows).
		["openai-codex", "gpt-6.1-sol", 1568, (height: number) => Math.ceil(49 * Math.ceil(height / 32) * 1.2)],
	] as const)(
		"persists the trigger's post-commit count as tokensAfter for a real %s archive",
		async (provider, id, frameSize, frameTokens) => {
			const model = { ...getBundledModel(provider, id)!, contextWindow: 400_000, maxTokens: 32_000 };
			expect(snapcompact.resolveShape(model).frameSize).toBe(frameSize);
			session.agent.setModel(model);

			await session.compact(undefined, { mode: "snapcompact" });

			const entry = compactionEntry();
			const frames = snapcompact.getPreservedArchive(entry.preserveData)?.frames ?? [];
			expect(frames.length).toBeGreaterThan(1);
			const summary = summaryMessage(session.messages);
			const blocks = summary.blocks ?? [];
			expect(blocks.filter(block => block.type === "image")).toHaveLength(frames.length);
			const tokenizer = session.agent.tokenizer;
			const textOnly = { ...summary, blocks: blocks.filter(block => block.type === "text") };
			const expectedFrameTokens = frames.reduce((sum, frame) => {
				const size = base64ImageSize(frame.data);
				if (size?.width !== frameSize) throw new Error(`Expected a ${frameSize}px-wide frame`);
				return sum + frameTokens(size.height);
			}, 0);
			expect(tokenizer.countMessage(summary) - tokenizer.countMessage(textOnly)).toBe(expectedFrameTokens);
			expect(entry.tokensAfter).toBe(
				computeNonMessageTokens(session, tokenizer, session.settings.revision) +
					tokenizer.countMessages(session.messages, { excludeEncryptedReasoning: true }),
			);
		},
	);
});
