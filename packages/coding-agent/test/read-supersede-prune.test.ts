import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { type AgentMessage, type AgentToolResult, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	pruneSupersededToolResults,
	readToolSupersedeKey,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { isCompleteReadResult } from "@oh-my-pi/pi-coding-agent/tools/read-supersede";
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

function readEntries(id: string, readPath: string, result: AgentToolResult<ReadToolDetails>): SessionEntry[] {
	const timestamp = Date.now();
	const entry = (suffix: string, message: AgentMessage): SessionEntry => ({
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

describe("real read results through the supersede pass", () => {
	test.each([
		["a beyond-EOF notice preserves the earlier range", "80-81", 0],
		["all ranges beyond EOF preserve the earlier ranges", "70-71,80-81", 0],
		["a reread with source lines still supersedes despite a skipped range", "1,80-81", 1],
	])("%s", async (_label, ranges, pruned) => {
		const file = path.join(cwd, "ledger.txt");
		const selector = `ledger.txt:${ranges}`;
		await Bun.write(file, Array.from({ length: 90 }, (_, i) => `row ${i + 1}`).join("\n"));
		const original = await reader.execute("original", { path: selector });
		expect(original.content.some(block => block.type === "text" && block.text.includes("row 80"))).toBe(true);
		await Bun.write(file, "row 1\nrow 2");
		const notice = await reader.execute("notice", { path: selector });
		expect(notice.content.some(block => block.type === "text" && block.text.includes("beyond end of file"))).toBe(
			true,
		);

		const entries = [...readEntries("original", selector, original), ...readEntries("notice", selector, notice)];
		const result = pruneSupersededToolResults(entries, new Tokenizer(), {
			supersedeKey: readToolSupersedeKey,
			supersedeComplete: isCompleteReadResult,
			protectedTools: [],
		});
		expect(result.prunedCount).toBe(pruned);
	});

	test.each([
		["an identical successful range replaces the earlier read", "notes.txt:2-5", "notes.txt:2-5", 1],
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
		const result = pruneSupersededToolResults(entries, new Tokenizer(), {
			supersedeKey: readToolSupersedeKey,
			supersedeComplete: isCompleteReadResult,
			protectedTools: [],
			now: Date.now(),
		});
		expect(result.prunedCount).toBe(pruned);
	});
});
