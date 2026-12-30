import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type AgentMessage, type AgentToolResult, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	prepareBranchEntries,
	pruneSupersededToolResults,
	readToolSupersedeKey,
	SUPERSEDED_NOTICE,
	type SessionMessageEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { localHandoff } from "@oh-my-pi/pi-coding-agent/session/compaction/local-handoff";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { canReadResultSupersede, isCompleteReadResult } from "@oh-my-pi/pi-coding-agent/tools/read-supersede";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";

// Real `ReadTool` results through the supersede pass, exercising each completeness signal end to end.

// 40 functions with 6-line bodies: far above the summary thresholds pinned below.
const codeFile = Array.from({ length: 40 }, (_, i) => {
	const body = Array.from({ length: 6 }, (_, j) => `\tconst v${j} = value + ${i * 10 + j};`).join("\n");
	return `export function step${i}(value: number): number {\n${body}\n\treturn v5 * 2;\n}`;
}).join("\n\n");

const tmp = TempDir.createSync("read-supersede-prune-");
const cwd = tmp.path();
let reader: ReadTool;

beforeAll(async () => {
	await Bun.write(path.join(cwd, "code.ts"), `${codeFile}\n`);
	await Bun.write(path.join(cwd, "notes.txt"), Array.from({ length: 20 }, (_, i) => `note ${i + 1}`).join("\n"));
	await Bun.write(path.join(cwd, "notes"), "plain notes line 1\nplain notes line 2\n");
	await Bun.write(path.join(cwd, "notes:-60"), "distinct literal colon file\n");
	await Bun.write(
		path.join(cwd, "logo.svg"),
		'<svg xmlns="http://www.w3.org/2000/svg" width="12" height="7"><rect width="12" height="7"/></svg>\n',
	);
	await Bun.write(path.join(cwd, "long.txt"), Array.from({ length: 1_000 }, (_, i) => `row ${i + 1}`).join("\n"));
	await Bun.write(path.join(cwd, "wide.txt"), ["short", "x".repeat(5_000), "short"].join("\n"));
	await Bun.write(
		path.join(cwd, "huge.log"),
		Array.from({ length: 200_000 }, (_, i) => `log line ${i + 1} ${"z".repeat(20)}`).join("\n"),
	);
	// A macOS `sample` report: a bare read shows a generated summary, a range reads the file.
	await Bun.write(
		path.join(cwd, "demo.sample.txt"),
		[
			"Analysis of sampling demo (pid 42) every 1 millisecond",
			"Process:         demo [42]",
			"----",
			"",
			"Call graph:",
			"    100 Thread_1: main",
			"    + 100 start  (in dyld) + 8  [0x100]",
			"    +   100 run  (in demo) + 24  [0x200]",
			"    +     70 layout  (in demo) + 8  [0x300]",
			"    +     30 alloc  (in demo) + 8  [0x500]",
			"",
			"Binary Images:",
			"",
		].join("\n"),
	);
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"lsp.enabled": false,
			"read.summarize.enabled": true,
			"read.summarize.minBodyLines": 4,
			"read.summarize.minTotalLines": 100,
			"read.summarize.unfoldUntil": 0,
			"read.summarize.unfoldLimit": 0,
		}),
	};
	reader = new ReadTool(session);
});

afterAll(() => tmp.remove());

function readEntries(id: string, readPath: string, result: AgentToolResult<ReadToolDetails>): SessionMessageEntry[] {
	const timestamp = Date.now();
	const entry = (suffix: string, message: AgentMessage): SessionMessageEntry => ({
		type: "message",
		id: `${id}-${suffix}`,
		parentId: null,
		timestamp: new Date(timestamp).toISOString(),
		message,
	});
	return [
		entry("call", {
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id, name: "read", arguments: { path: readPath } }],
			stopReason: "toolUse",
			timestamp,
		}),
		entry("result", {
			role: "toolResult",
			toolCallId: id,
			toolName: "read",
			content: result.content,
			details: result.details,
			isError: false,
			timestamp,
		}),
	];
}

function resultAt(entries: SessionMessageEntry[], index: number): ToolResultMessage | undefined {
	return entries[index]?.type === "message" ? (entries[index].message as ToolResultMessage) : undefined;
}

function pruneReads(entries: SessionMessageEntry[], tokenizer = new Tokenizer()) {
	return pruneSupersededToolResults(entries, tokenizer, {
		supersedeKey: readToolSupersedeKey,
		supersedeComplete: isCompleteReadResult,
		canSupersede: canReadResultSupersede,
		protectedTools: [],
		now: Date.now(),
	});
}

function numberedLines(count: number, prefix: string): string {
	return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`).join("\n");
}

function readerWithBridge(getText: () => string): ReadTool {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session-bridge.jsonl"),
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "lsp.enabled": false, "read.summarize.enabled": false }),
		getClientBridge: (): ClientBridge => ({
			capabilities: { readTextFile: true },
			readTextFile: async () => getText(),
		}),
	};
	return new ReadTool(session);
}

describe("real read results through the supersede pass", () => {
	test.each([
		["a code summary keeps an earlier range", "code.ts:10-40", "code.ts", 0],
		["a complete bare read replaces an earlier range", "notes.txt:2-5", "notes.txt", 1],
		["a profile summary keeps an earlier range of the report", "demo.sample.txt:6-8", "demo.sample.txt", 0],
		["a line-limited bare page keeps an earlier range", "long.txt:900-950", "long.txt", 0],
		["a column-limited bare read keeps an earlier range", "wide.txt:1-3", "wide.txt", 0],
		["an unscanned bare page keeps an earlier range", "huge.log:150000-150010", "huge.log", 0],
	])("%s", async (_label, older, newer, pruned) => {
		const olderResult = await reader.execute("older", { path: older });
		const newerResult = await reader.execute("newer", { path: newer });
		if (newer === "code.ts") expect(newerResult.details?.summary).toBeDefined();
		const entries = [...readEntries("older", older, olderResult), ...readEntries("newer", newer, newerResult)];
		const result = pruneReads(entries);
		expect(result.prunedCount).toBe(pruned);
	});

	test("a complete bare read discards an earlier tail read while retaining an earlier :img read", async () => {
		const tailResult = await reader.execute("tail", { path: "notes.txt:-5" });
		const fullNotesResult = await reader.execute("full-notes", { path: "notes.txt" });
		const imgResult = await reader.execute("svg-img", { path: "logo.svg:img" });
		const fullSvgResult = await reader.execute("svg-text", { path: "logo.svg" });
		expect(imgResult.content.some(block => block.type === "image")).toBe(true);

		const entries = [
			...readEntries("tail", "notes.txt:-5", tailResult),
			...readEntries("full-notes", "notes.txt", fullNotesResult),
			...readEntries("svg-img", "logo.svg:img", imgResult),
			...readEntries("svg-text", "logo.svg", fullSvgResult),
		];
		const tokenizer = new Tokenizer();
		const pruned = pruneReads(entries, tokenizer);

		expect(pruned.prunedCount).toBe(1);
		expect(resultAt(entries, 1)?.content).toEqual([{ type: "text", text: SUPERSEDED_NOTICE }]);
		expect(JSON.stringify(resultAt(entries, 3)?.content)).toContain("note 1");
		expect(resultAt(entries, 5)?.content.some(block => block.type === "image")).toBe(true);
		expect(JSON.stringify(resultAt(entries, 7)?.content)).toContain("<svg");
		expect([...prepareBranchEntries(entries, tokenizer).fileOps.read].sort()).toEqual(["logo.svg", "notes.txt"]);
	});

	test("keeps a literal colon-suffixed file separate from its prefix in pruning and compaction file lists", async () => {
		const literalResult = await reader.execute("literal", { path: "notes:-60" });
		const plainResult = await reader.execute("plain", { path: "notes" });

		const entries: SessionMessageEntry[] = [
			{
				type: "message",
				id: "user-1",
				parentId: null,
				timestamp: new Date().toISOString(),
				message: { role: "user", content: "Inspect notes files", timestamp: Date.now() },
			},
			...readEntries("literal", "notes:-60", literalResult),
			...readEntries("plain", "notes", plainResult),
		];
		const tokenizer = new Tokenizer();
		const pruned = pruneReads(entries, tokenizer);

		expect(pruned.prunedCount).toBe(0);
		const literalMsg = entries[2]?.type === "message" ? (entries[2].message as ToolResultMessage) : undefined;
		const plainMsg = entries[4]?.type === "message" ? (entries[4].message as ToolResultMessage) : undefined;
		expect(JSON.stringify(literalMsg?.content)).toContain("distinct literal colon file");
		expect(JSON.stringify(plainMsg?.content)).toContain("plain notes line 1");

		expect([...prepareBranchEntries(entries, tokenizer).fileOps.read].sort()).toEqual(["notes", "notes:-60"]);
		const handoff = JSON.parse(localHandoff(entries, cwd) ?? "{}") as {
			pathsNamedByCalls?: { read?: string[] };
		};
		expect(handoff.pathsNamedByCalls?.read).toEqual(["notes", "notes:-60"]);

		// Re-reading the literal file itself still supersedes its earlier copy.
		const literalReread = await reader.execute("literal-2", { path: "notes:-60" });
		entries.push(...readEntries("literal-2", "notes:-60", literalReread));
		const repruned = pruneReads(entries, tokenizer);
		expect(repruned.prunedCount).toBe(1);
		expect(literalMsg?.content).toEqual([{ type: "text", text: SUPERSEDED_NOTICE }]);
	});

	test("a single-range beyond-EOF notice after a shrink preserves the earlier in-bounds read", async () => {
		const file = "shrink-single.txt";
		const selector = `${file}:8-10`;
		await Bun.write(path.join(cwd, file), numberedLines(12, "single"));
		const older = await reader.execute("single-old", { path: selector });
		expect(JSON.stringify(older.content)).toContain("single 8");
		expect(older.details?.beyondEof).not.toBe(true);

		await Bun.write(path.join(cwd, file), numberedLines(4, "single"));
		const eof = await reader.execute("single-eof", { path: selector });
		expect(eof.details?.beyondEof).toBe(true);
		expect(JSON.stringify(eof.content)).toContain("beyond end of file");

		const entries = [...readEntries("single-old", selector, older), ...readEntries("single-eof", selector, eof)];
		expect(pruneReads(entries).prunedCount).toBe(0);
		expect(JSON.stringify(resultAt(entries, 1)?.content)).toContain("single 8");
	});

	test("a multi-range all-beyond-EOF notice after a shrink preserves the earlier read", async () => {
		const file = "shrink-multi.txt";
		const selector = `${file}:8-10,11-12`;
		await Bun.write(path.join(cwd, file), numberedLines(12, "multi"));
		const older = await reader.execute("multi-old", { path: selector });
		expect(JSON.stringify(older.content)).toContain("multi 8");
		expect(JSON.stringify(older.content)).toContain("multi 12");

		await Bun.write(path.join(cwd, file), numberedLines(4, "multi"));
		const eof = await reader.execute("multi-eof", { path: selector });
		expect(eof.details?.beyondEof).toBe(true);
		expect(JSON.stringify(eof.content)).toContain("beyond end of file");

		const entries = [...readEntries("multi-old", selector, older), ...readEntries("multi-eof", selector, eof)];
		expect(pruneReads(entries).prunedCount).toBe(0);
		expect(JSON.stringify(resultAt(entries, 1)?.content)).toContain("multi 8");
	});

	test("a mixed multi-range result that still delivers lines supersedes the earlier read", async () => {
		const file = "shrink-mixed.txt";
		const selector = `${file}:1-2,8-10`;
		await Bun.write(path.join(cwd, file), numberedLines(12, "mixed"));
		const older = await reader.execute("mixed-old", { path: selector });
		expect(JSON.stringify(older.content)).toContain("mixed 1");

		await Bun.write(path.join(cwd, file), numberedLines(4, "mixed"));
		const mixed = await reader.execute("mixed-new", { path: selector });
		expect(mixed.details?.beyondEof).not.toBe(true);
		expect(JSON.stringify(mixed.content)).toContain("mixed 1");
		expect(JSON.stringify(mixed.content)).toContain("beyond end of file");

		const entries = [...readEntries("mixed-old", selector, older), ...readEntries("mixed-new", selector, mixed)];
		expect(pruneReads(entries).prunedCount).toBe(1);
		expect(resultAt(entries, 1)?.content).toEqual([{ type: "text", text: SUPERSEDED_NOTICE }]);
		expect(JSON.stringify(resultAt(entries, 3)?.content)).toContain("mixed 1");
	});

	test("a later in-bounds reread supersedes after an ignored beyond-EOF read", async () => {
		const file = "shrink-reread.txt";
		const selector = `${file}:8-10`;
		await Bun.write(path.join(cwd, file), numberedLines(12, "reread"));
		const older = await reader.execute("reread-old", { path: selector });
		await Bun.write(path.join(cwd, file), numberedLines(4, "reread"));
		const eof = await reader.execute("reread-eof", { path: selector });
		expect(eof.details?.beyondEof).toBe(true);
		await Bun.write(path.join(cwd, file), numberedLines(12, "reread"));
		const reread = await reader.execute("reread-new", { path: selector });
		expect(reread.details?.beyondEof).not.toBe(true);

		const entries = [
			...readEntries("reread-old", selector, older),
			...readEntries("reread-eof", selector, eof),
			...readEntries("reread-new", selector, reread),
		];
		expect(pruneReads(entries).prunedCount).toBe(2);
		expect(resultAt(entries, 1)?.content).toEqual([{ type: "text", text: SUPERSEDED_NOTICE }]);
		expect(JSON.stringify(resultAt(entries, 5)?.content)).toContain("reread 8");
	});

	test("ACP buffer beyond-EOF notices after a shrink are notice-only", async () => {
		const file = "bridge-shrink.txt";
		await Bun.write(path.join(cwd, file), numberedLines(10, "buffer"));
		let buffer = numberedLines(10, "buffer");
		const bridgeReader = readerWithBridge(() => buffer);
		const single = `${file}:6-8`;
		const multi = `${file}:6-8,9-10`;
		const singleOld = await bridgeReader.execute("bridge-single-old", { path: single });
		const multiOld = await bridgeReader.execute("bridge-multi-old", { path: multi });

		buffer = numberedLines(3, "buffer");
		const singleEof = await bridgeReader.execute("bridge-single-eof", { path: single });
		const multiEof = await bridgeReader.execute("bridge-multi-eof", { path: multi });
		expect(singleEof.details?.beyondEof).toBe(true);
		expect(multiEof.details?.beyondEof).toBe(true);
		expect(JSON.stringify(singleEof.content)).toContain("beyond end of file");
		expect(JSON.stringify(multiEof.content)).toContain("beyond end of file");

		const singleEntries = [
			...readEntries("bridge-single-old", single, singleOld),
			...readEntries("bridge-single-eof", single, singleEof),
		];
		const multiEntries = [
			...readEntries("bridge-multi-old", multi, multiOld),
			...readEntries("bridge-multi-eof", multi, multiEof),
		];
		expect(pruneReads(singleEntries).prunedCount).toBe(0);
		expect(pruneReads(multiEntries).prunedCount).toBe(0);
		expect(JSON.stringify(resultAt(singleEntries, 1)?.content)).toContain("buffer 6");
		expect(JSON.stringify(resultAt(multiEntries, 1)?.content)).toContain("buffer 10");
	});
});
