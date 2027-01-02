import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, type SessionEntry, Tokenizer } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { AssistantMessage, Context, Message, Model, ToolResultMessage, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	parseSmolscanMarks,
	runSmolscanCompaction,
	type SmolscanCompactionDetails,
	type SmolscanCompleteFn,
} from "@oh-my-pi/pi-coding-agent/session/compaction";
import { SessionMaintenance, type SessionMaintenanceHost } from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const tokenizer = new Tokenizer();
const SMOL_MODEL = getBundledModel("anthropic", "claude-haiku-4-5")!;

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
	const id = `smol-e-${++seq}`;
	return {
		type: "message",
		id,
		parentId: seq > 1 ? `smol-e-${seq - 1}` : null,
		timestamp: new Date().toISOString(),
		message,
	};
}

function userMsg(text: string): SessionEntry {
	return entryOf({ role: "user", content: text, timestamp: Date.now() });
}

function assistantWithCall(callId: string, name: string, args: Record<string, unknown>, text: string): SessionEntry {
	return entryOf({
		role: "assistant",
		content: [
			{ type: "text", text },
			{ type: "toolCall", id: callId, name, arguments: args },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		stopReason: "toolUse",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
	});
}

function assistantText(text: string): SessionEntry {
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

function toolOut(callId: string, toolName: string, text: string, isError = false): SessionEntry {
	return entryOf({
		role: "toolResult",
		toolCallId: callId,
		toolName,
		content: [{ type: "text", text }],
		isError,
		timestamp: Date.now(),
	});
}

function fakeReply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: SMOL_MODEL.api,
		provider: SMOL_MODEL.provider,
		model: SMOL_MODEL.id,
		stopReason: "stop",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
	};
}

function promptOf(context: Context): string {
	const first = context.messages[0];
	return first && first.role === "user" && Array.isArray(first.content)
		? first.content.map(b => (b.type === "text" ? b.text : "")).join("")
		: "";
}

/** Cell keys in prompt order. */
function cellKeys(prompt: string): string[] {
	return [...prompt.matchAll(/<cell id="([0-9a-z]{6})"/g)].map(m => m[1]);
}

describe("smolscan compaction", () => {
	it("keeps listed cells verbatim or as notes, drops unlisted ones, and keeps the final turn live", async () => {
		const entries: SessionEntry[] = [
			userMsg("Investigate the cache TTL bug in idle-maintenance"),
			assistantWithCall("c1", "read", { path: "src/session/idle-maintenance.ts" }, "Reading idle-maintenance."),
			toolOut("c1", "read", "const COMPACTION_CACHE_LEAD_MS = 5_000;\n// runs 5s before 1h expiry"),
			assistantText("Found COMPACTION_CACHE_LEAD_MS = 5_000 in idle-maintenance.ts."),
			userMsg("Unrelated typo in README"),
			assistantWithCall(
				"c2",
				"edit",
				{ input: '@@:open "README.md"\n@@:find\ntypo\n@@:rep\n*** Edit File: phantom.md\n\\@@:open quoted.md' },
				"Editing README.",
			),
			toolOut("c2", "edit", "Edited README.md"),
			assistantText("Fixed README typo."),
			userMsg("Check benchmark results"),
			assistantWithCall("c3", "bash", { command: "bun bench" }, "Running bench."),
			toolOut("c3", "bash", "median_ms=14.2 p99_ms=28.9"),
			assistantText("Benchmark median 14.2ms, p99 28.9ms."),
			userMsg("Latest turn kept live"),
			assistantText("Standing by for next instruction."),
		];

		let capturedPrompt = "";
		const completeImpl: SmolscanCompleteFn = async (_model, context) => {
			capturedPrompt = promptOf(context);
			const [first, , third] = cellKeys(capturedPrompt);
			return fakeReply(`${first}\n${third}="Bench: median_ms=14.2\\np99_ms=28.9"`);
		};

		let savedArtifactText = "";
		const result = await runSmolscanCompaction({
			entries,
			tokenizer,
			smolModel: SMOL_MODEL,
			query: "why does idle compaction fire early?",
			saveArtifact: async text => {
				savedArtifactText = text;
				return "42";
			},
			completeImpl,
		});

		expect(result).toBeDefined();
		expect(capturedPrompt).toContain("why does idle compaction fire early?");
		// Three markable cells; the live turn is shown for orientation only.
		expect(cellKeys(capturedPrompt)).toHaveLength(3);
		expect(capturedPrompt).toContain("Standing by for next instruction.");
		expect(result!.firstKeptEntryId).toBe(entries[12].id);
		// Cell 1 kept verbatim with its tool result, cell 3 rewritten with unescaped newlines, cell 2 dropped.
		expect(result!.summary).toContain("COMPACTION_CACHE_LEAD_MS = 5_000");
		expect(result!.summary).toContain("Bench: median_ms=14.2\np99_ms=28.9");
		expect(result!.summary).not.toContain("Fixed README typo.");
		expect(result!.summary).toContain("Cell #2 (turn #2 turn) omitted");
		expect(result!.summary).toContain("local://42.log");
		// Deterministic ledger survives even though the README turn was dropped.
		expect(result!.summary).toContain("**Modified files (1):** README.md");
		expect(result!.summary).toContain("**Read files (1, most recent):** src/session/idle-maintenance.ts");
		expect(savedArtifactText).toContain("Fixed README typo.");

		const details = result!.details as SmolscanCompactionDetails;
		expect(details.smolscan.keptCells).toEqual([1]);
		expect(details.smolscan.rewrittenCells).toEqual([3]);
		expect(details.smolscan.usedFallback).toBe(false);
		expect(details.smolscan.artifactId).toBe("42");
	});

	it("summarizes a parent agent's message as a turn and keeps its newest ones live together", async () => {
		const incoming = (text: string, details: Record<string, unknown>): SessionEntry => ({
			type: "custom_message",
			id: `smol-e-${++seq}`,
			parentId: `smol-e-${seq - 1}`,
			timestamp: new Date().toISOString(),
			customType: "irc:incoming",
			content: `<irc>\n${text}\n</irc>`,
			display: true,
			details,
		});
		const entries: SessionEntry[] = [
			userMsg("List the sensors"),
			assistantText("Listed."),
			incoming("Check the pump driver, never touch valve 7", { from: "Main", fromParent: true }),
			assistantText("Checked."),
			incoming("Now write the report", { from: "Main", fromParent: true }),
			incoming("List the open valves in it", { from: "Main", fromParent: true }),
			assistantText("Writing."),
			incoming("The peer is done", { from: "Peer" }),
			assistantText("Noted."),
		];

		const result = await runSmolscanCompaction({
			entries,
			tokenizer,
			smolModel: SMOL_MODEL,
			completeImpl: async (_model, context) => fakeReply(cellKeys(promptOf(context)).join("\n")),
		});

		expect(result!.summary).toContain("never touch valve 7");
		expect(result!.firstKeptEntryId).toBe(entries[4].id);
	});

	it("falls back deterministically when @smol marks no cell without failing compaction", async () => {
		const entries: SessionEntry[] = [
			userMsg("First turn with error"),
			assistantWithCall("e1", "bash", { command: "bun test" }, "Running tests"),
			toolOut("e1", "bash", "ERROR: assertion failed", true),
			assistantText("Tests failed."),
			userMsg("Second turn kept live"),
			assistantText("Ready."),
		];

		const result = await runSmolscanCompaction({
			entries,
			tokenizer,
			smolModel: SMOL_MODEL,
			completeImpl: async () => fakeReply("I would keep the error turn."),
		});

		expect(result).toBeDefined();
		const details = result!.details as SmolscanCompactionDetails;
		expect(details.smolscan.usedFallback).toBe(true);
		expect(details.smolscan.keptCells).toEqual([1]);
		expect(result!.summary).toContain("ERROR: assertion failed");
		expect(result!.summary).toContain("Turn #1: `bun test` → ERROR: assertion failed");
	});

	it("propagates @smol call failures instead of committing a fallback compaction", async () => {
		const entries: SessionEntry[] = [
			userMsg("First turn to compact"),
			assistantText("First answer."),
			userMsg("Second turn kept live"),
			assistantText("Ready."),
		];
		const run = (completeImpl: SmolscanCompleteFn) =>
			runSmolscanCompaction({ entries, tokenizer, smolModel: SMOL_MODEL, completeImpl });

		await expect(
			run(async () => {
				throw new Error("ECONNRESET: socket closed");
			}),
		).rejects.toThrow("ECONNRESET");
		await expect(
			run(async () => ({ ...fakeReply(""), stopReason: "error", errorMessage: "socket closed" })),
		).rejects.toThrow("socket closed");
		await expect(run(async () => ({ ...fakeReply(""), stopReason: "error", errorMessage: "   " }))).rejects.toThrow(
			"smolscan model call failed",
		);
	});

	it("asks @smol again once after a temporary failure and not after a permanent one", async () => {
		const entries: SessionEntry[] = [
			userMsg("First turn to compact"),
			assistantText("First answer."),
			userMsg("Second turn kept live"),
			assistantText("Ready."),
		];
		const run = async (failure: { errorStatus: number; errorMessage: string }, failures: number) => {
			let requests = 0;
			const result = await runSmolscanCompaction({
				entries,
				tokenizer,
				smolModel: SMOL_MODEL,
				completeImpl: async () =>
					requests++ < failures ? { ...fakeReply(""), stopReason: "error", ...failure } : fakeReply("no marks"),
			}).catch((error: Error) => error.message);
			return { requests, result };
		};
		const temporary = { errorStatus: 529, errorMessage: "529 overloaded_error" };

		const recovered = await run(temporary, 1);
		expect(recovered.requests).toBe(2);
		expect(recovered.result).toMatchObject({ summary: expect.stringContaining("First") });
		expect(await run(temporary, 5)).toEqual({ requests: 2, result: temporary.errorMessage });
		const permanent = { errorStatus: 400, errorMessage: "400 invalid request" };
		expect(await run(permanent, 5)).toEqual({ requests: 1, result: permanent.errorMessage });
	});

	describe("manual /compact fallback", () => {
		afterEach(() => vi.restoreAllMocks());

		function createMaintenance(
			seedMessages: Message[] = [
				{ role: "user", content: "First turn to compact", timestamp: Date.now() },
				fakeReply("First answer."),
				{ role: "user", content: "Second turn kept live", timestamp: Date.now() },
			],
			opts?: { autoContinue?: boolean; keepRecentTokens?: number; isStreaming?: boolean },
		) {
			const sessionManager = SessionManager.inMemory();
			for (const message of seedMessages) sessionManager.appendMessage(message);
			const agent = new Agent({
				initialState: {
					model: SMOL_MODEL,
					systemPrompt: [],
					tools: [],
					messages: seedMessages,
					isStreaming: opts?.isStreaming ?? false,
				},
			});
			const notices: string[] = [];
			const resumes: unknown[] = [];
			const fields: Record<string, unknown> = {
				agent,
				sessionManager,
				settings: Settings.isolated({
					modelRoles: { smol: `${SMOL_MODEL.provider}/${SMOL_MODEL.id}` },
					"compaction.methodOrder": ["smolscan", "soft"],
					"compaction.keepRecentTokens": opts?.keepRecentTokens ?? 1,
					"compaction.autoContinue": opts?.autoContinue ?? false,
					"compaction.asyncEnabled": false,
				}),
				modelRegistry: {
					getAvailable: () => [SMOL_MODEL],
					getApiKey: async () => "test-key",
					fitContextWindow: (model: Model) => model,
					resolver: () => async () => "test-key",
				},
				extensionRunner: undefined,
				providerSessionState: new Map(),
				model: () => SMOL_MODEL,
				promptGeneration: () => 0,
				sessionId: () => sessionManager.getSessionId(),
				messages: () => agent.state.messages,
				nonMessageTokenSource: () => ({}),
				emitNotice: (_level: string, message: string) => notices.push(message),
				scheduleCompactionContinuation: (payload: unknown) => resumes.push(payload),
				buildDisplaySessionContext: () => sessionManager.buildSessionContext(),
				replaceMessagesFromSessionContext: (messages: AgentMessage[]) => agent.replaceMessages(messages),
				obfuscateTextForProvider: (text: string | undefined) => text,
				obfuscatePreparationForProvider: <T>(preparation: T) => preparation,
			};
			const host = new Proxy(fields, {
				get: (target, key) => (typeof key !== "string" || key in target ? target[key as string] : () => undefined),
			}) as unknown as SessionMaintenanceHost;
			return { maintenance: new SessionMaintenance(host), sessionManager, notices, resumes };
		}

		it("falls back to the next configured method when @smol fails during plain /compact", async () => {
			const { maintenance, sessionManager, notices } = createMaintenance();
			vi.spyOn(ai, "completeSimple").mockResolvedValue({
				...fakeReply(""),
				stopReason: "error",
				errorMessage: "socket closed",
			});
			const softSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "soft fallback summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));

			const result = await maintenance.compact();

			expect(result.summary).toBe("soft fallback summary");
			expect(softSpy).toHaveBeenCalledTimes(1);
			expect(notices.some(n => n.includes("smolscan compaction failed (socket closed)"))).toBe(true);
			expect(sessionManager.getBranch().find(e => e.type === "compaction")).toMatchObject({
				type: "compaction",
				summary: "soft fallback summary",
			});
		});

		it("surfaces the @smol error directly for explicit /compact smolscan without falling back", async () => {
			const { maintenance, sessionManager } = createMaintenance();
			vi.spyOn(ai, "completeSimple").mockResolvedValue({
				...fakeReply(""),
				stopReason: "error",
				errorMessage: "socket closed",
			});
			const softSpy = vi.spyOn(compactionModule, "compact");

			await expect(maintenance.compact(undefined, { mode: "smolscan" })).rejects.toThrow("socket closed");

			expect(softSpy).not.toHaveBeenCalled();
			expect(sessionManager.getBranch().find(e => e.type === "compaction")).toBeUndefined();
		});

		it("stops as no-op without falling back when smolscan has fewer than 2 turns", async () => {
			const { maintenance, notices } = createMaintenance([
				{ role: "user", content: "Only one turn", timestamp: Date.now() },
				fakeReply("Answer."),
			]);
			const softSpy = vi.spyOn(compactionModule, "compact");

			await expect(maintenance.compact()).rejects.toThrow("fewer than 2 turns");

			expect(softSpy).not.toHaveBeenCalled();
			expect(notices).toEqual([]);
		});

		it("resumes an interrupted turn when fallback ends in ManualCompactionNoOpError", async () => {
			const { maintenance, notices, resumes } = createMaintenance(undefined, {
				autoContinue: true,
				keepRecentTokens: 100_000,
				isStreaming: true,
			});
			vi.spyOn(ai, "completeSimple").mockResolvedValue({
				...fakeReply(""),
				stopReason: "error",
				errorMessage: "socket closed",
			});

			await expect(maintenance.compact()).rejects.toBeInstanceOf(compactionModule.ManualCompactionNoOpError);

			expect(notices.some(n => n.includes("smolscan compaction failed (socket closed)"))).toBe(true);
			expect(resumes).toHaveLength(1);
		});

		it("throws CompactionCancelledError without committing or resuming when aborted mid-call", async () => {
			const { maintenance, sessionManager, resumes } = createMaintenance(undefined, {
				autoContinue: true,
				isStreaming: true,
			});
			const started = Promise.withResolvers<void>();
			const finished = Promise.withResolvers<AssistantMessage>();
			vi.spyOn(ai, "completeSimple").mockImplementation((_model, _context, options) => {
				started.resolve();
				options?.signal?.addEventListener(
					"abort",
					() => finished.resolve({ ...fakeReply(""), stopReason: "aborted" }),
					{ once: true },
				);
				return finished.promise;
			});
			const softSpy = vi.spyOn(compactionModule, "compact");

			const pending = maintenance.compact();
			await started.promise;
			maintenance.abortCompaction("user-cancel");

			await expect(pending).rejects.toBeInstanceOf(compactionModule.CompactionCancelledError);
			expect(softSpy).not.toHaveBeenCalled();
			expect(resumes).toEqual([]);
			expect(sessionManager.getBranch().find(e => e.type === "compaction")).toBeUndefined();
		});
	});

	it("splits a large turn into dialogue and collapsed tools cells and keeps query matches when trimming", async () => {
		const filler = Array.from({ length: 4_000 }, (_, i) => `line ${i}: ok`);
		filler[2_000] = "sequential p50 24.9 ms on loopback";
		const entries: SessionEntry[] = [
			userMsg("Profile the scheduler"),
			assistantWithCall("p1", "bash", { command: "./profile --runs 37" }, "Profiling."),
			toolOut("p1", "bash", filler.join("\n")),
			assistantText("Profile collected."),
			userMsg("Latest turn"),
			assistantText("Done."),
		];

		let capturedPrompt = "";
		const result = await runSmolscanCompaction({
			entries,
			tokenizer,
			smolModel: SMOL_MODEL,
			query: "why is sequential latency still slow",
			targetTokens: 8_000,
			completeImpl: async (_model, context) => {
				capturedPrompt = promptOf(context);
				return fakeReply(cellKeys(capturedPrompt).join("\n"));
			},
		});

		expect(capturedPrompt).toMatch(/<cell id="[0-9a-z]{6}" turn="1" kind="dialogue"/);
		expect(capturedPrompt).toMatch(/<cell id="[0-9a-z]{6}" turn="1" kind="tools"/);
		// Collapsed tools cell surfaces anchors instead of the raw dump.
		expect(capturedPrompt).toContain("Commands: ./profile --runs 37");
		expect(capturedPrompt).not.toContain("line 1500: ok");
		expect(result!.summary).toContain("sequential p50 24.9 ms on loopback");
		expect(result!.summary).not.toContain("line 1500: ok");
		expect(tokenizer.countTokens(result!.summary)).toBeLessThanOrEqual(8_000);
	});

	it("replaces images with their source path in the prompt, summary, and artifact", async () => {
		const pixels = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
		const entries: SessionEntry[] = [
			entryOf({
				role: "user",
				content: [
					{ type: "text", text: "Why is the sidebar gap off?" },
					{ type: "image", data: pixels, mimeType: "image/png" },
				],
				timestamp: Date.now(),
			}),
			assistantWithCall("i1", "read", { path: "shots/sidebar.png" }, "Looking at the screenshot."),
			entryOf({
				role: "toolResult",
				toolCallId: "i1",
				toolName: "read",
				content: [{ type: "image", data: pixels, mimeType: "image/png" }],
				isError: false,
				timestamp: Date.now(),
			}),
			userMsg("Latest turn"),
		];

		let capturedPrompt = "";
		let artifact = "";
		const result = await runSmolscanCompaction({
			entries,
			tokenizer,
			smolModel: SMOL_MODEL,
			saveArtifact: async text => {
				artifact = text;
				return "7";
			},
			completeImpl: async (_model, context) => {
				capturedPrompt = promptOf(context);
				return fakeReply(cellKeys(capturedPrompt).join("\n"));
			},
		});

		for (const text of [capturedPrompt, result!.summary, artifact]) {
			expect(text).toContain("[image: shots/sidebar.png]");
			expect(text).toContain("[image omitted: image/png]");
			expect(text).not.toContain(pixels);
		}
	});
	it("parses keep marks and notes without ever failing", () => {
		const keys = new Map([
			["a1b2c3", 1],
			["d4e5f6", 2],
			["g7h8j9", 3],
			["k0m1n2", 4],
			["p3q4r5", 5],
			["s6t7v8", 6],
			["w9x0y1", 7],
			["z2a3b4", 8],
			["c5d6e7", 9],
			["f8g9h0", 10],
		]);
		const marks = parseSmolscanMarks(
			[
				"```",
				"a1b2c3",
				'd4e5f6="line one\\nline two"',
				'g7h8j9=plain note, "quoted" verbatim',
				'k0m1n2="broken \\x json',
				"- `P3Q4R5` // keep",
				'a1b2c3="later duplicate ignored"',
				"zzzzzz",
				"a1b2c3d4 is not a key",
				"<w9x0y1>",
				'<z2a3b4>="angle note"',
				'<cell id="c5d6e7">"echoed tag note"',
				"24 f8g9h0",
				"```",
			].join("\n"),
			keys,
		);
		expect(marks.get(1)).toEqual({});
		expect(marks.get(2)).toEqual({ note: "line one\nline two" });
		expect(marks.get(3)).toEqual({ note: 'plain note, "quoted" verbatim' });
		expect(marks.get(4)).toEqual({ note: '"broken \\x json' });
		expect(marks.get(5)).toEqual({});
		expect(marks.has(6)).toBe(false);
		expect(marks.get(7)).toEqual({});
		expect(marks.get(8)).toEqual({ note: "angle note" });
		expect(marks.get(9)).toEqual({ note: "echoed tag note" });
		expect(marks.get(10)).toEqual({});
		expect(marks.size).toBe(9);
	});
});
