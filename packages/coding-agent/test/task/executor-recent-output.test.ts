/**
 * Event-sequence equivalence tests for `progress.recentOutput`.
 *
 * The executor defers recent-output line reconstruction from every text_delta
 * to the progress emission boundary (`emitProgressNow`). These tests drive
 * `runSubprocess` with scripted event sequences and assert that EVERY observed
 * progress snapshot's `recentOutput` is byte-identical to the reference
 * algorithm applied to the raw tail at that observation point:
 *
 *   tail.slice(-8192).split("\n").filter(l => l.trim()).slice(-8).reverse()
 *
 * covering blank/whitespace-only lines, tail truncation (partial first line),
 * Unicode code-unit slicing, message_start resets, message_update content
 * replacement, cancellation, and the final flush. Snapshot arrays must also
 * stay immutable after later refreshes.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { AssistantMessage, AssistantMessageEvent, TextContent, ToolCall } from "@oh-my-pi/pi-ai";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type ExecutorOptions, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress, AgentStreaming } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { TASK_SUBAGENT_PROGRESS_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { executorOptions, fakeSession, mockCreateAgentSession, yieldEnd } from "../helpers/ucodingagen9";

const TAIL_BYTES = 8 * 1024;

afterEach(() => {
	vi.restoreAllMocks();
});

/** Reference model: the pre-optimization algorithm, recomputed eagerly from the same raw-tail state machine. */
class RecentOutputReference {
	tail = "";

	append(text: string | null): void {
		if (!text) return;
		this.tail += text;
		if (this.tail.length > TAIL_BYTES) this.tail = this.tail.slice(-TAIL_BYTES);
	}

	replace(texts: ReadonlyArray<string | null>): void {
		this.tail = "";
		for (const text of texts) this.append(text);
	}

	expected(): string[] {
		return this.tail
			.split("\n")
			.filter(line => line.trim())
			.slice(-8)
			.reverse();
	}
}

type Op =
	/** message_update text_delta chunk (arbitrary boundary). */
	| { kind: "delta"; text: string }
	/** message_update carrying full content blocks (replace path); null = non-text block. */
	| { kind: "replace"; texts: Array<string | null> }
	/** assistant message_start (resets the tail). */
	| { kind: "reset" }
	/** tool start+end pair — tool_execution_end flushes progress synchronously. */
	| { kind: "observe" };

const delta = (text: string): Op => ({ kind: "delta", text });
const OBSERVE: Op = { kind: "observe" };
const RESET: Op = { kind: "reset" };

type ToolSnapshot = Pick<AgentProgress, "currentTool" | "currentToolArgs" | "currentToolIntent" | "recentTools">;

const partial = (...content: AssistantMessage["content"]) => ({ role: "assistant", content }) as AssistantMessage;
const update = (assistantMessageEvent: AssistantMessageEvent, message = partial()) =>
	({ type: "message_update", message, assistantMessageEvent }) as AgentSessionEvent;
const deltaEvent = (delta: string) => update({ type: "text_delta", contentIndex: 0, delta, partial: partial() });
const thinkingEvent = update({ type: "thinking_delta", contentIndex: 0, delta: "hmm", partial: partial() });
const resetEvent = { type: "message_start", message: partial() } as AgentSessionEvent;

/** Start and end events of one tool call; `intent` rides the start, the rest overrides the end. */
function toolCall(
	id: string,
	toolName: string,
	args: Record<string, unknown> = {},
	{ intent, ...end }: Record<string, unknown> = {},
) {
	return [
		{ type: "tool_execution_start", toolCallId: id, toolName, args, ...(intent ? { intent } : {}) },
		{ type: "tool_execution_end", toolCallId: id, toolName, result: { content: [] }, isError: false, ...end },
	] as AgentSessionEvent[];
}
const toolPair = (idx: number) =>
	toolCall(`obs-${idx}`, "read", {}, { result: { content: [{ type: "text", text: "ok" }] } });

/**
 * Run a subagent whose prompt plays `script`, then a terminal yield unless the script returns `false`. `setup` runs
 * inside session creation, where a fresh spawn registers its agent.
 */
async function runScripted(
	script: (emit: (event: AgentSessionEvent) => void) => unknown,
	overrides: Partial<ExecutorOptions> = {},
	setup?: (session: AgentSession) => void,
) {
	let aborted = false;
	const fake = fakeSession({
		onPrompt: async handle => {
			if ((await script(handle.emit)) === false) return;
			handle.emit({ type: "tool_execution_start", toolCallId: "final-yield", toolName: "yield", args: {} });
			handle.emit(yieldEnd({ ok: true }, { id: "final-yield" }));
		},
		onAbort: () => {
			aborted = true;
		},
		extra: { isAborted: () => aborted },
	});
	mockCreateAgentSession(() => {
		setup?.(fake.session);
		return fake.session;
	});
	return runSubprocess(
		executorOptions({ description: "recent-output scenario", eventBus: new EventBus(), ...overrides }),
	);
}

async function runScenario(ops: Op[], options: { abortAfterOps?: boolean; events?: AgentSessionEvent[] } = {}) {
	const ref = new RecentOutputReference();
	const observations: Array<{ got: string[]; want: string[]; live: string[] }> = [];
	const tools: Array<string | undefined> = [];
	const toolSnapshots: ToolSnapshot[] = [];
	const abortController = new AbortController();

	const result = await runScripted(
		emit => {
			for (const op of ops) {
				// Reference state advances BEFORE delivery: any onProgress fired during emit() observes it.
				if (op.kind === "delta") {
					ref.append(op.text);
					emit(deltaEvent(op.text));
				} else if (op.kind === "replace") {
					ref.replace(op.texts);
					const content = op.texts.map(text =>
						text === null ? { type: "image", data: "", mimeType: "image/png" } : { type: "text", text },
					);
					// No assistantMessageEvent → executor takes the content-replacement path.
					emit({ type: "message_update", message: { role: "assistant", content } } as AgentSessionEvent);
				} else if (op.kind === "reset") {
					ref.replace([]);
					emit(resetEvent);
				} else {
					for (const event of toolPair(observations.length)) emit(event);
				}
			}
			for (const event of options.events ?? []) emit(event);
			if (!options.abortAfterOps) return;
			abortController.abort();
			return false;
		},
		{
			signal: abortController.signal,
			onProgress: progress => {
				tools.push(progress.currentTool);
				toolSnapshots.push({ ...progress, recentTools: progress.recentTools.slice() });
				observations.push({ got: [...progress.recentOutput], want: ref.expected(), live: progress.recentOutput });
			},
		},
	);
	const finished = (tool: string) => toolSnapshots.find(snapshot => snapshot.recentTools[0]?.tool === tool);
	return { observations, tools, toolSnapshots, finished, exitCode: result.exitCode, finalWant: ref.expected() };
}

async function expectAllMatch(ops: Op[], minObservations: number, options?: { abortAfterOps?: boolean }) {
	const result = await runScenario(ops, options);
	expect(result.exitCode === 0).toBe(!options?.abortAfterOps);
	expect(result.observations.length).toBeGreaterThanOrEqual(minObservations);
	for (const [index, obs] of result.observations.entries()) {
		expect({ index, lines: obs.got }).toEqual({ index, lines: obs.want });
		// Older snapshots must never be mutated by later refreshes.
		expect(obs.live).toEqual(obs.got);
	}
	// Final flush (finalizeRunResult → scheduleProgress(true)) sees full-stream state.
	const last = result.observations.at(-1)?.got;
	expect(last).toEqual(result.finalWant);
	return { ...result, last };
}

/** Deterministic PRNG (mulberry32) for the property-style scenario. */
function mulberry32(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("tool argument preview semantics", () => {
	// Fits the preview bound only once the home directory is shortened: bounding first would cut the path.
	const filler = "x".repeat(TRUNCATE_LENGTHS.CONTENT - "echo  ~/private/file".length);
	it.each([
		[
			"does not reinterpret another tool's input as an edit path",
			"custom-search",
			{ input: "[draft]", query: "real query" },
			"real query",
		],
		[
			"extracts apply_patch wire-alias paths",
			"apply_patch",
			{ input: "*** Begin Patch\n*** Update File: src/aliased.ts\n@@\n-old\n+new\n*** End Patch" },
			"src/aliased.ts",
		],
		[
			"shortens home paths before bounding the preview",
			"bash",
			{ command: `echo ${filler} ${os.homedir()}/private/file` },
			`echo ${filler} ~/private/file`,
		],
	])("%s", async (_name, toolName, args, preview) => {
		const result = await runScenario([], { events: [toolCall("t-1", toolName, args)[0]!] });
		expect(result.toolSnapshots.find(p => p.currentTool === toolName)?.currentToolArgs).toBe(preview);
	});

	it("bounds large arguments in both active and completed progress snapshots", async () => {
		const result = await runScenario([], {
			events: toolCall("large", "bash", { command: `echo ${"payload ".repeat(20_000)}` }),
		});
		const active = result.toolSnapshots.find(p => p.currentTool === "bash");
		expect(active?.currentToolArgs).toContain("echo payload");
		expect(active?.currentToolArgs?.length).toBeLessThanOrEqual(TRUNCATE_LENGTHS.CONTENT);
		expect(result.finished("bash")?.recentTools[0]?.args.length).toBeLessThanOrEqual(TRUNCATE_LENGTHS.CONTENT);
	});
});

describe("streaming progress", () => {
	it("publishes what the model writes before a call runs: reasoning, prose, then the call until it runs", async () => {
		// Each event lands past the coalescing window, so each publishes its own snapshot.
		let clock = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => (clock += 200));
		const write = (args: Record<string, unknown>): ToolCall => ({
			type: "toolCall",
			id: "write-1",
			name: "write",
			arguments: args,
		});
		const prose: TextContent = { type: "text", text: "Next, the norm test" };
		const written = write({ i: "Write the norm test.", path: "tests/test_norm.py", content: "import os" });
		const steps: AgentSessionEvent[] = [
			resetEvent,
			update({ type: "thinking_delta", contentIndex: 0, delta: "plan", partial: partial() }),
			deltaEvent(prose.text),
			update({ type: "toolcall_start", contentIndex: 1, partial: partial(prose, write({})) }),
			update({ type: "toolcall_delta", contentIndex: 1, delta: "import os", partial: partial(prose, written) }),
			{ type: "message_end", message: partial(prose, written) } as AgentSessionEvent,
			{
				type: "tool_execution_start",
				toolCallId: "write-1",
				toolName: "write",
				args: { path: "tests/test_norm.py", content: "import os" },
				intent: "Write the norm test",
			} as AgentSessionEvent,
		];
		let latest: AgentProgress | undefined;
		const seen: Array<Pick<AgentProgress, "streaming" | "currentTool">> = [];

		await runScripted(
			emit => {
				for (const event of steps) {
					emit(event);
					seen.push({ streaming: latest?.streaming, currentTool: latest?.currentTool });
				}
			},
			{ onProgress: progress => (latest = progress) },
		);

		const call: AgentStreaming = {
			kind: "call",
			tool: "write",
			args: "tests/test_norm.py",
			argsKey: "path",
			intent: "Write the norm test",
		};
		expect(seen).toEqual([
			{ streaming: undefined, currentTool: undefined },
			{ streaming: { kind: "thinking" }, currentTool: undefined },
			{ streaming: { kind: "text" }, currentTool: undefined },
			{ streaming: { kind: "call", tool: "write" }, currentTool: undefined },
			{ streaming: call, currentTool: undefined },
			// The response ended; the call it wrote shows until it runs, not the call before it.
			{ streaming: call, currentTool: undefined },
			{ streaming: undefined, currentTool: "write" },
		]);
	});
});

describe("clock-only progress", () => {
	it("skips snapshots that change only durationMs, keeps real changes, flushes and a heartbeat", async () => {
		// Every step lands past the coalescing window, so only the clock-only rule can hold a snapshot back.
		let clock = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => clock);
		const pause = { type: "agent_pause", messages: [] } as unknown as AgentSessionEvent;
		const steps: Array<[string, number, AgentSessionEvent]> = [
			["first thinking", 200, thinkingEvent],
			["thinking again", 200, thinkingEvent],
			["prose", 200, deltaEvent("hello")],
			["empty delta", 200, deltaEvent("")],
			["heartbeat", 5_000, deltaEvent("")],
			["pause", 200, pause],
			["unchanged flush", 200, pause],
		];
		const durations: number[] = [];
		let busFrames = 0;
		const emitted: Array<{ label: string; count: number; durationMs?: number }> = [];
		const eventBus = new EventBus();
		eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, () => busFrames++);

		await runScripted(
			emit => {
				for (const [label, advance, event] of steps) {
					clock += advance;
					const before = durations.length;
					emit(event);
					const count = durations.length - before;
					emitted.push(count > 0 ? { label, count, durationMs: durations.at(-1) } : { label, count });
				}
			},
			{ eventBus, onProgress: progress => durations.push(progress.durationMs) },
		);

		// Each emitted snapshot, the heartbeat included, carries the time of its step.
		expect(emitted).toEqual([
			{ label: "first thinking", count: 1, durationMs: 200 },
			{ label: "thinking again", count: 0 },
			{ label: "prose", count: 1, durationMs: 600 },
			{ label: "empty delta", count: 0 },
			{ label: "heartbeat", count: 1, durationMs: 5_800 },
			{ label: "pause", count: 1, durationMs: 6_000 },
			{ label: "unchanged flush", count: 1, durationMs: 6_200 },
		]);
		// The progress channel carries exactly the snapshots onProgress sees.
		expect(busFrames).toBe(durations.length);
	});

	it("keeps the agent registry's last activity current while clock-only snapshots are dropped", async () => {
		let clock = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => clock);
		const id = "liveness";
		const seen: Array<{ emitted: boolean; lastActivity: number | undefined; at: number }> = [];
		let emits = 0;

		try {
			await runScripted(
				emit => {
					for (const event of toolCall("t-1", "read", {}, { intent: "Reading the config" })) emit(event);
					// Each thinking delta lands past the coalescing window and well inside the heartbeat.
					for (let step = 0; step < 3; step++) {
						clock += 1_000;
						const before = emits;
						emit(thinkingEvent);
						seen.push({
							emitted: emits > before,
							lastActivity: AgentRegistry.global().get(id)?.lastActivity,
							at: clock,
						});
					}
				},
				{ id, onProgress: () => emits++ },
				// Session creation registers the spawned agent.
				session => AgentRegistry.global().register({ id, displayName: id, kind: "sub", session }),
			);
		} finally {
			AgentRegistry.global().unregister(id);
		}

		// The first thinking delta starts the stream (a real change); the rest only advance the clock.
		expect(seen.map(step => step.emitted)).toEqual([true, false, false]);
		for (const step of seen) expect(step.lastActivity).toBe(step.at);
	});

	it("leaves an emitted snapshot's recent tools unchanged when a later tool ends", async () => {
		const snapshots: AgentProgress[] = [];
		await runScripted(
			emit => {
				for (const event of [...toolPair(0), ...toolPair(1)]) emit(event);
			},
			{ onProgress: progress => snapshots.push(progress) },
		);
		expect(snapshots.find(progress => progress.recentTools.length > 0)?.recentTools).toHaveLength(1);
	});

	it("re-reads a streamed call's arguments at most once per coalescing window while its snapshots are dropped", async () => {
		let clock = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => clock);
		// The streamed call's arguments count their reads: each preview refresh parses them.
		let argumentReads = 0;
		const input = { path: "src/a.ts", content: "x" };
		const call = {
			type: "toolCall",
			id: "write-1",
			name: "write",
			get arguments() {
				argumentReads++;
				return input;
			},
		} as unknown as ToolCall;
		const message = partial(call);
		const start = update({ type: "toolcall_start", contentIndex: 0, partial: message }, message);
		const delta = update({ type: "toolcall_delta", contentIndex: 0, delta: "x", partial: message }, message);
		// The preview never changes, so every snapshot after the first is clock-only and dropped.
		const steps: Array<[string, number, AgentSessionEvent]> = [
			["call starts", 200, start],
			["next window", 200, delta],
			["same window", 10, delta],
			["same window", 10, delta],
			["same window", 10, delta],
			["next window", 200, delta],
		];
		let emits = 0;
		const seen: Array<{ label: string; refreshed: boolean; emitted: boolean }> = [];

		await runScripted(
			emit => {
				for (const [label, advance, event] of steps) {
					clock += advance;
					const reads = argumentReads;
					const before = emits;
					emit(event);
					seen.push({ label, refreshed: argumentReads > reads, emitted: emits > before });
				}
			},
			{ onProgress: () => emits++ },
		);

		expect(seen).toEqual([
			{ label: "call starts", refreshed: true, emitted: true },
			{ label: "next window", refreshed: true, emitted: false },
			{ label: "same window", refreshed: false, emitted: false },
			{ label: "same window", refreshed: false, emitted: false },
			{ label: "same window", refreshed: false, emitted: false },
			{ label: "next window", refreshed: true, emitted: false },
		]);
	});
});

describe("recentOutput event-sequence equivalence (deferred reconstruction)", () => {
	it("publishes fast tool starts even within the progress coalescing window", async () => {
		vi.spyOn(Date, "now").mockReturnValue(10_000);
		const result = await runScenario([{ kind: "delta", text: "Reading" }, { kind: "observe" }, { kind: "observe" }]);
		expect(result.exitCode).toBe(0);
		expect(result.tools.filter(tool => tool === "read")).toHaveLength(2);
		for (let index = 0; index < result.tools.length; index++) {
			if (result.tools[index] === "read") expect(result.tools[index + 1]).toBeUndefined();
		}
	});

	it.each([true, false])(
		"keeps another concurrent tool running and attributes each completion (read first: %p)",
		async finishReadFirst => {
			const [readStart, readEnd] = toolCall(
				"obs-1",
				"read",
				{ path: "src/one.ts" },
				{ intent: "Reading the first file" },
			);
			const [searchStart, searchEnd] = toolCall(
				"search-2",
				"grep",
				{ pattern: "needle" },
				{ intent: "Searching for the symbol", isError: true },
			);
			const result = await runScenario([], {
				events: [readStart!, searchStart!, ...(finishReadFirst ? [readEnd!, searchEnd!] : [searchEnd!, readEnd!])],
			});
			const read = { tool: "read", args: "src/one.ts", intent: "Reading the first file", isError: false };
			const grep = { tool: "grep", args: "needle", intent: "Searching for the symbol", isError: true };
			const [done, running] = finishReadFirst ? [read, grep] : [grep, read];

			const afterFirst = result.finished(done.tool);
			// The row shows the surviving call's own intent, not the other call's.
			expect(afterFirst).toMatchObject({
				currentTool: running.tool,
				currentToolArgs: running.args,
				currentToolIntent: running.intent,
			});
			expect(afterFirst?.recentTools[0]).toMatchObject(done);
		},
	);

	it.each([
		{
			input: "*** Begin Patch\n[src/one.ts#A1B2]\nPUT 1.=1:\n+private body\n[src/two.ts#C3D4]\nCUT 2.=2\n*** End Patch",
		},
		{ input: "*** Begin Patch\n[src/one.ts#A1B2]\nMV src/two.ts\n*** End Patch" },
		{
			input: "*** Begin Patch\n*** Update File: src/one.ts\n@@\n [draft]\n-old body\n+private body\n*** Delete File: src/two.ts\n*** End Patch",
		},
		{ input: "*** Begin Patch\n*** Update File: src/one.ts\n*** Move to: src/two.ts\n@@\n-old\n+new\n*** End Patch" },
		{
			input: "*** Begin Patch\n*** Edit File: src/one.ts\n*** Find\n[draft]\n*** Replace\nprivate body\n*** Edit File: src/two.ts\n*** Find\nold\n*** Replace\nnew\n*** End Patch",
		},
		{ path: "src/one.ts", edits: [{ op: "update", rename: "src/two.ts", diff: "@@\n-old\n+new" }] },
	])("extracts source and destination paths across edit modes (%#)", async args => {
		const result = await runScenario([], { events: toolCall("edit-1", "edit", args) });
		expect(result.toolSnapshots.find(snapshot => snapshot.currentTool === "edit")?.currentToolArgs).toBe(
			"src/one.ts, src/two.ts",
		);
		expect(result.finished("edit")?.recentTools[0]).toMatchObject({
			tool: "edit",
			args: "src/one.ts, src/two.ts",
			argsKey: "path",
		});
	});

	it("counts the lines a finished edit changed, by its result's diff, and nothing for failures or other tools", async () => {
		const end = (isError: boolean) => ({
			result: { content: [], details: { diff: "+1|added\n+2|added too\n-3|gone\n 4|kept" } },
			isError,
		});
		const result = await runScenario([], {
			events: [
				...toolCall("ok", "edit", { path: "src/one.ts" }, end(false)),
				...toolCall("bad", "edit", { path: "src/one.ts" }, end(true)),
				...toolCall("other", "read", { path: "src/one.ts" }, end(false)),
			],
		});
		const finished = result.finished("read")?.recentTools ?? [];
		expect(finished.map(({ tool, isError, added, removed }) => ({ tool, isError, added, removed }))).toEqual([
			{ tool: "read", isError: false, added: undefined, removed: undefined },
			{ tool: "edit", isError: true, added: undefined, removed: undefined },
			{ tool: "edit", isError: false, added: 2, removed: 1 },
		]);
	});

	it("matches the reference across tail truncation, the exact cap, and UTF-16 code-unit cuts", async () => {
		const ops: Op[] = [
			// One line far longer than the cap: recentOutput[0] must be the code-unit suffix of the tail.
			delta(`HEAD-${"x".repeat(9000)}`),
			OBSERVE,
			// Then structured lines pushing the cut point through line boundaries.
			...Array.from({ length: 40 }, (_, i) => [
				delta(`line-${i}-${"y".repeat(97)}\n`),
				...(i % 7 ? [] : [OBSERVE]),
			]).flat(),
			OBSERVE,
			// Surrogate pairs (𝄞 = 2 code units) so the -8192 cut can land mid-pair.
			RESET,
			delta("𝄞".repeat(4000)),
			OBSERVE,
			delta(`\né-ü-𝄞 mixed ${"𝄞".repeat(150)}\n`),
			delta("z".repeat(300)),
			OBSERVE,
			// Fill the tail to exactly the cap (16 x 512 units), then cut exactly one leading unit.
			RESET,
			...Array.from({ length: 16 }, () => delta(`${"L".repeat(511)}\n`)),
			OBSERVE,
			delta("x"),
			OBSERVE,
			// A high surrogate split from its low half across chunks, then an unpaired one that stays lone.
			delta("\uD83D"),
			OBSERVE,
			delta("\uDE00 paired-now\n"),
			delta("lone-tail \uD800"),
			OBSERVE,
			// 64 astral pairs then 8191 filler units leave exactly one lone low surrogate of the run in the tail.
			delta("😀".repeat(64)),
			delta("z".repeat(TAIL_BYTES - 1)),
			OBSERVE,
		];
		await expectAllMatch(ops, 13);
	});

	it("resets on message_start, replaces on content updates, and keeps whitespace-only trailing segments", async () => {
		const ops: Op[] = [
			delta("old stream line\nmore old\n"),
			OBSERVE,
			RESET,
			OBSERVE,
			delta("fresh after reset\n"),
			OBSERVE,
			{ kind: "replace", texts: ["replaced A\n", null, "", "replaced B\npartial C"] },
			OBSERVE,
			delta(" extended"),
			OBSERVE,
			{ kind: "replace", texts: [null, ""] },
			OBSERVE,
			// Whitespace-only trailing segments make the last line unrepresentable until real text arrives.
			...["line1\n   ", "\t ", "x", "\n\n \n"].flatMap(text => [delta(text), OBSERVE]),
		];
		const result = await expectAllMatch(ops, 10);
		// The reset actually cleared: a post-reset observation saw [].
		expect(result.observations.some(obs => obs.want.length === 0 && obs.got.length === 0)).toBe(true);
		expect(result.last).toEqual(["   \t x", "line1"]);
	});

	it("final flush on cancellation reflects the full delivered stream", async () => {
		const ops: Op[] = [
			delta("work in progress\nsecond line"),
			OBSERVE,
			delta(" grows without another observe boundary\ntail line"),
		];
		expect((await expectAllMatch(ops, 2, { abortAfterOps: true })).last?.[0]).toBe("tail line");
	});

	it("property: seeded random chunk/reset/replace sequences match at every emission", async () => {
		const rand = mulberry32(0x5eed);
		const alphabet = ["a", "b", " ", "\t", "\n", "é", "𝄞", "0", "\n\n", "word ", "line\n"];
		const pick = () => alphabet[Math.floor(rand() * alphabet.length)]!;
		const ops: Op[] = [];
		for (let i = 0; i < 400; i++) {
			const roll = rand();
			if (roll < 0.02) {
				ops.push({ kind: "reset" });
			} else if (roll < 0.05) {
				const blocks = 1 + Math.floor(rand() * 3);
				const texts = Array.from({ length: blocks }, () =>
					rand() < 0.2 ? null : pick().repeat(1 + Math.floor(rand() * 40)),
				);
				ops.push({ kind: "replace", texts });
			} else {
				const pieces = 1 + Math.floor(rand() * 24);
				ops.push({ kind: "delta", text: Array.from({ length: pieces }, pick).join("") });
			}
			if (i % 17 === 0) ops.push({ kind: "observe" });
		}
		ops.push({ kind: "observe" });
		await expectAllMatch(ops, 20);
	});
});
