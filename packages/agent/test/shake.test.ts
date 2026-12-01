import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { CompactionEntry, ShakeConfig } from "@oh-my-pi/pi-agent-core/compaction";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	applyShakeRegion,
	applyShakeRegions,
	collectShakeRegions,
	RESCUE_SHAKE_CONFIG,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import { convertMessageToLlm } from "../src/compaction/messages";
import { createAssistantMessage } from "./helpers";
import { messageEntry, toolResult } from "./helpers/uagent2";

const tokenizer = new Tokenizer();

const assistantText = (text: string) => createAssistantMessage([{ type: "text", text }]);

/** Repeat a representative line in a wrapper enough to clear ~`approxTokens` tokens. */
function repeatedBlock(approxTokens: number, line: string, open: string, close: string): string {
	return `${open}\n${Array(Math.ceil((approxTokens * 4) / line.length))
		.fill(line)
		.join("\n")}\n${close}`;
}
const fencedBlock = (approxTokens: number, lang = "ts") =>
	repeatedBlock(
		approxTokens,
		"const value = computeSomething(alpha, beta, gamma, delta, epsilon);",
		`\`\`\`${lang}`,
		"```",
	);

function cfg(over: Partial<ShakeConfig> = {}): ShakeConfig {
	return { protectTokens: 0, minSavings: 0, protectedTools: [], fenceMinTokens: 50, ...over };
}

/** Collects regions over one entry per message; returns the regions and the entries' indices they target. */
function collect(messages: AgentMessage[], config: ShakeConfig = cfg()) {
	const entries = messages.map(messageEntry);
	const regions = collectShakeRegions(entries, tokenizer, config);
	return { entries, regions, indices: regions.map(region => entries.findIndex(entry => entry === region.entry)) };
}

const wordy = "word ".repeat(160);
const perWordyEntry = tokenizer.countMessage(toolResult("bash", wordy));
const gated = toolResult("bash", "q".repeat(800));
const uselessText = "No matches found in any scanned file.\n".repeat(20);

describe("collectShakeRegions eligibility", () => {
	test.each([
		["protected tools", [toolResult("skill", "y".repeat(800))], cfg({ protectedTools: ["skill"] }), []],
		["already-pruned results", [toolResult("bash", "z".repeat(800), { prunedAt: Date.now() })], cfg(), []],
		[
			"results no larger than the recovery placeholder",
			[toolResult("bash", "ok"), toolResult("bash", "x".repeat(400))],
			cfg(),
			[1],
		],
		[
			"the protect-recent window (~1.5 entries protects the newest two)",
			[toolResult("bash", wordy), toolResult("bash", wordy), toolResult("bash", wordy)],
			cfg({ protectTokens: Math.floor(perWordyEntry * 1.5) }),
			[0],
		],
		["a batch under minSavings", [gated], cfg({ minSavings: tokenizer.countMessage(gated) * 10 }), []],
		[
			"fenced blocks below fenceMinTokens",
			[assistantText("intro\n```ts\nconst a = 1;\n```\noutro")],
			cfg({ fenceMinTokens: 400 }),
			[],
		],
		["unterminated fences", [assistantText(`intro\n\`\`\`ts\n${"const a = 1;\n".repeat(60)}`)], cfg(), []],
		[
			"large blocks in separate messages, never crossing the boundary",
			[assistantText(`a\n${fencedBlock(120)}\na`), assistantText(`b\n${fencedBlock(120, "py")}\nb`)],
			cfg(),
			[0, 1],
		],
		[
			"the manual preset's preserved recent tail",
			[toolResult("bash", "old-result ".repeat(300)), toolResult("bash", "recent-result ".repeat(3000))],
			AGGRESSIVE_SHAKE_CONFIG,
			[0],
		],
		[
			"the rescue preset's newest result",
			[toolResult("bash", "oversized-result ".repeat(2000))],
			RESCUE_SHAKE_CONFIG,
			[0],
		],
		[
			"a useless result inside the protect window, not its plain twin",
			[toolResult("search", uselessText, { useless: true }), toolResult("search", uselessText)],
			cfg({ protectTokens: 1_000_000 }),
			[0],
		],
		[
			"a useless error result inside the protect window",
			[toolResult("search", "boom\n".repeat(50), { useless: true, isError: true })],
			cfg({ protectTokens: 1_000_000 }),
			[],
		],
		["an empty branch", [], AGGRESSIVE_SHAKE_CONFIG, []],
	] as [string, AgentMessage[], ShakeConfig, number[]][])("%s", (_case, messages, config, expected) => {
		expect(collect(messages, config).indices).toEqual(expected);
	});
});

describe("collectShakeRegions — compaction boundary", () => {
	test("a compaction that kept no entry starts the walk and the protect window at that compaction", () => {
		const summarized = messageEntry(toolResult("bash", wordy));
		const compaction: CompactionEntry = {
			type: "compaction",
			id: "compaction",
			parentId: null,
			timestamp: new Date().toISOString(),
			summary: "summary of the turns before",
			firstKeptEntryId: "",
			tokensBefore: 10_000,
		};
		const older = messageEntry(toolResult("bash", wordy));
		const middle = messageEntry(toolResult("bash", wordy));
		const recent = messageEntry(toolResult("bash", wordy));

		// The window covers the most recent ~1.5 sent entries: middle & recent protected, older eligible,
		// and the result the compaction summarized away is not sent, so it is not shaken.
		const regions = collectShakeRegions(
			[summarized, compaction, older, middle, recent],
			tokenizer,
			cfg({ keepBoundaryId: "", protectTokens: Math.floor(perWordyEntry * 1.5) }),
		);

		expect(regions).toHaveLength(1);
		expect(regions[0].entry).toBe(older);
	});
});

describe("collectShakeRegions + applyShakeRegion", () => {
	test("elides a tool result in place and stamps prunedAt", () => {
		const tr = toolResult("bash", "x".repeat(400));
		const [region] = collect([tr]).regions;
		expect(region.kind).toBe("toolResult");
		expect(region.tokens).toBeGreaterThan(0);

		applyShakeRegion(region, "[shaken]", tokenizer.countTokens("[shaken]"));
		expect(tr.prunedAt).toBeGreaterThan(0);
		expect(tr.content).toEqual([{ type: "text", text: "[shaken]" }]);
	});

	test("keeps images in the provider view of an elided mixed tool result", () => {
		const image: ImageContent = { type: "image", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB", mimeType: "image/png" };
		const tr = toolResult("bash", "", { content: [{ type: "text", text: "[shaken]" }, image], prunedAt: Date.now() });
		const content = convertMessageToLlm(tr)?.content;
		expect(content).toEqual([{ type: "text", text: "[shaken]" }, image]);
		expect(Array.isArray(content) ? content[1] : undefined).toBe(image);
	});

	test.each([
		["a fenced", fencedBlock(120)],
		[
			"a top-level XML",
			repeatedBlock(
				120,
				"  payload row with identifiers alpha beta gamma delta epsilon zeta;",
				"<example>",
				"</example>",
			),
		],
	])("splices %s block out of its text", (_kind, block) => {
		const text = `intro line\n${block}\noutro line`;
		const { regions, entries } = collect([assistantText(text)]);
		expect(regions).toHaveLength(1);
		const [region] = regions;
		if (region.kind !== "block") throw new Error("expected block region");
		expect(text.slice(region.start, region.end)).toBe(block);

		applyShakeRegion(region, "[shaken]", tokenizer.countTokens("[shaken]"));
		expect(((entries[0].message as AssistantMessage).content[0] as TextContent).text).toBe(
			"intro line\n[shaken]\noutro line",
		);
	});

	test("never targets toolCall blocks and points blockIndex at the text block", () => {
		const { regions } = collect([
			createAssistantMessage([
				{ type: "text", text: "tiny" },
				{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "x" } },
				{ type: "text", text: `pre\n${fencedBlock(120)}\npost` },
			]),
		]);
		expect(regions).toHaveLength(1);
		const [region] = regions;
		if (region.kind !== "block") throw new Error("expected block region");
		expect(region.blockIndex).toBe(2);
	});

	test("applyShakeRegions splices two blocks in one text block (highest-start-first)", () => {
		const message = assistantText(`head\n${fencedBlock(80)}\nmiddle\n${fencedBlock(80, "py")}\ntail`);
		const { regions } = collect([message]);
		expect(regions).toHaveLength(2);

		applyShakeRegions([
			{ region: regions[0], replacement: "[A]", replacementTokens: 1 },
			{ region: regions[1], replacement: "[B]", replacementTokens: 1 },
		]);
		expect((message.content[0] as TextContent).text).toBe("head\n[A]\nmiddle\n[B]\ntail");
		// The turn's usage still bills both blocks; the tally records what left.
		expect(message.elidedOutputTokens).toBe(regions[0].tokens + regions[1].tokens - 2);
	});
});
