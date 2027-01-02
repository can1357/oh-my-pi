import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { CustomMessageEntry, SessionMessageEntry, ShakeConfig } from "@oh-my-pi/pi-agent-core/compaction";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	applyShakeRegion,
	applyShakeRegions,
	collectAllShakeRegions,
	collectShakeRegions,
	DEFAULT_SHAKE_CONFIG,
	planProgressiveShake,
	RESCUE_SHAKE_CONFIG,
	shakeRegionKey,
} from "@oh-my-pi/pi-agent-core/compaction";
import { matchesShakenText } from "@oh-my-pi/pi-utils/shake-text";
import type { AssistantMessage, ImageContent, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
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

/** Build a multi-line tool output large enough for Stage 2 structural compaction. */
function multilineOutput(tag: string, lines = 80, signalLine?: string): string {
	const out = [`${tag} header line 0`, `${tag} header line 1`];
	for (let i = 0; i < lines; i++) {
		if (signalLine && i === Math.floor(lines / 2)) out.push(signalLine);
		else out.push(`${tag} payload line ${i}: alpha beta gamma delta epsilon zeta eta theta`);
	}
	out.push(`${tag} final summary exit=0`);
	return out.join("\n");
}

describe("planProgressiveShake", () => {
	test("sheds superseded earlier reads in Stage 1 before non-superseded reads", () => {
		const readCall1 = createAssistantMessage([
			{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/app.ts" } },
		]);
		const readRes1 = toolResult("read", multilineOutput("old-read", 60), { toolCallId: "r1" });
		const editCall = createAssistantMessage([
			{
				type: "toolCall",
				id: "e1",
				name: "edit",
				arguments: {
					input: '@@:open "src/app.ts"\n@@:find\nold\n@@:rep\n*** Edit File: src/other.ts\n\\@@:open src/other.ts',
				},
			},
		]);
		const editRes = toolResult("edit", multilineOutput("edit-ok", 60), { toolCallId: "e1" });
		const otherCall = createAssistantMessage([
			{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/other.ts" } },
		]);
		const otherRes = toolResult("read", multilineOutput("other-read", 60), { toolCallId: "r2" });

		const entries = [otherCall, otherRes, readCall1, readRes1, editCall, editRes].map(messageEntry);
		const total = entries.reduce((sum, entry) => sum + tokenizer.countMessage(entry.message), 0);
		// Budget requires shedding just one region's worth of tokens.
		const targetTokens = total - 300;
		const plan = planProgressiveShake(entries, tokenizer, cfg({ targetTokens }), { artifactId: "art-1" });

		expect(plan.stageReached).toBe(1);
		expect(plan.items).toHaveLength(1);
		expect(plan.items[0].region.entry).toBe(entries[3]);
		expect(plan.items[0].level).toBe("elide");
		expect(plan.tokensAfter).toBeLessThanOrEqual(targetTokens);
	});

	test.each([
		["outside", 0],
		["inside", 1_000_000],
	] as const)("sheds thinking %s the protect tail before touching files ranked below it", (_where, protectTokens) => {
		const reasoning = "weighing the stale plan again ".repeat(300);
		const thinkingTokens = tokenizer.countTokens(reasoning);
		const entries = [
			createAssistantMessage([
				{ type: "thinking", thinking: reasoning },
				{ type: "toolCall", id: "r1", name: "read", arguments: { path: "src/a.ts" } },
			]),
			toolResult("read", multilineOutput("a-ts"), { toolCallId: "r1" }),
			createAssistantMessage([{ type: "toolCall", id: "r2", name: "read", arguments: { path: "src/b.ts" } }]),
			toolResult("read", multilineOutput("b-ts"), { toolCallId: "r2" }),
			assistantText("done"),
		].map(messageEntry);
		const total = entries.reduce((sum, entry) => sum + tokenizer.countMessage(entry.message), 0);
		const targetTokens = total - Math.floor(thinkingTokens / 2);
		const config = cfg({ protectTokens, targetTokens, thinkingSavings: () => thinkingTokens });
		// A contextual ranker that prizes the stale reasoning above the files it led to.
		const scores = new Map(
			collectAllShakeRegions(entries, tokenizer, config).map(r => [
				shakeRegionKey(r),
				r.kind === "thinking" ? 0.99 : 0.9,
			]),
		);

		const plan = planProgressiveShake(entries, tokenizer, config, { scores, artifactId: "art-think" });

		expect(plan.items.map(item => [item.region.kind, item.level])).toEqual([["thinking", "elide"]]);
		expect(plan.tokensAfter).toBeLessThanOrEqual(targetTokens);
	});

	test.each([
		[
			"drops zero-savings thinking only from the turns it rewrites",
			0,
			[["text"], ["toolCall"], ["thinking", "text"]],
		],
		[
			"keeps natively replayed thinking on the turns it rewrites",
			undefined,
			[
				["thinking", "text"],
				["thinking", "toolCall"],
				["thinking", "text"],
			],
		],
	])("%s", (_case, savings, expected) => {
		const signedEmpty = { type: "thinking" as const, thinking: "", thinkingSignature: "sig" };
		const entries = [
			createAssistantMessage([
				signedEmpty,
				{ type: "text", text: "Long explanation about legacy parser internals. ".repeat(100) },
			]),
			createAssistantMessage([
				signedEmpty,
				{ type: "toolCall", id: "w1", name: "write", arguments: { path: "a.ts", content: "x = 1;\n".repeat(400) } },
			]),
			toolResult("write", "ok", { toolCallId: "w1" }),
			createAssistantMessage([signedEmpty, { type: "text", text: "short reply" }]),
			{ role: "user" as const, content: "next", timestamp: Date.now() },
			assistantText("latest"),
		].map(messageEntry);

		const plan = planProgressiveShake(
			entries,
			tokenizer,
			cfg({ targetTokens: 1, proseMinTokens: 200, thinkingSavings: () => savings }),
		);
		applyShakeRegions(plan.items);

		expect(plan.proseCompacted + plan.proseDropped).toBe(1);
		expect(plan.toolResultsDropped).toBe(1);
		const turns = [entries[0], entries[1], entries[3]].map(entry => entry.message as AssistantMessage);
		expect(turns.map(turn => turn.content.map((block): string => block.type))).toEqual(expected);
	});

	test("uses Stage 2 structural compaction before Stage 3 elision and preserves high-ranked regions verbatim", () => {
		const r1 = toolResult("bash", multilineOutput("turn1", 90, "ERROR: connection refused on port 5432"));
		const r2 = toolResult("bash", multilineOutput("turn2", 90, "export function keepMeRelevant(): void"));
		const r3 = toolResult("bash", multilineOutput("turn3", 90));
		const entries = [r1, r2, r3].map(messageEntry);

		const allRegions = collectAllShakeRegions(entries, tokenizer, cfg({ targetTokens: 1 }));
		const scores = new Map(
			allRegions.map(region => [shakeRegionKey(region), region.entry === entries[0] ? 0.99 : 0.1]),
		);
		const total = entries.reduce((sum, entry) => sum + tokenizer.countMessage(entry.message), 0);

		// Target trims ~1 region via structural compaction without dropping the top-ranked oldest region.
		const targetTokens = total - Math.floor(allRegions[1].tokens * 0.7);
		const plan = planProgressiveShake(entries, tokenizer, cfg({ targetTokens }), { scores, artifactId: "art-2" });

		expect(plan.stageReached).toBe(2);
		expect(plan.toolResultsCompacted).toBeGreaterThanOrEqual(1);
		expect(plan.toolResultsDropped).toBe(0);
		// Oldest entry had highest external relevance score, so it stays untouched.
		expect(plan.items.some(item => item.region.entry === entries[0])).toBe(false);
		// Compacted output preserves structural signal lines and recovery footer.
		const compactedItem = plan.items[0];
		expect(compactedItem.replacement).toContain("compacted (~");
		expect(compactedItem.replacement).toContain("local://art-2.log");

		// Compacted tool result stamps compactedAt without prunedAt, so a tighter second pass can still elide it.
		applyShakeRegions(plan.items);
		expect(compactedItem.region.kind).toBe("toolResult");
		if (compactedItem.region.kind !== "toolResult") throw new Error("expected toolResult");
		const mutated = compactedItem.region.entry.message;
		expect(mutated.role === "toolResult" ? mutated.prunedAt : "not-tool").toBeUndefined();
		expect(mutated.role === "toolResult" ? mutated.compactedAt : 0).toBeGreaterThan(0);
	});

	test("escalates to Stage 4 prose trim on tight budgets without colliding with inner fenced blocks", () => {
		const oldProseAndFence = assistantText(
			`${"Earlier long explanation sentence about legacy parser internals. ".repeat(80)}\n${fencedBlock(150)}\n${"Trailing analysis paragraph explaining why the prototype was slow. ".repeat(40)}`,
		);
		const oldTool = toolResult("bash", multilineOutput("old-tool", 80));
		const latestUser = { role: "user" as const, content: "followup query", timestamp: Date.now() };
		const latestAssistant = assistantText("Latest reply with the active options to preserve.");
		const entries = [oldProseAndFence, oldTool, latestUser, latestAssistant].map(messageEntry);

		const plan = planProgressiveShake(entries, tokenizer, cfg({ targetTokens: 250, proseMinTokens: 200 }), {
			artifactId: "art-4",
		});

		expect(plan.stageReached).toBe(4);
		expect(plan.proseCompacted + plan.proseDropped).toBeGreaterThanOrEqual(1);
		// Never collides: a text slot chosen for whole-block prose trim has no duplicate inner block item.
		const proseEntries = new Set(plan.items.filter(i => i.region.kind === "prose").map(i => i.region.entry));
		for (const item of plan.items) {
			if (item.region.kind === "block") expect(proseEntries.has(item.region.entry)).toBe(false);
		}
		// Latest user and assistant messages stay intact even at Stage 4.
		expect(plan.items.some(i => i.region.entry === entries[2] || i.region.entry === entries[3])).toBe(false);

		applyShakeRegions(plan.items);
		expect(((entries[3].message as AssistantMessage).content[0] as TextContent).text).toBe(
			"Latest reply with the active options to preserve.",
		);
	});

	test.each([
		["a token budget", cfg({ targetTokens: 100 })],
		["no token budget", cfg()],
	])("keeps the newest user message whole with %s, even far behind a long tool run", (_case, config) => {
		const pasted = (intro: string) => ({
			role: "user" as const,
			content: `${intro}\n${fencedBlock(700)}`,
			timestamp: Date.now(),
		});
		const entries = [
			pasted("An older spec:"),
			assistantText("Done."),
			pasted("Follow this spec exactly:"),
			toolResult("read", multilineOutput("first", 80)),
			toolResult("read", multilineOutput("second", 80)),
			assistantText("Half done. Shall I go on?"),
		].map(messageEntry);

		const plan = planProgressiveShake(entries, tokenizer, config);

		const changed = new Set(plan.items.map(item => item.region.entry));
		expect(changed.has(entries[2])).toBe(false);
		const ranked = collectAllShakeRegions(entries, tokenizer, config).map(region => region.entry);
		expect(ranked).not.toContain(entries[2]);
		expect(changed.has(entries[0])).toBe(true);
		expect(changed.has(entries[3])).toBe(true);
	});

	test("keeps a parent agent's text whole, older or newest, unlike peer messages, broadcasts and progress notes", () => {
		const incoming = (id: string, details: Record<string, unknown>): CustomMessageEntry => ({
			type: "custom_message",
			id,
			parentId: null,
			timestamp: new Date().toISOString(),
			customType: "irc:incoming",
			content: `<irc>\n${"Check the pump driver, and never touch valve 7. ".repeat(100)}\n</irc>`,
			display: true,
			details,
		});
		const entries = [
			messageEntry({ role: "user", content: "List the sensors.", timestamp: Date.now() }),
			incoming("older parent", { from: "Main", fromParent: true }),
			incoming("parent", { from: "Main", fromParent: true }),
			incoming("broadcast", { from: "Main", fromParent: true, broadcast: true }),
			incoming("progress", { from: "Main", fromParent: true, progress: true }),
			incoming("peer", { from: "Peer" }),
			messageEntry(assistantText("Checked.")),
		];

		const regions = collectAllShakeRegions(entries, tokenizer, cfg());

		expect(regions.map(region => [region.entry.id, region.turnIndex])).toEqual([
			["broadcast", 3],
			["progress", 3],
			["peer", 3],
		]);
	});

	test("keeps older typed messages whole while trimming long assistant text and pasted blocks", () => {
		const typed = "Never water the garden after six, and ask me before changing the pump driver. ".repeat(60);
		const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
		const entries = [
			user(typed),
			assistantText("Earlier long explanation sentence about legacy parser internals. ".repeat(80)),
			user(`${typed}\n${fencedBlock(700)}`),
			assistantText("Done."),
			user("Go on."),
			assistantText("Which part next?"),
		].map(messageEntry);

		const plan = planProgressiveShake(entries, tokenizer, cfg({ targetTokens: 100 }));

		applyShakeRegions(plan.items);
		const sent = entries.map(entry => (entry.message.role === "user" ? entry.message.content : undefined));
		expect(sent[0]).toBe(typed);
		expect(sent[2]).toBe(
			`${typed}\n[shaken ~${plan.items.find(item => item.region.kind === "block")?.region.tokens} tokens]`,
		);
		expect(plan.proseCompacted + plan.proseDropped).toBe(1);
	});

	test("drops a paste in the newest user message when the rescue preset has to unblock the session", () => {
		const entries = [
			messageEntry({ role: "user", content: `Read this:\n${fencedBlock(700)}`, timestamp: Date.now() }),
		];
		const plan = planProgressiveShake(entries, tokenizer, RESCUE_SHAKE_CONFIG);
		expect(plan.blocksDropped).toBe(1);
	});

	test("matchesShakenText accepts Stage 2 compacted fenced blocks and rejects surrounding edits", () => {
		const original = `intro line\n\`\`\`text\n${multilineOutput("fence-body", 70)}\n\`\`\`\noutro line`;
		const entries = [assistantText(original)].map(messageEntry);
		const total = tokenizer.countMessage(entries[0].message);
		const plan = planProgressiveShake(entries, tokenizer, cfg({ targetTokens: Math.floor(total * 0.5) }), {
			artifactId: "5",
		});
		expect(plan.blocksCompacted).toBe(1);
		applyShakeRegions(plan.items);
		const rewritten = ((entries[0].message as AssistantMessage).content[0] as TextContent).text;
		expect(matchesShakenText(original, rewritten)).toBe(true);
		expect(matchesShakenText(original, rewritten.replace("intro line", "tampered line"))).toBe(false);
	});

	test("matchesShakenText accepts a dropped block inside a parent agent's message and rejects edits around it", () => {
		const original = `<irc>\nFind the error:\n${fencedBlock(700)}\nThen report.\n</irc>`;
		const entry: CustomMessageEntry = {
			type: "custom_message",
			id: "parent",
			parentId: null,
			timestamp: new Date().toISOString(),
			customType: "irc:incoming",
			content: original,
			display: true,
			details: { from: "Main", fromParent: true },
		};
		const plan = planProgressiveShake([entry], tokenizer, RESCUE_SHAKE_CONFIG, { artifactId: "5" });
		applyShakeRegions(plan.items);
		const rewritten = entry.content as string;
		expect(rewritten).toMatch(/^<irc>\nFind the error:\n\[shaken ~[^\n]+\]\nThen report\.\n<\/irc>$/);
		expect(matchesShakenText(original, rewritten)).toBe(true);
		expect(matchesShakenText(original, rewritten.replace("Then report", "Then stop"))).toBe(false);
	});

	test("collapses an oversized tool input with its exchange and never rewrites call arguments", () => {
		const writeCall = createAssistantMessage([
			{
				type: "toolCall",
				id: "w1",
				name: "write",
				arguments: { path: "src/gen.ts", content: multilineOutput("generated-source", 120) },
			},
		]);
		const writeRes = toolResult("write", "Wrote src/gen.ts", { toolCallId: "w1" });
		const bashCall = createAssistantMessage([
			{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "bun test" } },
		]);
		const bashRes = toolResult("bash", multilineOutput("test-log", 80), { toolCallId: "b1" });
		const entries = [writeCall, writeRes, bashCall, bashRes].map(messageEntry);

		const plan = planProgressiveShake(entries, tokenizer, cfg(), { artifactId: "7" });
		expect(plan.items.map(item => [item.region.kind, item.level])).toEqual([
			["toolExchange", "collapse"],
			["toolResult", "elide"],
		]);
		applyShakeRegions(plan.items);

		// The model copies its own past calls, so the write keeps no placeholder to imitate:
		// an emptied call, with the harness note in its result.
		const write = writeCall.content[0];
		expect(write.type === "toolCall" && write.arguments).toEqual({});
		expect(writeRes.content).toEqual([
			{ type: "text", text: "[collapsed 1 tool call (write) — recover: local://7.log]" },
		]);
		// A small input stays verbatim even when its output is elided.
		const bash = bashCall.content[0];
		expect(bash.type === "toolCall" && bash.arguments).toEqual({ command: "bun test" });
	});

	test.each([
		["auto-shake", DEFAULT_SHAKE_CONFIG],
		["overflow rescue", RESCUE_SHAKE_CONFIG],
	])("keeps an answered ask form under a budget %s cannot meet", (_preset, preset) => {
		const html = multilineOutput("<label>option</label>", 40);
		const answer = multilineOutput("answer", 40);
		const exchange = (id: string, name: string, args: Record<string, unknown>, output: string) => [
			createAssistantMessage([{ type: "toolCall", id, name, arguments: args }]),
			toolResult(name, output, { toolCallId: id }),
		];
		const entries = [
			...exchange("ask-1", "ask", { html }, answer),
			...exchange("b-1", "bash", { command: "old" }, multilineOutput("old", 3_000)),
			...exchange("b-2", "bash", { command: "new" }, multilineOutput("new", 3_000)),
		].map(messageEntry);

		const plan = planProgressiveShake(entries, tokenizer, { ...preset, targetTokens: 1 }, { artifactId: "7" });
		applyShakeRegions(plan.items);

		expect(plan.items.length).toBeGreaterThan(0);
		const [call, result] = entries.slice(0, 2).map(entry => convertMessageToLlm(entry.message));
		expect(call?.content).toEqual([{ type: "toolCall", id: "ask-1", name: "ask", arguments: { html } }]);
		expect(result?.content).toEqual([{ type: "text", text: answer }]);
	});

	test("protectUnread spares results and messages until the next assistant message, even far over budget", () => {
		const call = createAssistantMessage([
			{ type: "toolCall", id: "search-1", name: "search", arguments: { pattern: "TODO" } },
		]);
		const useless = toolResult("search", uselessText, { toolCallId: "search-1", useless: true });
		const pasted = {
			role: "user" as const,
			content: `\`\`\`\n${"pasted log line\n".repeat(1_000)}\`\`\``,
			timestamp: Date.now(),
		};
		const entries = [call, useless, pasted].map(messageEntry);
		const config = {
			...DEFAULT_SHAKE_CONFIG,
			protectUnread: true,
			newestUserBlocks: true,
			protectTokens: 0,
			minSavings: 0,
			targetTokens: 1,
		};
		const planned = () =>
			new Set(planProgressiveShake(entries, tokenizer, config, { artifactId: "7" }).items.map(i => i.region.entry));
		expect(planned()).toEqual(new Set());

		entries.push(messageEntry(assistantText("No matches; the log shows the cause.")));
		expect(planned()).toEqual(new Set([entries[1], entries[2]]));
	});

	test("collapses low-relevance paired (toolCall, toolResult) exchanges atomically to protect high-relevance turns", () => {
		const entries: SessionMessageEntry[] = [];
		for (let i = 0; i < 12; i++) {
			const id = `c-${i}`;
			entries.push(
				messageEntry(
					createAssistantMessage([
						{ type: "toolCall", id, name: "bash", arguments: { command: `run-step-${i}` } },
					]),
				),
			);
			entries.push(messageEntry(toolResult("bash", multilineOutput(`step-${i}`, 40), { toolCallId: id })));
		}
		const all = collectAllShakeRegions(entries, tokenizer, cfg({ targetTokens: 1 }));
		// Mark exchange #0 as critical (0.99) and all others as noise (0.05).
		const scores = new Map(
			all.map(r => [
				shakeRegionKey(r),
				(r.kind === "toolResult" || r.kind === "toolExchange") && r.toolCallId === "c-0" ? 0.99 : 0.05,
			]),
		);
		const criticalTokens = tokenizer.countMessage(entries[0].message) + tokenizer.countMessage(entries[1].message);
		// Headroom for the critical turn plus the stub pairs a collapse leaves
		// behind: the emptied `toolCall` and the one-line note in its result. Below
		// this the plan cannot reach the target without eating the critical turn,
		// which is exactly what the pricing fix prevents.
		const targetTokens = criticalTokens + 200;
		const plan = planProgressiveShake(entries, tokenizer, cfg({ targetTokens }), { scores, artifactId: "8" });

		expect(plan.items.some(i => i.region.kind === "toolExchange" && i.level === "collapse")).toBe(true);
		// Critical turn #0 stays 100% untouched.
		expect(plan.items.some(i => i.region.entry === entries[1])).toBe(false);

		applyShakeRegions(plan.items);
		// Every collapsed exchange becomes a stub pair: the toolCall block stays
		// (arguments elided), the tool result carries the note in harness voice,
		// and no `[collapsed ...]` text lands in the assistant message (#22412).
		const collapsedItems = plan.items.filter(i => i.region.kind === "toolExchange");
		expect(collapsedItems.length).toBeGreaterThan(0);
		for (const item of collapsedItems) {
			const region = item.region;
			if (region.kind !== "toolExchange") continue;
			const tr = region.entry.message as ToolResultMessage;
			const llm = convertMessageToLlm(tr);
			expect(llm).toBeDefined();
			expect(tr.collapsedStub).toBe(true);
			const trText = (tr.content.find(b => b.type === "text") as TextContent | undefined)?.text ?? "";
			expect(trText).toContain(`[collapsed 1 tool call (${region.toolName})`);
			const asst = region.assistantEntry.message as AssistantMessage;
			const callBlock = asst.content.find(b => b.type === "toolCall" && b.id === region.toolCallId);
			expect(callBlock).toBeDefined();
			if (callBlock?.type === "toolCall") {
				expect(Object.keys(callBlock.arguments)).toHaveLength(0);
			}
			expect(asst.content.some(b => b.type === "text" && b.text.includes("[collapsed "))).toBe(false);
		}

		// The stub pair survives the collapse, so the plan must still fit the budget
		// it was priced against. One collapse's survivor cost is the tolerance:
		// the planner prices a call at an estimate (`+14` on top of the rendered
		// arguments), not at the provider's count of the real block.
		let measured = 0;
		for (const entry of entries) measured += tokenizer.countMessage(entry.message);
		expect(measured).toBeLessThanOrEqual(targetTokens + 30);
		expect(plan.tokensAfter).toBeLessThanOrEqual(targetTokens);

		// A second pass must treat the stubs as already collapsed instead of
		// re-collapsing them for phantom savings: none of the pairs collapsed above
		// may come back as a candidate.
		const collapsedIds = new Set(collapsedItems.map(i => (i.region as { toolCallId: string }).toolCallId));
		const secondPass = collectAllShakeRegions(entries, tokenizer, cfg({ targetTokens: 1 }));
		const reappeared = secondPass.filter(
			region => region.kind === "toolExchange" && collapsedIds.has(region.toolCallId),
		);
		expect(reappeared).toHaveLength(0);
	});
});
