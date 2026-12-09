import { describe, expect, it } from "bun:test";
import { type SessionEntry, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage, Usage, UserMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	parseSmolscanResponse,
	runSmolscanCompaction,
	type SmolscanCompactionDetails,
	type SmolscanCompleteFn,
} from "@oh-my-pi/pi-coding-agent/session/compaction";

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

describe("smolscan compaction", () => {
	it("marks verbatim turns, extracts notes, injects deterministic touched files, and preserves the final turn live", async () => {
		const entries: SessionEntry[] = [
			userMsg("Investigate the cache TTL bug in idle-maintenance"),
			assistantWithCall("c1", "read", { path: "src/session/idle-maintenance.ts" }, "Reading idle-maintenance."),
			toolOut("c1", "read", "const COMPACTION_CACHE_LEAD_MS = 5_000;\n// runs 5s before 1h expiry"),
			assistantText("Found COMPACTION_CACHE_LEAD_MS = 5_000 in idle-maintenance.ts."),
			userMsg("Unrelated typo in README"),
			assistantWithCall("c2", "edit", { path: "README.md", input: "" }, "Editing README."),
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
		let capturedMaxTokens: number | undefined;
		const completeImpl: SmolscanCompleteFn = async (_model, context, options) => {
			capturedMaxTokens = options?.maxTokens;
			const first = context.messages[0];
			capturedPrompt =
				first && first.role === "user" && Array.isArray(first.content)
					? first.content.map(b => (b.type === "text" ? b.text : "")).join("")
					: "";
			return fakeReply(
				JSON.stringify({
					working_state: "Investigated idle-maintenance.ts cache lead (5_000ms) and ran bench (median 14.2ms).",
					keep_verbatim: [1],
					extracts: [{ turn: 3, note: "Benchmark measured median_ms=14.2 and p99_ms=28.9." }],
				}),
			);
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
		expect(capturedMaxTokens).toBe(2_500);
		// Final turn (#4) stays live via firstKeptEntryId.
		expect(result!.firstKeptEntryId).toBe(entries[12].id);
		// Turn #1 preserved verbatim, Turn #3 extracted, Turn #2 omitted with recovery pointer.
		expect(result!.summary).toContain("### Turn #1 (verbatim)");
		expect(result!.summary).toContain("COMPACTION_CACHE_LEAD_MS = 5_000");
		expect(result!.summary).toContain("### Turn #3 (extracted)");
		expect(result!.summary).toContain("median_ms=14.2");
		expect(result!.summary).toContain("[Turn #2 omitted");
		expect(result!.summary).toContain("local://42.log");
		// Deterministic file inventory always surfaced regardless of @smol prose.
		expect(result!.summary).toContain("**Modified files:** README.md");
		expect(result!.summary).toContain("**Read files:** src/session/idle-maintenance.ts");
		expect(savedArtifactText).toContain("Turn #2");

		const details = result!.details as SmolscanCompactionDetails;
		expect(details.smolscan.keptTurns).toEqual([1]);
		expect(details.smolscan.extractedTurns).toEqual([3]);
		expect(details.smolscan.usedFallback).toBe(false);
		expect(details.smolscan.artifactId).toBe("42");
	});

	it("falls back deterministically when @smol returns invalid JSON without failing compaction", async () => {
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
			completeImpl: async () => fakeReply("not valid json {{{{"),
		});

		expect(result).toBeDefined();
		const details = result!.details as SmolscanCompactionDetails;
		expect(details.smolscan.usedFallback).toBe(true);
		expect(details.smolscan.keptTurns).toEqual([1]);
		expect(result!.summary).toContain("ERROR: assertion failed");
	});

	it("ignores out-of-range turn numbers and clamps oversized notes in parseSmolscanResponse", () => {
		const valid = new Set([1, 2, 3]);
		const plan = parseSmolscanResponse(
			`\`\`\`json
{
  "working_state": "${"a".repeat(3000)}",
  "keep_verbatim": [1, 99, -1, 1],
  "extracts": [
    {"turn": 2, "note": "${"b".repeat(1000)}"},
    {"turn": 42, "note": "invalid turn"}
  ]
}
\`\`\``,
			valid,
		);
		expect(plan).toBeDefined();
		expect(plan!.keepVerbatim).toEqual([1]);
		expect(plan!.extracts).toHaveLength(1);
		expect(plan!.extracts[0].turn).toBe(2);
		expect(plan!.extracts[0].note.length).toBeLessThanOrEqual(480);
		expect(plan!.workingState.length).toBeLessThanOrEqual(1600);
	});
});
