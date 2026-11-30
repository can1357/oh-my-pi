import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import {
	buildSessionTrace,
	buildSessionTraceFromSnapshots,
	getTraceEntry,
	listSessionSummaries,
	TracePathError,
} from "@oh-my-pi/omp-stats/trace";
import type { SessionEntry, SessionHeader } from "@oh-my-pi/omp-stats/types";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-trace-");

const T = 1_700_000_000_000;
const PROJECT = "--tmp--proj--";

const iso = (ms: number) => new Date(ms).toISOString();
const jsonl = (entries: unknown[]) => entries.map(entry => JSON.stringify(entry)).join("\n");
const header = (id: string, at = T) => ({ type: "session", version: 3, id, timestamp: iso(at), cwd: "/tmp/proj" });
const usage = (totalTokens: number, cost: number) => ({
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
});
const msg = (id: string, parentId: string | null, at: number, message: Record<string, unknown>) => ({
	type: "message",
	id,
	parentId,
	timestamp: iso(at),
	message,
});
const user = (id: string, parentId: string | null, at: number, text: string, synthetic?: true) =>
	msg(id, parentId, at, { role: "user", synthetic, content: [{ type: "text", text }], timestamp: at });
const toolCall = (id: string, name: string, args: Record<string, unknown>) => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
/** A timed assistant request `[start, end]`; `{ at }` timing makes a legacy entry stamped only by its envelope at `at`. */
function assistant(
	id: string,
	parentId: string | null,
	timing: [number, number] | { at: number },
	model: string,
	[tokens, cost]: [number, number],
	content: { type: string }[],
	extra: Record<string, unknown> = {},
) {
	const at = Array.isArray(timing) ? timing[1] : timing.at;
	const times = Array.isArray(timing)
		? { timestamp: timing[0], duration: timing[1] - timing[0], completedAt: timing[1] }
		: {};
	const stopReason = content.some(c => c.type === "toolCall") ? "toolUse" : "stop";
	return msg(id, parentId, at, {
		role: "assistant",
		model,
		provider: "p",
		api: "openai-completions",
		...times,
		...extra,
		usage: usage(tokens, cost),
		stopReason,
		content,
	});
}
const result = (
	id: string,
	parentId: string,
	at: number,
	toolCallId: string,
	toolName: string,
	text: string,
	details?: unknown,
) =>
	msg(id, parentId, at, {
		role: "toolResult",
		toolCallId,
		toolName,
		timestamp: at,
		isError: false,
		content: [{ type: "text", text }],
		...(details === undefined ? {} : { details }),
	});

/** Root transcript: two turns, tool joins, task fan-out, background job, markers, abandoned branch, pending exit. */
const ROOT_ENTRIES: unknown[] = [
	{ type: "title", v: 1, title: "Fixture Session" },
	header("sess"),
	user("u1", null, T + 1000, "do the thing"),
	assistant(
		"a1",
		"u1",
		[T + 2000, T + 11_000],
		"m-1",
		[100, 0.01],
		[{ type: "text", text: "working" }, toolCall("call1", "bash", { command: "ls" })],
		{ ttft: 500 },
	),
	{
		type: "custom",
		id: "m1",
		parentId: "a1",
		timestamp: iso(T + 11_050),
		customType: "tool_execution_start",
		data: { toolCallId: "call1", toolName: "bash", args: { command: "ls" }, startedAt: iso(T + 11_100) },
	},
	result("r1", "m1", T + 15_000, "call1", "bash", "ok"),
	assistant("a2", "r1", [T + 15_500, T + 16_000], "m-1", [50, 0.005], [toolCall("call2", "task", { tasks: [] })]),
	result("r2", "a2", T + 40_000, "call2", "task", "done", {
		results: [
			{ index: 0, id: "Scout1", agent: "scout", task: "scan the code", durationMs: 20_000, exitCode: 0 },
			{ index: 1, id: "Ghost9", agent: "scout", task: "missing child", durationMs: 5000, exitCode: 0 },
		],
	}),
	assistant(
		"a3",
		"r2",
		[T + 40_500, T + 41_000],
		"m-1",
		[20, 0.002],
		[toolCall("call3", "bash", { command: "sleep 5" })],
	),
	result("r3", "a3", T + 41_500, "call3", "bash", "backgrounded", {
		async: { state: "running", jobId: "job1", type: "bash" },
	}),
	{
		type: "custom_message",
		id: "ar1",
		parentId: "r3",
		timestamp: iso(T + 50_000),
		customType: "async-result",
		content: "job done",
		display: true,
		details: { jobs: [{ jobId: "job1", type: "bash", durationMs: 8500 }] },
	},
	user("u2s", "ar1", T + 50_500, "sys", true),
	{
		type: "compaction",
		id: "c1",
		parentId: "u2s",
		timestamp: iso(T + 51_000),
		summary: "compacted",
		tokensBefore: 142_000,
		tokensAfter: 38_000,
	},
	{ type: "model_change", id: "mc1", parentId: "c1", timestamp: iso(T + 52_000), model: "m-2" },
	user("u2", "mc1", T + 60_000, "second turn"),
	// Abandoned sibling branch: same parent as a4, not an ancestor of the last entry.
	assistant("ax", "u2", [T + 60_100, T + 60_500], "m-abandoned", [999, 9], [{ type: "text", text: "dead end" }]),
	// Legacy assistant: no timestamp/duration/completedAt → envelope-derived zero-width span.
	assistant("a4", "u2", { at: T + 61_000 }, "m-2", [10, 0.001], [{ type: "text", text: "legacy" }]),
	assistant("a5", "a4", [T + 61_500, T + 62_000], "m-2", [30, 0.003], [toolCall("call4", "edit", { input: "x" })]),
	{
		type: "custom",
		id: "e1",
		parentId: "a5",
		timestamp: iso(T + 65_000),
		customType: "session_exit",
		data: {
			reason: "quit",
			kind: "normal",
			recordedAt: iso(T + 64_000),
			pendingToolCalls: [{ toolCallId: "call4", toolName: "edit" }],
		},
	},
];

const sessionInit = (id: string, at: number, agent: string, task: string, resolvedModel: string) => ({
	type: "session_init",
	id,
	parentId: null,
	timestamp: iso(at),
	agent,
	task,
	resolvedModel,
});

const CHILD_ENTRIES: unknown[] = [
	header("csess", T + 17_000),
	sessionInit("si1", T + 17_000, "scout", "scan the code", "p/m-scout"),
	user("cu1", "si1", T + 17_100, "scan the code"),
	assistant("ca1", "cu1", [T + 18_000, T + 30_000], "m-scout", [500, 0.05], [{ type: "text", text: "done" }]),
];

/** Orphan child: exists on disk but no task result references it (async task run). */
const ORPHAN_ENTRIES: unknown[] = [
	header("osess", T + 20_000),
	sessionInit("osi1", T + 20_000, "sonic", "orphan work", "p/m-orphan"),
	assistant("oa1", "osi1", [T + 20_500, T + 25_000], "m-orphan", [40, 0.004], [{ type: "text", text: "orphan done" }]),
];

async function writeSession(name: string, entries: unknown[]): Promise<string> {
	const file = path.join(getSessionsDir(), PROJECT, name);
	await Bun.write(file, jsonl(entries));
	return file;
}

async function writeFixture(): Promise<string> {
	await writeSession("1700000000000_test/Scout1.jsonl", CHILD_ENTRIES);
	await writeSession("1700000000000_test/Orphan7.jsonl", ORPHAN_ENTRIES);
	return writeSession("1700000000000_test.jsonl", ROOT_ENTRIES);
}

/** A bare assistant issuing one tool call `c<id>`, and its result. */
const bareCall = (id: string, parentId: string, at: number, name: string) =>
	msg(id, parentId, at, { role: "assistant", content: [{ type: "toolCall", id: `c${id}`, name }] });
const bareResult = (id: string, parentId: string, at: number, toolName: string, details: unknown) =>
	msg(id, parentId, at, { role: "toolResult", toolCallId: `c${parentId}`, toolName, timestamp: at, details });
const asyncResult = (id: string, parentId: string, at: number, jobId: string) => ({
	type: "custom_message",
	id,
	parentId,
	timestamp: iso(at),
	customType: "async-result",
	display: true,
	details: { jobs: [{ jobId }] },
});

describe("buildSessionTrace", () => {
	it("assembles model, tool, turn, subagent, and background spans with correct timing joins", async () => {
		const trace = await buildSessionTrace(await writeFixture());
		expect([trace.title, trace.cwd, trace.tracks[0].id]).toEqual(["Fixture Session", "/tmp/proj", "main"]);
		const main = trace.tracks[0];
		const span = (pred: (s: (typeof main.spans)[number]) => boolean) => main.spans.find(pred);

		// Model span: request-start → completedAt, carrying ttft/tokens/cost.
		expect(span(s => s.entryId === "a1" && s.kind === "model")).toMatchObject({
			start: T + 2000,
			end: T + 11_000,
			ttft: 500,
			tokens: 100,
			cost: 0.01,
		});
		// Legacy assistant degrades to an envelope-derived zero-width span.
		expect(span(s => s.entryId === "a4" && s.kind === "model")).toMatchObject({ start: T + 61_000, end: T + 61_000 });
		// Tool span joined via tool_execution_start marker; end from the toolResult.
		const bash1 = span(s => s.toolCallId === "call1");
		expect(bash1).toMatchObject({ kind: "tool", start: T + 11_100, end: T + 15_000, label: "bash", detail: "ls" });
		expect(bash1?.unterminated).toBeUndefined();
		// No marker + no result but listed in session_exit → model-end start, recordedAt end, unterminated.
		expect(span(s => s.toolCallId === "call4")).toMatchObject({
			start: T + 62_000,
			end: T + 64_000,
			unterminated: true,
		});
		// Background job opens at the async-running result, closes at the async-result delivery.
		expect(span(s => s.kind === "background")).toMatchObject({ start: T + 41_500, end: T + 50_000 });
		// Two non-synthetic user turns; the synthetic message opens none.
		expect(main.spans.filter(s => s.kind === "turn").map(s => s.start)).toEqual([T + 1000, T + 60_000]);

		// Subagent linkage: existing child → child activity bounds + track; missing child → durationMs fallback.
		expect(span(s => s.kind === "subagent" && s.childTrackId === "Scout1")).toMatchObject({
			start: T + 17_100,
			end: T + 30_000,
			label: "scout",
		});
		expect(span(s => s.kind === "subagent" && s.label === "scout" && !s.childTrackId)).toMatchObject({
			start: T + 35_000,
			end: T + 40_000,
		});
		const childTrack = trace.tracks.find(track => track.id === "Scout1");
		expect(childTrack).toMatchObject({ parentId: "main", agent: "scout", model: "p/m-scout" });
		expect(childTrack?.spans.some(s => s.kind === "model" && s.tokens === 500)).toBe(true);
		// Child with no structured task result (async task run) still gets a parent span from its own activity bounds.
		expect(span(s => s.childTrackId === "Orphan7")).toMatchObject({
			kind: "subagent",
			start: T + 20_500,
			end: T + 25_000,
			model: "p/m-orphan",
		});

		const marker = (kind: string) => main.markers.find(m => m.kind === kind);
		expect(marker("compaction")).toMatchObject({ time: T + 51_000, label: "compaction 142k→38k" });
		expect(marker("model_change")?.label).toBe("m-2");
		expect(marker("session_exit")?.time).toBe(T + 64_000);
		// Abandoned branch excluded entirely.
		expect(main.spans.some(s => s.model === "m-abandoned")).toBe(false);
	});

	it("pairs reused background job ids with their own closes and keeps span ids unique", async () => {
		const jobRun = (i: number, startAt: number, closeAt: number) => [
			bareCall(`a${i}`, i === 1 ? "u1" : "ar1", startAt - 1000, "bash"),
			bareResult(`r${i}`, `a${i}`, startAt, "bash", { async: { state: "running", jobId: "bg_1" } }),
			asyncResult(`ar${i}`, `r${i}`, closeAt, "bg_1"),
		];
		const file = await writeSession("1700000000001_reuse.jsonl", [
			header("reuse"),
			msg("u1", null, T + 1000, { role: "user" }),
			...jobRun(1, T + 3000, T + 4000),
			...jobRun(2, T + 6000, T + 8000),
		]);

		const backgrounds = (await buildSessionTrace(file)).tracks[0].spans.filter(s => s.kind === "background");
		expect(new Set(backgrounds.map(s => s.id)).size).toBe(2);
		expect(backgrounds.map(s => [s.start, s.end, s.unterminated])).toEqual([
			[T + 3000, T + 4000, undefined],
			[T + 6000, T + 8000, undefined],
		]);
	});

	it("closes jobs a wait or a proc cancel hands over, so turns end and idle time shows", async () => {
		const file = await writeSession("1700000000002_wait.jsonl", [
			header("wait"),
			msg("u1", null, T + 1000, { role: "user" }),
			bareCall("a1", "u1", T + 1500, "bash"),
			bareResult("r1", "a1", T + 2000, "bash", { async: { state: "running", jobId: "bg_1", type: "bash" } }),
			bareCall("a2", "r1", T + 2200, "bash"),
			bareResult("r2", "a2", T + 2500, "bash", { async: { state: "running", jobId: "bg_2", type: "bash" } }),
			// Another tool's own `jobs` list is not a handover, even when an id matches.
			bareCall("a2x", "r2", T + 2600, "ci_status"),
			bareResult("r2x", "a2x", T + 2800, "ci_status", { jobs: [{ id: "bg_2", status: "completed" }] }),
			bareCall("a3", "r2x", T + 3000, "wait"),
			bareResult("r3", "a3", T + 5000, "wait", {
				op: "wait",
				jobs: [
					// Settled before the wait reported it: the span ends at `settledAtMs`.
					{ id: "bg_1", type: "bash", status: "completed", settledAtMs: T + 4000 },
					{ id: "bg_2", type: "bash", status: "running" },
				],
			}),
			bareCall("a4", "r3", T + 5500, "write"),
			bareResult("r4", "a4", T + 6000, "write", {
				proc: { op: "cancel", jobs: [{ id: "bg_2", type: "bash", status: "cancelled" }] },
			}),
			msg("a5", "r4", T + 6500, { role: "assistant", timestamp: T + 6200, completedAt: T + 6500, content: [] }),
			msg("u2", "a5", T + 20_000, { role: "user" }),
			msg("a6", "u2", T + 21_000, {
				role: "assistant",
				timestamp: T + 20_000,
				completedAt: T + 21_000,
				content: [],
			}),
		]);

		const trace = await buildSessionTrace(file);
		const spans = trace.tracks[0].spans;
		expect(spans.filter(s => s.kind === "background").map(s => [s.start, s.end, s.unterminated])).toEqual([
			[T + 2000, T + 4000, undefined],
			[T + 2500, T + 6000, undefined],
		]);
		expect(spans.filter(s => s.kind === "turn").map(s => [s.start, s.end])).toEqual([
			[T + 1000, T + 6500],
			[T + 20_000, T + 21_000],
		]);
		expect(trace.summary.idleMs).toBe(13_500);
	});

	it("aggregates summary counts, tool stats, and idle time across tracks", async () => {
		const { summary } = await buildSessionTrace(await writeFixture());
		// 5 main requests (abandoned excluded) + 2 children; call1..call4.
		expect(summary).toMatchObject({ turns: 2, requests: 7, toolCalls: 4, subagents: 2, totalTokens: 750 });
		expect(summary.costTotal).toBeCloseTo(0.075, 10);
		// task: call2 (24s); bash: call1 (3.9s) + call3 (0.5s); edit: call4 (2s). Sorted by total desc.
		expect(summary.toolStats[0]).toMatchObject({ tool: "task", calls: 1, totalMs: 24_000 });
		expect(summary.toolStats[1]).toMatchObject({ tool: "bash", calls: 2, errors: 0, totalMs: 4400, maxMs: 3900 });
		expect(summary.toolStats[2]).toMatchObject({ tool: "edit", calls: 1, totalMs: 2000 });
		// Wall = first turn start → pending-tool end; idle = the 10s wait before turn 2.
		expect([summary.wallMs, summary.idleMs]).toEqual([63_000, 10_000]);
	});

	it("marks dateless usage without a cost as unpriced, deriving a missing total from buckets", async () => {
		// A malformed bucket counts as absent and stays free at zero tokens.
		const dateless = (id: string, parentId: string | null, buckets: Record<string, unknown>) => ({
			type: "message",
			id,
			parentId,
			message: {
				role: "assistant",
				model: "deepseek-v4-flash",
				provider: "deepseek",
				api: "openai-completions",
				timestamp: 0,
				stopReason: "stop",
				content: [],
				usage: { output: 0, cacheRead: 0, cacheWrite: 0, ...buckets },
			},
		});
		const file = await writeSession("1700000000001_unpriced.jsonl", [
			header("s"),
			dateless("a1", null, { input: 100, totalTokens: 100 }),
			dateless("a2", "a1", { input: 100 }),
			dateless("a3", "a2", { input: "10" }),
		]);
		const { summary } = await buildSessionTrace(file);
		expect(summary).toMatchObject({ requests: 3, totalTokens: 200, costTotal: 0, unpricedRequests: 2 });
	});

	it("rejects paths outside the sessions root", async () => {
		await expect(buildSessionTrace("/etc/passwd.jsonl")).rejects.toThrow(TracePathError);
		await expect(buildSessionTrace(path.join(getSessionsDir(), "..", "escape.jsonl"))).rejects.toThrow(
			TracePathError,
		);
	});
});

describe("buildSessionTraceFromSnapshots", () => {
	it("matches live timing, nested linkage, incomplete spans, and summaries without exposing transcript paths", async () => {
		const rootFile = await writeFixture();
		await writeSession("1700000000000_test/Scout1/Nested2.jsonl", ORPHAN_ENTRIES);
		await Bun.write(
			path.join(rootFile.slice(0, -6), "__advisor.reviewer.jsonl.gz"),
			Bun.gzipSync(jsonl(ORPHAN_ENTRIES)),
		);

		const live = await buildSessionTrace(rootFile);
		const orphan = ORPHAN_ENTRIES as SessionEntry[];
		const snapshot = buildSessionTraceFromSnapshots(
			{ entries: ROOT_ENTRIES as SessionEntry[] },
			{
				Scout1: { entries: CHILD_ENTRIES as SessionEntry[], parent: null },
				"Scout1/Nested2": { entries: orphan, parent: "Scout1" },
				Orphan7: { entries: orphan, parent: null },
				"__advisor.reviewer": { entries: orphan, parent: null },
			},
		);

		expect(snapshot).toEqual({
			...live,
			file: "main",
			mtimeMs: snapshot.mtimeMs,
			etag: "snapshot",
			tracks: live.tracks.map(track => ({ ...track, file: track.id })),
		});
		expect(snapshot.tracks.map(track => [track.id, track.parentId])).toEqual([
			["main", null],
			["Orphan7", "main"],
			["Scout1", "main"],
			["Scout1/Nested2", "Scout1"],
			["__advisor.reviewer", "main"],
		]);
		expect(snapshot.tracks[4].label).toBe("Advisor");
		expect(JSON.stringify(snapshot)).not.toContain(rootFile);
	});

	it("preserves separate headers and bounds spanless or missing-timestamp snapshots deterministically", () => {
		const sessionHeader = { ...header("header-only"), title: "Header title" } as SessionHeader;
		expect(buildSessionTraceFromSnapshots({ header: sessionHeader, entries: [] })).toMatchObject({
			file: "main",
			title: "Header title",
			cwd: "/tmp/proj",
			startedAt: T,
			endedAt: T,
			mtimeMs: T,
			summary: { wallMs: 0, requests: 0, subagents: 0 },
		});
		expect(buildSessionTraceFromSnapshots({ entries: [] })).toMatchObject({ startedAt: 0, endedAt: 0, mtimeMs: 0 });
	});

	it("retains partial descendants when their parent transcript was unreadable", () => {
		const snapshot = buildSessionTraceFromSnapshots(
			{ entries: [] },
			{ "Missing/Child": { entries: CHILD_ENTRIES as SessionEntry[], parent: "Missing" } },
		);
		expect(snapshot.tracks.map(track => [track.id, track.parentId, track.file])).toEqual([
			["main", null, "main"],
			["Missing/Child", "main", "Missing/Child"],
		]);
		expect(snapshot.tracks[0].spans[0]).toMatchObject({
			kind: "subagent",
			childTrackId: "Missing/Child",
			start: T + 17_100,
			end: T + 30_000,
		});
		expect(snapshot.summary).toMatchObject({ requests: 1, subagents: 1, totalTokens: 500 });
	});
});

describe("getTraceEntry", () => {
	it("returns the full journal entry by id and null for unknown ids", async () => {
		const rootFile = await writeFixture();
		expect(await getTraceEntry(rootFile, "a1")).toMatchObject({ type: "message", id: "a1" });
		expect(await getTraceEntry(rootFile, "nope")).toBeNull();
	});
});

describe("listSessionSummaries", () => {
	it("uses the session cwd for home-relative storage keys and keeps the legacy path fallback", async () => {
		const sessionsDir = getSessionsDir();
		const titled = (title: string, id: string, cwd: string, extra = {}) =>
			jsonl([
				{ type: "title", v: 1, title },
				{ type: "session", version: 3, id, timestamp: iso(T), cwd, ...extra },
			]);
		const currentFile = path.join(sessionsDir, "-project-omp-kit", "current.jsonl");
		const compressedFile = path.join(sessionsDir, "-project-compressed", "compressed.jsonl.gz");
		const legacyFile = path.join(sessionsDir, "--work--legacy--", "legacy.jsonl");
		await Bun.write(
			currentFile,
			titled("Current title", "current", "/home/han/project/omp-kit", { title: "Stale header title" }),
		);
		await Bun.write(
			compressedFile,
			Bun.gzipSync(titled("Compressed title", "compressed", "/home/han/project/compressed")),
		);
		await Bun.write(legacyFile, JSON.stringify({ type: "title", v: 1, title: "Legacy session" }));

		const rows = new Map((await listSessionSummaries()).map(row => [row.file, row]));
		expect(rows.get(currentFile)).toMatchObject({ folder: "/home/han/project/omp-kit", title: "Current title" });
		expect(rows.get(compressedFile)).toMatchObject({
			folder: "/home/han/project/compressed",
			title: "Compressed title",
		});
		expect(rows.get(legacyFile)?.folder).toBe("/work/legacy/");
	});

	it("lists unsynced sessions with titles, then folds synced child transcripts into the root row and filters by q", async () => {
		const rootFile = await writeFixture();
		const row = async () => (await listSessionSummaries()).find(r => r.file === rootFile);
		expect(await row()).toMatchObject({ title: "Fixture Session", requests: 0 });

		await syncAllSessions();
		// 6 main assistant rows (incl. abandoned; sync is branch-agnostic) + 2 children.
		const synced = await row();
		expect(synced).toMatchObject({ title: "Fixture Session", subagents: 2, requests: 8 });
		expect(synced?.models).toEqual(expect.arrayContaining(["m-scout", "m-1"]));
		expect((await listSessionSummaries(100, "fixture")).some(r => r.file === rootFile)).toBe(true);
		expect(await listSessionSummaries(100, "zzz-no-match")).toEqual([]);
	});
});
