import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { scheduler } from "node:timers/promises";
import { clearCustomApis, registerCustomApi } from "@oh-my-pi/pi-ai/api-registry";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockContent, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	ModelSpec,
	ThinkingContent,
	ToolCall,
} from "@oh-my-pi/pi-ai/types";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { wrapLeakedThinkingStream } from "@oh-my-pi/pi-ai/utils/leaked-thinking-stream";
import {
	GEMINI_HEADER_RUNAWAY_THRESHOLD,
	GeminiHeaderRunDetector,
	isReasoningSummaryHeader,
	loopGuardLevel,
	THINKING_LOOP_ERROR_MARKER,
	ThinkingLoopDetector,
	withThinkingLoopGuard,
} from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { isRetryableError } from "@oh-my-pi/pi-utils";
import { sseResponse } from "./helpers/tai12";

function context(): Context {
	return { systemPrompt: [], messages: [{ role: "user", content: "go", timestamp: 0 }] };
}

async function collect(events: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
	const out: AssistantMessageEvent[] = [];
	for await (const event of events) out.push(event);
	return out;
}

/** `items` rotated left by `shift`: reordered vocabulary with zero novelty and low trigram overlap. */
const rotate = <T>(items: T[], shift: number) => [
	...items.slice(shift % items.length),
	...items.slice(0, shift % items.length),
];

/** A degenerate near-duplicate reasoning loop with cosmetic wording drift (the gemini-3.5-flash shape). */
function nearDuplicateLoop(paragraphs: number): string {
	const variants = [
		"I am now verifying the test module to guarantee there are no compile errors and the code is completely safe.",
		"I am now verifying the test module once more to ensure there are no compile errors and the code stays completely safe.",
		"I am now re-verifying the test module to confirm there are no compile errors and the code remains completely safe.",
	];
	return Array.from({ length: paragraphs }, (_, i) => `**Confirming Safety ${i}**\n\n${variants[i % 3]}`).join(
		"\n\n\n",
	);
}
/** Seven separated duplicates leave the cluster-completing eighth unterminated in the buffer. */
const UNTERMINATED_LOOP = `${nearDuplicateLoop(7)}\n\n\nI am now verifying the test module to guarantee there are no compile errors and the code is completely safe.`;

/** The exact 311-character cycle observed from Kiro gpt-5-6-sol, repeated 58 times before abort. */
const OBSERVED_KIRO_CYCLE =
	"% shipped. 100% delivered. 100% verified. 100% validated. 100% approved. 100% accepted. 100% merged. 100% deployed. 100% live. 100% operational. 100% successful. 100% excellent. 100% perfect. 100% final. 100% absolute. 100% total. 100% whole. 100% full. 100% entire. 100% complete. 100% done. 100% finished. 100";
const KIRO_RUNAWAY = `Healthy lead sentence. ${OBSERVED_KIRO_CYCLE.repeat(6)}`;

/** Real reasoning prose from issue #13679 ahead of its punctuation run, so the suffix check sees a live tail. */
const PUNCTUATION_RUN_PREFIX =
	"10s: 1684 = both directions: uplink ~?? + downlink ~?? mixed ✓✓✓ — 10s downlink+uplink: 168/s ✓ consistent with 65+10 = 75/s + BAR storm to .68??";

/** Genuinely distinct reasoning paragraphs — must never trip the detector. */
const DISTINCT_REASONING = [
	"First I read the agent loop to understand how the stream wrapper commits the final assistant message.",
	"Next I traced the retry classifier to see which error shapes are treated as transient by the session.",
	"The Vertex transport needs ADC, so its credential path differs from the OpenRouter completions route entirely.",
	"I should add a regression covering the empty-content terminal so the auto-retry gate stays satisfied later.",
	"The tokenizer counts code points, which matters for the wide-emoji case in the truncation helper above here.",
	"Compaction journals are per-request, so they never persist into the on-disk session transcript at all ever.",
	"The mock provider emits one delta per block, so streaming nuances need a direct detector unit test instead.",
	"Finally I will run the focused package suite and the type checker before touching the changelog entries now.",
	"Telemetry spans wrap each provider call, so failing one must still close its span in the catch branch too.",
	"A device default of CPU keeps the tiny model worker from crashing Bun on teardown across every platform now.",
].join("\n\n\n");

/** Stream `text` through a fresh detector in `step`-char deltas, then flush; returns the first loop reason. */
function feed(text: string, step = 17): string | null {
	const detector = new ThinkingLoopDetector();
	let detail: string | null = null;
	for (let i = 0; i < text.length && !detail; i += step) detail = detector.push(text.slice(i, i + step));
	return detail ?? detector.flush();
}

/** What a fresh detector keeps of `text` when it reports a loop: everything before the loop began. */
function progressBefore(text: string): string {
	const detector = new ThinkingLoopDetector();
	let detail: string | null = null;
	for (let i = 0; i < text.length && !detail; i += 17) detail = detector.push(text.slice(i, i + 17));
	if (!(detail ?? detector.flush())) throw new Error("expected a loop");
	return text.slice(0, detector.loopStart).trimEnd();
}

/** The reported summarizer loop: bold-titled thoughts reshuffling the same motivational filler. Trigrams
 *  never match; only recycled vocabulary shows the stall, and the titles must be stripped to see it. */
function progressLexiconLoop(): string {
	const paras: [string, string][] = [
		[
			"Commencing Forward Movement",
			"I'm now moving forward, proceeding with the task. I'm focusing my attention on moving ahead, and executing. I am not dwelling, but taking action and moving onward. My focus is on doing what needs to be done.",
		],
		[
			"Accelerating Execution Rhythm",
			"I'm now in a state of rapid execution, focused entirely on maintaining this rapid momentum. I'm channeling the energy to keep going, and am focused on executing this task.",
		],
		[
			"Maintaining Momentum",
			"I'm completely locked in, and focused on proceeding. I'm relentlessly pushing forward, dedicated to this task. I'm maintaining momentum, and ensuring continued rapid execution. I'm just doing it, pushing ahead and proceeding!",
		],
		[
			"Executing Task Forward",
			"I'm completely dedicated to pushing forward with this task, focused only on proceeding. I'm relentless in my focus, and driven to just do it. I am focused on the task, and just proceeding with it!",
		],
		[
			"Continuing Forward Progress",
			"I'm focused on moving this forward, and just doing it! I am relentless and driven, dedicated to doing what needs to be done. I'm proceeding, and just executing what is needed to advance. I'm moving forward now, focused on just doing it, and proceeding.",
		],
		[
			"Sustaining Task Focus",
			"I'm laser-focused on moving ahead; dedicated and driven, I am just relentlessly pushing forward. I'm maintaining momentum, and ensuring continued rapid execution, and am proceeding.",
		],
		[
			"Continuing Forward Task",
			"I'm focused on just doing it, pushing ahead relentlessly. Proceeding forward with singular focus, dedicated to execution. I'm maintaining momentum, committed to continued forward progress!",
		],
		[
			"Persevering Forward Action",
			"I'm focused entirely on moving ahead now, and just doing the task. I'm relentless in my focus, just pushing forward and proceeding. I am dedicated to executing what needs to be done. I'm moving forward, focused only on proceeding. I'm not stopping!",
		],
		[
			"Advancing Through Task",
			"I'm focused on the task at hand and dedicated to seeing it through. I'm proceeding relentlessly, and am completely dedicated to maintaining this forward momentum. I am now just doing it, pushing ahead with singular focus and just proceeding.",
		],
		[
			"Executing Task Again",
			"I'm focused on moving this forward, I'm dedicated to the task. I am relentless in my focus, and driven to just do it. I am focused on the task, and am just proceeding with it! I am just doing it, pushing ahead, and proceeding!",
		],
		[
			"Commencing Further Action",
			"I'm now fully engaged, and focused on proceeding. I'm relentless in my focus, and driven to just do it. I am focused on the task, and just proceeding with it! I am just doing it, pushing ahead, and proceeding!",
		],
		[
			"Initiating Focused Execution",
			"I'm now fully immersed in the process, relentlessly focused on proceeding with the task. The plan is to continue this trajectory and to just execute! I am now just doing it, pushing ahead, and proceeding! This is not stopping!",
		],
	];
	return paras.map(([title, body]) => `**${title}**\n\n${body}`).join("\n\n\n");
}

/** A stall fixated on ONE unchanging path: a repeated anchor is never NEW, so the stall run is not reset. */
function fixedAnchorStall(paragraphs: number): string {
	const lex =
		"just doing it proceeding pushing ahead forward focused keeping momentum relentless dedicated driven moving executing onward staying locked committed grinding".split(
			" ",
		);
	return Array.from(
		{ length: paragraphs },
		(_, i) => `Working src/memory.rs ${rotate(lex, i).join(" ")} src/memory.rs and again.`,
	).join("\n\n\n");
}

/** A tight near-verbatim paragraph loop (high trigram overlap). */
const tightDuplicateLoop = (paragraphs: number) =>
	Array.from(
		{ length: paragraphs },
		(_, i) =>
			`Confirming the change is safe and the whole suite is green; pass number ${i} of the final review sweep.`,
	).join("\n\n\n");

/** Focused single-FILE debugging: the same path every paragraph, each with a genuinely new observation. */
const FOCUSED_SINGLE_FILE = [
	"Reading src/memory.rs I see the AsRawFd import was dropped during the last edit near the top of the file.",
	"The mmap call in src/memory.rs passes MAP_PRIVATE, so the page cache stays per process rather than shared.",
	"Down in src/memory.rs the unmap path forgets to check the length argument before calling munmap on it.",
	"A second look at src/memory.rs shows the guard page is allocated but never released on the error branch.",
	"The fault handler referenced from src/memory.rs assumes a tiny page, which breaks on the larger Apple platform.",
	"Tracing ownership through src/memory.rs reveals the Arc is cloned twice but only dropped once on shutdown.",
	"The harness around src/memory.rs maps a zero length region, which the freshly added assertion now rejects.",
	"Finally src/memory.rs needs the volatile read restored or the optimiser elides the probe under release builds.",
].join("\n\n\n");

/** Anchor-free single-topic deliberation: no identifiers, but each sentence advances (novelty gate alone). */
const ANCHOR_FREE_DELIBERATION = [
	"First I think about how the retry path should behave when the model returns nothing useful at all.",
	"The summariser tends to repeat encouragement instead of describing any concrete next move it will take.",
	"A genuine plan keeps introducing fresh nouns because each paragraph advances toward a different sub goal.",
	"When the writer is stuck it recycles the same handful of motivational words over and over without progress.",
	"Distinguishing the two cases matters because discarding good reasoning would waste an entire sampled turn.",
	"The novelty measure should stay high whenever the author keeps naming new ideas rather than rephrasing one.",
	"Conversely a stall shows up as many paragraphs that together introduce almost no words the reader had seen.",
	"I want the guard to remain quiet during long but legitimate deliberation about a single hard design issue.",
	"Finally the threshold has to leave a wide margin so ordinary focused thinking never trips the detector ever.",
].join("\n\n\n");

/** Issue #20096: advancing Chinese reasoning whose paragraphs reshuffle the same Latin tool/metric names. */
function cjkPlanWithRecurringLatin(): string {
	const vocab = "tool_a tool_b campaign spend impressions clicks dashboard ctr roi budget".split(" ");
	const steps = [
		"首先确认用户要的是哪个广告账户，以及统计周期是最近七天还是自然月，这决定了查询参数怎么填。",
		"接着检查返回的字段里有没有缺失值，如果某天没有投放，需要补零而不是直接跳过，否则折线图会断开。",
		"然后按渠道分组汇总花费，计算每个渠道的点击率和千次展示成本，并把结果按花费从高到低排序。",
		"第四步是设计面板布局：顶部放核心指标卡片，中间放趋势折线图，底部放渠道明细表格，方便老板快速浏览。",
		"颜色方面，花费用橙色，点击用蓝色，转化用绿色，保持和公司品牌规范一致，避免红绿色盲用户看不清。",
		"另外要考虑时区问题，接口返回的是协调世界时，而用户在北京，需要统一换算成东八区再按天切分。",
		"如果某个活动在周期中途被暂停，表格里应该标注状态，并在备注列说明暂停原因，免得被误读为数据异常。",
		"写入之前先做一次小规模试跑，只写一个面板验证格式正确，确认无误后再批量创建剩余的六个面板。",
		"最后整理一段中文说明，告诉用户每个指标的口径、数据刷新频率，以及遇到空数据时应该联系谁处理。",
		"还要设置每天早上八点自动刷新，并在刷新失败时给负责人发送提醒消息，保证看板数据始终是最新的。",
	];
	return steps
		.map(
			(step, i) =>
				`${step}${rotate(vocab, i)
					.map(word => `${word} 的`)
					.join("")}`,
		)
		.join("\n\n");
}

/** A Chinese progress-lexicon stall: reordered filler clauses naming nothing concrete. */
function cjkFillerLoop(paragraphs: number): string {
	const clauses =
		"我现在继续推进这个任务 保持专注并且全力执行 确保一切都正确无误 不再犹豫而是马上行动 持续保持当前的节奏 坚定地朝着目标前进".split(
			" ",
		);
	return Array.from({ length: paragraphs }, (_, i) => `${rotate(clauses, i).join("，")}。`).join("\n\n");
}

/** Per-file refactor assignments: heavy boilerplate, but a NEW file + symbol anchor every segment. */
function perFileTemplates(): string {
	const targets =
		"approval-mode:AgentSession gh:TempDir todo:renderResult hook-editor:requestRender mcp-client:McpSession lsp-pool:LspWorker dap-session:DapBridge stats-sync:SyncWorker"
			.split(" ")
			.map(pair => pair.split(":"));
	return targets
		.map(
			([name, sym], i) =>
				`${i + 1}. Subagent Refactor${i}:\n  - target: packages/coding-agent/test/${name}.test.ts\n  - assignment: Replace the ReturnType annotation in packages/coding-agent/test/${name}.test.ts with the explicit type ${sym}. Verify where ${sym} is imported from, then run biome check write unsafe on the file.`,
		)
		.join("\n\n");
}

/** A VRML scene drafted inside reasoning (gemini-3.8-flash): blocks share one keyword skeleton, differ only
 *  in numeric literals, and the fence stays unclosed when the summary ends. */
function vrmlDraft(parts: number): string {
	const blocks = Array.from(
		{ length: parts },
		(_, i) =>
			`    Transform {\n      translation ${(i * 0.05).toFixed(2)} 0.1 ${(i % 2 ? -0.2 : 0.2).toFixed(1)}\n      children [\n        Shape {\n          appearance Appearance {\n            material Material {\n              diffuseColor 0.${i % 10} 0.${(i + 3) % 10} 0.${(i + 6) % 10}\n            }\n          }\n          geometry Sphere {\n            radius 0.0${(i % 9) + 1}\n          }\n        }\n      ]\n    },`,
	);
	return `\`\`\`wrl\n#VRML V2.0 utf8\nTransform {\n  children [\n${blocks.join("\n")}\n\n`;
}

const caseUrl = (id: number) => `https://example.com/#/CaseEdit?fs_id=${id}`;
/** Issue #11129's final answer: a markdown table and a one-line JSON array of same-shape rows. */
function tableAndJsonAnswer(n: number): string {
	const ids = Array.from({ length: n }, (_, i) => 35350 + i);
	const rows = ids.map((id, i) => `| ${id} | case ${i + 1} | ${caseUrl(id)} |`);
	const items = ids.map(
		(id, i) => `{"case_id": ${id}, "case_name": "case ${i + 1}", "case_url": "${caseUrl(id)}", "case_sheet": 0}`,
	);
	return `| case_id | case_name | case_url |\n| --- | --- | --- |\n${rows.join("\n")}\n\n[TA_CASES]#{"cases": [${items.join(", ")}]}`;
}
/** One-line JSON records sharing a `valueChars`-long description; only the digits differ. */
function jsonRecords(records: number, valueChars: number, extra = ""): string[] {
	const base =
		"Open the login page, enter the test account credentials, confirm the dashboard renders the case list, and verify every widget reports data. ";
	return Array.from({ length: records }, (_, i) => {
		const description = `Case ${i} ${base.repeat(Math.ceil(valueChars / base.length))}`.slice(0, valueChars);
		return `{"case_id": ${35350 + i}, "case_name": "case ${i + 1}", "description": "${description}"${extra}, "case_sheet": 0}`;
	});
}
const casesArray = (items: string[]) => `[TA_CASES]#{"cases": [${items.join(", ")}]}`;
/** `count` lines produced by `line(i)`, joined by `separator`. */
const lines = (count: number, line: (i: number) => string, separator = "\n") =>
	Array.from({ length: count }, (_, i) => line(i)).join(separator);

describe("ThinkingLoopDetector", () => {
	const NEAR = "near-identical segments";
	const STALL = "low-information";
	const CYCLE = "back-to-back";
	const status = "Still writing the Tern page helper...\n\n";
	const statusLead = "The helper goes in `tools/browser/tern/user-page.ts` beside the dock code.\n\n";
	test("cuts an exact cycle where the repetition began", () => {
		expect(progressBefore(KIRO_RUNAWAY)).toBe("Healthy lead sentence.");
	});

	test("cuts a near-duplicate cluster before its first paragraph", () => {
		expect(progressBefore(`${DISTINCT_REASONING}\n\n\n${tightDuplicateLoop(12)}`)).toBe(DISTINCT_REASONING);
	});

	test("cuts a low-information run at the title of its first recycled thought", () => {
		// The first looping thought still brought new wording; the run starts at the second one.
		expect(progressBefore(`${DISTINCT_REASONING}\n\n\n${nearDuplicateLoop(12)}`)).toBe(
			`${DISTINCT_REASONING}\n\n\n${nearDuplicateLoop(1)}`,
		);
	});

	test.each<[string, string, number, string | null]>([
		// Loops
		["a tight near-duplicate paragraph loop (trigram path)", tightDuplicateLoop(12), 17, NEAR],
		["a reworded progress-lexicon stall with varied bold titles", progressLexiconLoop(), 17, STALL],
		["a sustained stall fixated on one unchanging reference", fixedAnchorStall(12), 17, STALL],
		["verbatim back-to-back repetition", "🌊 ".repeat(120), 1000, CYCLE],
		["a reshuffled CJK filler loop", cjkFillerLoop(12), 17, "segments"],
		// Issue #13679: punctuation/dingbat runs have no letter or emoji; replayed in the reporter's 4-char deltas.
		["a punctuation-only runaway", `${PUNCTUATION_RUN_PREFIX}${"?!".repeat(2000)}`, 4, CYCLE],
		["a long dingbat-only runaway", `${PUNCTUATION_RUN_PREFIX}${"✓".repeat(2000)}`, 4, CYCLE],
		["a space-separated punctuation runaway", `${PUNCTUATION_RUN_PREFIX}${"?! ".repeat(800)}`, 4, CYCLE],
		// Whole-line status repetition still trips once it covers the long-cycle floor.
		["a status line repeated past the long-cycle floor", `${statusLead}${status.repeat(40)}`, 9, CYCLE],
		// Structured-content exemptions must not swallow reasoning.
		[
			"a reasoning loop with one shell pipe per line",
			lines(
				80,
				i =>
					`Attempt ${i}: I will run cat report.log | grep ${i % 2 ? "again" : "once more"} and check the result before I decide.`,
			),
			20,
			NEAR,
		],
		[
			"a reasoning loop naming a union type",
			lines(
				80,
				i =>
					`Attempt ${i}: the result is a ChartOptions | TableOptions | null union, so I will narrow it again before the next call.`,
			),
			20,
			NEAR,
		],
		[
			"a reasoning loop of shell pipelines",
			lines(
				80,
				i => `Attempt ${i}: I will run cat report.log | grep case | wc -l and compare the count before I decide.`,
			),
			20,
			NEAR,
		],
		// Rows must reach 60% of a segment's non-blank lines.
		[
			"a loop where half the lines are table rows",
			lines(
				40,
				i => `| ${35350 + i} | case ${i + 1} | Verify the login page |\nI will check this row again, then move on.`,
				"\n\n",
			),
			20,
			NEAR,
		],
		// Four JSON fields are about a quarter of each segment, under the half-of-segment rule.
		[
			"prose quoting a JSON object",
			lines(
				40,
				i =>
					`Attempt ${i}: the reply was {"id": ${i}, "ok": true, "retries": 0, "cached": false}, so I will check the cache again before the next call.`,
				"\n\n",
			),
			20,
			NEAR,
		],
		// A record needs two fields; the trailing word keeps the line out of the code-line strip.
		[
			"a loop of single-field JSON objects",
			lines(
				40,
				i => `{"note": "I will check the cache again before the next call, then verify result ${i}."} done`,
				"\n\n",
			),
			20,
			NEAR,
		],
		[
			"bulleted same-shape items",
			lines(70, i => `- Case ${i + 1}: Verify the login page loads and shows the dashboard for user ${35350 + i}`),
			20,
			NEAR,
		],
		[
			"numbered same-shape items",
			lines(100, i => `${i + 1}. Verify the login page loads and shows the dashboard for user ${35350 + i}`),
			20,
			NEAR,
		],
		// Backticks and commas lower the prose share, but it is still reasoning.
		[
			"a drifting loop dense with inline code",
			lines(
				40,
				i =>
					`Attempt ${i}: I will call \`read\` on \`src/a/b.ts\`, then \`grep\` for \`foo\` in \`src/\`, then \`edit\` \`src/c/d.ts\`: the \`foo\` helper ${i % 2 ? "again" : "once more"} needs checking, so \`bun test\` follows.`,
				"\n\n",
			),
			20,
			NEAR,
		],
		// The exact suffix-cycle path does not bypass structured content.
		["an exact cycle of identical table rows", lines(40, () => `| 35350 | case 1 | ${caseUrl(35350)} |`), 7, CYCLE],
		// Without paragraph breaks the loop arrives as forced chunks; the index avoids exact repeats.
		[
			"a wall-of-text prose loop with no blank lines",
			lines(
				60,
				i =>
					`Attempt ${i}: I am now verifying the test module ${i % 2 ? "again" : "once more"} to guarantee there are no compile errors.`,
				" ",
			),
			17,
			NEAR,
		],
		// Healthy output
		["genuinely distinct reasoning", DISTINCT_REASONING, 23, null],
		["distinct per-file assignment templates", perFileTemplates(), 37, null],
		["focused single-file debugging that keeps advancing", FOCUSED_SINGLE_FILE, 23, null],
		["anchor-free single-topic deliberation", ANCHOR_FREE_DELIBERATION, 23, null],
		["advancing CJK reasoning whose Latin identifiers recur (#20096)", cjkPlanWithRecurringLatin(), 17, null],
		// Digit-and-whitespace units are never loops, even past the punctuation floor.
		["a zero-page hexdump", "00 ".repeat(200), 1000, null],
		["zero-padded literals", `0x${"0".repeat(1100)}`, 2000, null],
		["structurally repetitive code differing only in literals", vrmlDraft(24), 97, null],
		// Claude's summarized thinking restated one status line while hidden reasoning ran.
		["a summarizer repeating one status line", `${statusLead}${status.repeat(20)}`, 9, null],
		["short requested repetitive text", "🌊 ".repeat(26), 1000, null],
		["a punctuation run below the 1024-char floor", `${PUNCTUATION_RUN_PREFIX}${"?!".repeat(400)}`, 1000, null],
		["whitespace-heavy separators", `${PUNCTUATION_RUN_PREFIX}${"  ".repeat(2000)}`, 5000, null],
		// Issue #11129: answer content whose rows differ only in numeric ids.
		["a markdown table followed by a JSON array", tableAndJsonAnswer(33), 20, null],
		[
			"a long markdown table with prose cells",
			`| case_id | status | note |\n| --- | --- | --- |\n${lines(150, i => `| ${35350 + i} | Verify the login page loads | Pass |`)}`,
			20,
			null,
		],
		[
			"a long table with a caption every tenth row (above the 60% share)",
			`| case_id | case_name | case_url |\n| --- | --- | --- |\n${lines(150, i => `| ${35350 + i} | case ${i + 1} | ${caseUrl(35350 + i)} |${i % 10 === 9 ? `\nBatch ${i / 10 + 1} of 15 is done.` : ""}`)}`,
			20,
			null,
		],
		[
			"a one-line JSON array of same-shape records",
			casesArray(
				lines(
					100,
					i =>
						`{"case_id": ${35350 + i}, "case_name": "case ${i + 1}", "case_url": "${caseUrl(35350 + i)}", "case_sheet": 0}`,
				).split("\n"),
			),
			20,
			null,
		],
		// Values spanning chunk boundaries must stay masked, including a chunk starting at a value's opening quote.
		["JSON records carrying 250-char values", casesArray(jsonRecords(60, 250)), 20, null],
		["100 JSON records with 550-char values", casesArray(jsonRecords(100, 550)), 20, null],
		[
			"JSON records with array-valued fields",
			casesArray(jsonRecords(100, 10, ', "steps": [1, 2, 3], "tags": ["auth", "login"]')),
			20,
			null,
		],
		["JSON records one per line", jsonRecords(150, 60).join("\n"), 20, null],
	])("%s", (_name, text, step, expected) => {
		const detail = feed(text, step);
		if (expected === null) expect(detail).toBeNull();
		else expect(detail).toContain(expected);
	});

	test("flush() catches a final unterminated duplicate paragraph", () => {
		const detector = new ThinkingLoopDetector();
		expect(detector.push(UNTERMINATED_LOOP)).toBeNull();
		expect(detector.flush()).toContain(NEAR);
	});

	test("judges a prose loop after an unclosed code draft as if the code were absent", () => {
		// Gemini thought summaries often end inside an open fence; later prose must stay guarded.
		const detail = feed(nearDuplicateLoop(12));
		expect(detail).not.toBeNull();
		expect(feed(`${vrmlDraft(8)}${nearDuplicateLoop(12)}`)).toBe(detail);
	});
});

/** Model shell carrying the structured identity the guard reads. */
const identityModel = (api: string, provider: string, id: string) =>
	({ api, provider, id, identity: classifyModel(provider, id) }) as unknown as Model<Api>;

function expectLoopError(result: AssistantMessage, retryable = true): void {
	expect(result.stopReason).toBe("error");
	expect(result.content).toEqual([]);
	expect(result.errorMessage).toContain(THINKING_LOOP_ERROR_MARKER);
	expect(AIError.is(result.errorId, AIError.Flag.ThinkingLoop)).toBe(true);
	if (!retryable) return;
	// Empty content + transient phrasing is what makes the turn auto-retry.
	expect(result.errorMessage).toContain("stream stall");
	expect(isRetryableError(new Error(result.errorMessage))).toBe(true);
}

/** Chat Completions SSE fetch streaming `text` in 23-char deltas. */
const completionsTextFetch = (text: string) => async () => {
	const chunk = (delta: unknown, finish_reason?: string) => ({
		id: "cycle",
		object: "chat.completion.chunk",
		created: 0,
		model: "test",
		choices: [{ index: 0, delta, ...(finish_reason ? { finish_reason } : {}) }],
	});
	const deltas = Array.from({ length: Math.ceil(text.length / 23) }, (_, i) =>
		chunk({ content: text.slice(i * 23, i * 23 + 23) }),
	);
	return sseResponse([...deltas, chunk({}, "stop"), "[DONE]"]);
};

describe("thinking-loop guard (stream wrapper)", () => {
	beforeEach(() => registerMockApi());
	afterEach(() => clearCustomApis());

	const looping: MockContent[] = [{ type: "thinking", thinking: nearDuplicateLoop(12) }];
	const gemini = { provider: "openrouter", id: "google/gemini-3.5-flash" };

	test.each<[string, { provider: string; id: string }, MockContent[], "loop" | "thinking" | "text"]>([
		["continues past a Gemini loop", gemini, looping, "loop"],
		["continues past a Grok 4.6 loop", { provider: "xai", id: "grok-4-6" }, looping, "loop"],
		[
			"continues past a Muse Ember 1.1 visible-text loop",
			{ provider: "opencode-go", id: "muse-ember-1.1-free" },
			[nearDuplicateLoop(12)],
			"loop",
		],
		[
			"lets a healthy Muse Ember 1.1 turn answer",
			{ provider: "opencode-go", id: "muse-ember-1.1-free" },
			[DISTINCT_REASONING],
			"text",
		],
		[
			"continues past the observed long-cycle Kiro text runaway",
			{ provider: "kiro", id: "gpt-5-6-sol" },
			[KIRO_RUNAWAY],
			"loop",
		],
		// Trips the exact cycle at the default level, but Claude is never guarded.
		[
			"passes a Claude stream with an exact cycle through",
			{ provider: "anthropic", id: "claude-opus-5-5" },
			[{ type: "thinking", thinking: "🌊 ".repeat(120) }],
			"thinking",
		],
		["passes a looping non-gemini model through", { provider: "openai", id: "gpt-5.5" }, looping, "thinking"],
		[
			"lets a healthy gemini turn reason then answer",
			gemini,
			[{ type: "thinking", thinking: DISTINCT_REASONING }, "Here is the final answer."],
			"text",
		],
		// A loop re-emitted as cumulative reasoning after visible text must not hijack the turn (armed latch).
		[
			"does not retry once a loop re-emerges after visible answer text",
			gemini,
			[{ type: "thinking", thinking: DISTINCT_REASONING }, "Here is the final answer.", ...looping],
			"text",
		],
	])("%s", async (_name, spec, content, outcome) => {
		const mockModel = createMockModel(spec);
		mockModel.push({ content });
		mockModel.push({ content: ["Recovered."] });
		const result = await stream(mockModel.model, context()).result();
		expect(result.stopReason).toBe("stop");
		if (outcome === "loop") {
			expect(mockModel.calls).toHaveLength(2);
			expect(result.content.at(-1)).toEqual({ type: "text", text: "Recovered." });
		} else {
			expect(mockModel.calls).toHaveLength(1);
			expect(result.content.some(block => block.type === outcome)).toBe(true);
		}
	});

	test("continues a streamSimple turn from the reasoning before the loop on the same prefix and options", async () => {
		const mockModel = createMockModel(gemini);
		mockModel.push({
			content: [{ type: "thinking", thinking: `${DISTINCT_REASONING}\n\n\n${tightDuplicateLoop(12)}` }],
		});
		mockModel.push({ content: ["Recovered."] });
		const events = await collect(streamSimple(mockModel.model, context(), { reasoning: Effort.High }));
		const kept: ThinkingContent = { type: "thinking", thinking: DISTINCT_REASONING };

		const terminal = events.at(-1);
		if (terminal?.type !== "done") throw new Error("expected a completed turn");
		expect(terminal.message.content).toEqual([kept, { type: "text", text: "Recovered." }]);
		// The continuation restarts the message with the kept reasoning and streams its blocks behind it.
		const restart = events.filter(event => event.type === "start")[1];
		expect(restart?.type === "start" && restart.partial.content).toEqual([kept]);
		expect(events.find(event => event.type === "text_delta")?.contentIndex).toBe(1);

		const [original, continuation] = mockModel.calls;
		// Same options and an append-only context keep the provider's prompt cache warm.
		expect(continuation.options).toMatchObject({ reasoning: Effort.High, sessionId: original.options?.sessionId });
		expect(continuation.options?.disableReasoning).toBeUndefined();
		expect(continuation.context.messages.slice(0, -2)).toEqual(original.context.messages);
		expect(continuation.context.messages.slice(-2)).toMatchObject([
			{ role: "assistant", content: [{ type: "text", text: DISTINCT_REASONING }] },
			{ role: "user", attribution: "agent", content: expect.stringContaining("thinking_loop_detected") },
		]);
	});

	test("fails closed when the continuation loops too, committing neither attempt", async () => {
		const mockModel = createMockModel(gemini);
		mockModel.push({ content: looping });
		mockModel.push({ content: looping });
		const events = await collect(streamSimple(mockModel.model, context()));
		const terminal = events.at(-1);
		expect(mockModel.calls).toHaveLength(2);
		// A prefix can stream before detection, but the terminal carries no replayable content or completion.
		expect(events.some(event => event.type === "thinking_end" || event.type === "done")).toBe(false);
		if (terminal?.type !== "error") throw new Error("expected loop error terminal");
		expectLoopError(terminal.error);
	});

	test.each([
		{ thinking: progressLexiconLoop(), exactOnly: false, outcome: "low-information" },
		{ thinking: progressLexiconLoop(), exactOnly: true, outcome: null },
		{ thinking: KIRO_RUNAWAY, exactOnly: true, outcome: "back-to-back" },
	])(
		"keeps exact cycles guarded when semantic scanning is disabled ($outcome)",
		async ({ thinking, exactOnly, outcome }) => {
			const mockModel = createMockModel(gemini);
			// A looping turn's continuation gets the same reply, so the stream fails closed with the loop's shape.
			for (let i = 0; i < 2; i++) mockModel.push({ content: [{ type: "thinking", thinking }, "Final answer."] });
			const terminal = (await collect(streamSimple(mockModel.model, context(), { loopGuard: { exactOnly } }))).at(
				-1,
			);
			if (outcome) {
				if (terminal?.type !== "error") throw new Error("expected loop error terminal");
				expect(terminal.error.errorMessage).toContain(outcome);
			} else {
				if (terminal?.type !== "done") throw new Error("expected completed answer");
				expect(terminal.message.content).toContainEqual({ type: "text", text: "Final answer." });
			}
		},
	);

	test("detects the Kiro cycle across token-sized synthetic-provider deltas", async () => {
		const model = buildModel({
			api: "openai-completions",
			provider: "synthetic",
			id: "gpt-5-6-sol",
			name: "GPT 5.6 Sol",
			baseUrl: "https://unused.example.com",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 32_768,
		});
		const events = await collect(
			streamSimple(model, context(), { apiKey: "test", fetch: completionsTextFetch(KIRO_RUNAWAY) }),
		);
		const terminal = events.at(-1);
		expect(events.some(event => event.type === "text_delta")).toBe(true);
		if (terminal?.type !== "error") throw new Error("expected loop error terminal");
		expect(terminal.error.content).toEqual([]);
		expect(AIError.is(terminal.error.errorId, AIError.Flag.ThinkingLoop)).toBe(true);
	});
});

describe("withThinkingLoopGuard event sequences", () => {
	const partial = { role: "assistant", content: [], stopReason: "stop" } as unknown as AssistantMessage;
	const grok = identityModel("openai-responses", "xai-oauth", "grok-4.6");
	const deepseek = identityModel("openai-completions", "deepseek", "deepseek-reasoner");
	const thinking = (index: number, delta: string): AssistantMessageEvent[] => [
		{ type: "thinking_start", contentIndex: index, partial },
		{ type: "thinking_delta", contentIndex: index, delta, partial },
		{ type: "thinking_end", contentIndex: index, content: "", partial },
	];
	const loop = nearDuplicateLoop(12);
	const toolStart = (index: number): AssistantMessageEvent => ({
		type: "toolcall_start",
		contentIndex: index,
		partial,
	});
	const textStart = (index: number): AssistantMessageEvent => ({ type: "text_start", contentIndex: index, partial });
	const textDelta = (index: number, delta: string): AssistantMessageEvent => ({
		type: "text_delta",
		contentIndex: index,
		delta,
		partial,
	});

	test.each<[string, Model<Api>, { checkAssistantContent?: boolean } | undefined, AssistantMessageEvent[], boolean]>([
		[
			"trips on a looping Vertex Gemini stream",
			identityModel("google-vertex", "google-vertex", "gemini-2.5-pro"),
			undefined,
			thinking(0, loop),
			true,
		],
		[
			"trips on a thinking loop that continues after toolcall_start",
			grok,
			undefined,
			[
				{ type: "thinking_start", contentIndex: 0, partial },
				{ type: "thinking_delta", contentIndex: 0, delta: "I'll search the cargo gate next.\n\n", partial },
				toolStart(1),
				...thinking(0, loop).slice(1),
			],
			true,
		],
		[
			"re-arms thinking after thinking_end when more reasoning follows a tool call",
			grok,
			undefined,
			[...thinking(0, "I'll read the thumper cargo function.\n\n"), toolStart(1), ...thinking(2, loop)],
			true,
		],
		[
			"does not re-arm thinking after visible answer text",
			grok,
			undefined,
			[toolStart(0), textStart(1), textDelta(1, "Here is the final answer."), ...thinking(2, loop)],
			false,
		],
		[
			"does not latch thinking off on text_start before any visible text",
			grok,
			undefined,
			[toolStart(0), textStart(1), ...thinking(2, loop)],
			true,
		],
		// Loop-guard text is replay garbage too: dropped so AgentSession can retry cleanly.
		[
			"trips on an assistant text loop with checkAssistantContent",
			deepseek,
			{ checkAssistantContent: true },
			[textStart(0), textDelta(0, "First healthy text sentence. "), textDelta(0, loop)],
			true,
		],
		[
			"ignores an assistant text loop without checkAssistantContent",
			deepseek,
			{ checkAssistantContent: false },
			[textStart(0), textDelta(0, loop)],
			false,
		],
	])("%s", async (_name, model, loopGuard, events, trips) => {
		const guarded = withThinkingLoopGuard(model, context(), loopGuard ? { loopGuard } : undefined, () => {
			const inner = new AssistantMessageEventStream();
			for (const event of [{ type: "start", partial } as const, ...events]) inner.push(event);
			inner.push({ type: "done", reason: "stop", message: partial });
			inner.end(partial);
			return inner;
		});
		const result = await guarded.result();
		if (trips) expectLoopError(result);
		else expect(result.stopReason).toBe("stop");
	});
});

describe("repeated tool calls in one reply", () => {
	const model = identityModel("openai-completions", "deepseek", "deepseek-reasoner");
	/** When a provider sends each call's arguments and end. */
	type Shape =
		/** Chat completions sends arguments at once and every end after the last call. */
		| "streamed"
		/** Chat completions may finish a call's arguments after the next call starts. */
		| "interleaved"
		/** Chat completions with object arguments sends arguments and ends after the last call, and no empty arguments. */
		| "held"
		/** Anthropic ends each call before the next one starts and sends no empty arguments. */
		| "closed";
	const shapes: Shape[] = ["streamed", "interleaved", "held", "closed"];
	interface Call {
		name: string;
		args: string;
		/** Cursor already executed this call server-side. */
		ran?: boolean;
	}
	const wait: Call = { name: "wait", args: "{}" };
	const read = (file: string): Call => ({ name: "read", args: JSON.stringify({ path: file }) });
	const times = (count: number, ...cycle: Call[]): Call[] => Array.from({ length: count }, () => cycle).flat();

	/** A reply that writes `lead`, then streams `calls` in the given shape. */
	const reply = (calls: Call[], shape: Shape, lead?: { type: "text" | "thinking"; words: string }) => {
		const partial = {
			role: "assistant",
			content: [],
			stopReason: "length",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as unknown as AssistantMessage;
		const inner = new AssistantMessageEventStream();
		inner.push({ type: "start", partial });
		if (lead?.type === "text") {
			partial.content.push({ type: "text", text: lead.words });
			inner.push({ type: "text_delta", contentIndex: 0, delta: lead.words, partial });
		} else if (lead) {
			partial.content.push({ type: "thinking", thinking: lead.words });
			inner.push({ type: "thinking_delta", contentIndex: 0, delta: lead.words, partial });
		}
		let sendRest = () => {};
		const ends = calls.map(({ name, args, ran }) => {
			const contentIndex = partial.content.length;
			const toolCall: ToolCall = { type: "toolCall", id: `call-${contentIndex}`, name, arguments: {} };
			if (ran) Object.assign(toolCall, { [kCursorExecResolved]: true });
			partial.content.push(toolCall);
			inner.push({ type: "toolcall_start", contentIndex, partial });
			const send = (delta: string) => inner.push({ type: "toolcall_delta", contentIndex, delta, partial });
			const end = () => {
				if (shape === "held" && args !== "{}") send(args);
				toolCall.arguments = JSON.parse(args);
				inner.push({ type: "toolcall_end", contentIndex, toolCall, partial });
			};
			if (shape === "streamed" || (shape === "closed" && args !== "{}")) send(args);
			if (shape === "interleaved") {
				send(args[0]);
				sendRest();
				sendRest = () => send(args.slice(1));
			}
			if (shape === "closed") end();
			return end;
		});
		sendRest();
		if (shape !== "closed") for (const end of ends) end();
		inner.push({ type: "done", reason: "length", message: partial });
		inner.end(partial);
		return inner;
	};
	/** Guards that reply. A follow-up request gets one `wait` call back. */
	const run = async (
		calls: Call[],
		shape: Shape,
		lead?: { type: "text" | "thinking"; words: string },
		loopGuard?: { checkAssistantContent?: boolean },
	) => {
		const requests: Context[] = [];
		const guarded = withThinkingLoopGuard(model, context(), loopGuard ? { loopGuard } : undefined, request => {
			requests.push(request);
			return requests.length === 1 ? reply(calls, shape, lead) : reply([wait], shape);
		});
		const events = await collect(guarded);
		const starts = events.filter(event => event.type === "toolcall_start").length;
		return { content: (await guarded.result()).content, requests, starts };
	};

	test.each(shapes)("%s: cuts a flood of one call and continues with one request", async shape => {
		for (const call of [wait, read("a.ts")]) {
			const { content, requests } = await run(times(40, call), shape);
			expect(requests).toHaveLength(2);
			expect(content).toHaveLength(1);
		}
	});

	test.each<Shape>(["streamed", "closed"])("%s: cuts a flood after its 16th round, not at its end", async shape => {
		for (const cycle of [[wait], [wait, read("a.ts")], [wait, read("a.ts"), read("b.ts"), read("c.ts")]]) {
			const { requests, starts } = await run(times(40, ...cycle), shape);
			expect(requests).toHaveLength(2);
			// The follow-up reply makes one more call.
			expect(starts).toBe(16 * cycle.length + 1);
		}
	});

	test.each(shapes)("%s: cuts two calls that alternate 16 times", async shape => {
		const { content, requests } = await run(times(16, wait, read("a.ts")), shape);
		expect(requests).toHaveLength(2);
		expect(content).toHaveLength(1);
	});

	test.each(shapes)("%s: keeps 32 different calls", async shape => {
		// Only the arguments tell the calls apart, because the two tools take turns.
		const calls = Array.from({ length: 16 }, (_, i) => [
			read(`${i}.ts`),
			{ name: "bash", args: JSON.stringify({ command: `check ${i}` }) },
		]).flat();
		const { content, requests } = await run(calls, shape);
		expect(requests).toHaveLength(1);
		expect(content).toHaveLength(32);
	});

	test.each(shapes)("%s: keeps differing calls and 15 rounds of one or two calls", async shape => {
		const reads = Array.from({ length: 40 }, (_, i) => read(`${i}.ts`));
		const calls = [
			...reads,
			...times(15, wait),
			read("a.ts"),
			...times(15, wait),
			...times(15, read("a.ts"), read("b.ts")),
		];
		const { content, requests } = await run(calls, shape);
		expect(requests).toHaveLength(1);
		expect(content).toHaveLength(calls.length);
	});

	test.each(shapes)("%s: never cuts a reply that holds a call Cursor already ran", async shape => {
		for (const calls of [times(40, { ...wait, ran: true }), [{ ...read("a.ts"), ran: true }, ...times(40, wait)]]) {
			const { content, requests } = await run(calls, shape);
			expect(requests).toHaveLength(1);
			expect(content).toHaveLength(calls.length);
		}
	});

	test("carries text written before the flood into the follow-up request, even when text is not checked", async () => {
		const words = "Found the bug in foo.ts, waiting on the build.";
		const lead = { type: "text", words } as const;
		const { requests } = await run(times(40, wait), "streamed", lead, { checkAssistantContent: false });
		expect(requests).toHaveLength(2);
		expect(requests[1].messages.at(-2)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: words }],
		});
	});

	test("keeps reasoning written before the flood in the follow-up request and the reply", async () => {
		const words = "The build is still running.";
		const { content, requests } = await run(times(40, wait), "streamed", { type: "thinking", words });
		expect(requests).toHaveLength(2);
		expect(requests[1].messages.at(-2)).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: words }],
		});
		expect(content[0]).toMatchObject({ type: "thinking", thinking: words });
	});
});

describe("thinking-loop error accounting", () => {
	const model = createMockModel({ provider: "google-vertex", id: "gemini-2.5-pro" }).model;
	// The guard times attempts with `Date.now()`; a virtual clock keeps assertions independent of host load.
	let clock = 1_700_000_000_000;
	beforeEach(() => {
		spyOn(Date, "now").mockImplementation(() => clock);
	});
	afterEach(() => {
		mock.restore();
	});
	/** Lets the guard drain already-pushed events at the current time, then advances the clock. */
	const elapse = async (ms: number): Promise<void> => {
		await scheduler.yield();
		clock += ms;
	};
	const usage = (input: number, output: number, total: number): AssistantMessage["usage"] => ({
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: input + output,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
	});
	/** A provider's output for one attempt, as it streams before any final usage. */
	const attempt = (responseId: string): AssistantMessage => ({
		role: "assistant",
		content: [],
		api: "google-vertex",
		provider: "google-vertex",
		model: "gemini-2.5-pro",
		responseId,
		usage: usage(0, 0, 0),
		stopReason: "stop",
		timestamp: Date.now(),
	});
	const delta = (text: string, partial: AssistantMessage): AssistantMessageEvent => ({
		type: "thinking_delta",
		contentIndex: 0,
		delta: text,
		partial,
	});
	type Script = (inner: AssistantMessageEventStream) => Promise<void> | void;
	/** A continuation that loops at once on a fresh output, so the stall error ends the stream. */
	const loopAgain: Script = inner => {
		const output = attempt("continuation");
		inner.push({ type: "start", partial: output });
		inner.push(delta(nearDuplicateLoop(12), output));
	};
	/** Guard a stream whose first attempt runs `first` and whose continuation runs `next`, asynchronously. */
	const guard = (first: Script, { next = loopAgain, wrap = false }: { next?: Script; wrap?: boolean } = {}) => {
		const scripts = [first, next];
		return withThinkingLoopGuard(model, context(), undefined, () => {
			const inner = new AssistantMessageEventStream();
			void scripts.shift()?.(inner);
			return wrap ? wrapLeakedThinkingStream(inner) : inner;
		}).result();
	};

	test("bills and times a continued turn from the cut attempt's start, led by its reasoning", async () => {
		const result = await guard(
			async inner => {
				const cut = { ...attempt("cut"), usage: usage(1_000, 200, 0.25) };
				inner.push({ type: "start", partial: cut });
				await elapse(30);
				inner.push(delta("Checking the module.\n\n", cut));
				await elapse(30);
				inner.push(delta(tightDuplicateLoop(12), cut));
			},
			{
				next: async inner => {
					const reply = { ...attempt("reply"), usage: usage(1_500, 50, 0.5) };
					inner.push({ type: "start", partial: reply });
					await elapse(40);
					reply.content.push({ type: "text", text: "Done." });
					inner.push({ type: "done", reason: "stop", message: { ...reply, duration: 40 } });
				},
			},
		);
		expect(result).toMatchObject({
			stopReason: "stop",
			content: [
				{ type: "thinking", thinking: "Checking the module." },
				{ type: "text", text: "Done." },
			],
			usage: usage(2_500, 250, 0.75),
			responseId: "reply",
			timestamp: clock - 100,
			ttft: 30,
			duration: 100,
		});
	});

	test("keeps the cut attempt's usage, start time and timing when the continuation loops too", async () => {
		// Usage reported mid-stream (Gemini, Anthropic) is on the partial when the guard trips.
		const partial = { ...attempt("resp-looping"), usage: usage(116_000, 2_400, 0.169) };
		const result = await guard(async inner => {
			inner.push({ type: "start", partial });
			await elapse(30);
			inner.push({ type: "thinking_start", contentIndex: 0, partial });
			inner.push(delta("Checking the module.\n\n", partial));
			await elapse(30);
			inner.push(delta(nearDuplicateLoop(12), partial));
		});
		// The provider keeps writing to its output while it tears down.
		partial.usage.output = 9_999;

		expect(result.errorMessage).toContain(THINKING_LOOP_ERROR_MARKER);
		expect(result).toMatchObject({
			stopReason: "error",
			usage: usage(116_000, 2_400, 0.169),
			timestamp: partial.timestamp,
			responseId: "continuation",
			ttft: 30,
			duration: 60,
		});
	});

	test("reports the attempt that tripped, not the time spent on an earlier retried attempt", async () => {
		const first = attempt("attempt-1");
		let second: AssistantMessage | undefined;
		const result = await guard(async inner => {
			inner.push({ type: "start", partial: first });
			inner.push(delta("Reading the file.\n\n", first));
			// A replay-safe provider retry: a fresh output after a backoff.
			await elapse(80);
			second = { ...attempt("attempt-2"), usage: usage(50_000, 100, 0.05) };
			inner.push(delta(nearDuplicateLoop(12), second));
		});
		expect(result).toMatchObject({ timestamp: second?.timestamp, duration: 0, ttft: 0 });
		expect(result.usage.input).toBe(50_000);
	});

	test("restarts attempt timing when a provider resets its output in place for a retry", async () => {
		// Google's empty-response retry rewrites the same output object (timestamp included).
		const output = attempt("attempt-1");
		const result = await guard(async inner => {
			inner.push({ type: "start", partial: output });
			inner.push(delta("Reading the file.\n\n", output));
			await elapse(80);
			output.timestamp = Date.now();
			output.responseId = "attempt-2";
			inner.push({ type: "start", partial: output });
			await elapse(30);
			inner.push(delta(nearDuplicateLoop(12), output));
		});
		expect(result).toMatchObject({ ttft: 30, duration: 30 });
	});

	test("takes the final message when the loop only shows at the end-of-stream flush", async () => {
		const partial = attempt("partial-id");
		const final = {
			...attempt("final-id"),
			usage: usage(116_000, 2_400, 0.169),
			timestamp: partial.timestamp,
			duration: 1_234,
			ttft: 56,
		};
		const result = await guard(async inner => {
			inner.push({ type: "start", partial });
			inner.push({ type: "thinking_start", contentIndex: 0, partial });
			inner.push(delta(UNTERMINATED_LOOP, partial));
			await elapse(1_234);
			inner.push({ type: "done", reason: "stop", message: final });
		});
		expect(result.errorMessage).toContain(THINKING_LOOP_ERROR_MARKER);
		expect(result).toMatchObject({
			usage: usage(116_000, 2_400, 0.169),
			duration: 1_234,
			ttft: 56,
		});
	});

	test("sees usage a provider replaces mid-stream through leaked-thinking healing", async () => {
		// Gemini assigns a fresh `usage` object per chunk; the healing wrapper sits between it and the guard.
		const output = attempt("resp-gemini");
		const result = await guard(
			async inner => {
				inner.push({ type: "start", partial: output });
				inner.push(delta("Reading the file.\n\n", output));
				await elapse(10);
				output.usage = usage(116_000, 2_500, 0.17);
				inner.push(delta(nearDuplicateLoop(12), output));
			},
			{ wrap: true },
		);
		expect(result.errorMessage).toContain(THINKING_LOOP_ERROR_MARKER);
		expect(result.usage).toEqual(usage(116_000, 2_500, 0.17));
	});
});

describe("loopGuardLevel", () => {
	const level = (provider: string, id: string, loopGuard?: { enabled: boolean }) =>
		loopGuardLevel(createMockModel({ provider, id }).model, loopGuard ? { loopGuard } : undefined);

	test.each([
		["openrouter", "google/gemini-3.5-flash", "semantic"],
		["deepseek", "deepseek-reasoner", "semantic"],
		["venice", "grok-4-6", "semantic"],
		// Cursor's per-tier Grok ids carry structured xai identity (`taxonomy/xai.kdl` cursor-grok- prefix).
		["cursor", "cursor-grok-4.6-high", "semantic"],
		["venice", "grok-4.60", "semantic"],
		["cursor", "cursor-grok-4.5-high", "semantic"],
		["custom", "openai/gemini-pro", "semantic"],
		["custom", "openai/deepseek-r1", "semantic"],
		["custom", "openai/grok-4.6", "semantic"],
		["minimax", "MiniMax-M3.1-Flash", "semantic"],
		["minimax-cn", "MiniMax-M4", "semantic"],
		["minimax-code", "MiniMax-M4", "semantic"],
		["minimax-code-cn", "MiniMax-M4", "semantic"],
		// Third-party MiniMax gateways keep exact-cycle detection until verified there.
		["commandcode", "minimax/minimax-m4", "exact"],
		["openrouter", "minimax/minimax-m4", "exact"],
		// Ember 1.1's reworded-plan loops are a lineage trait: semantic on every host, earlier revisions exact.
		["opencode-go", "muse-ember-1.1-free", "semantic"],
		["openrouter", "meta/muse-ember-1.1:free", "semantic"],
		["meta", "muse-ember-1.0", "exact"],
		["deepseek", "opaque-model", "exact"],
		["openai", "gpt-4o", "exact"],
		// Claude's summarized thinking repeats one status line verbatim, so the guard is off on every host.
		["anthropic", "claude-opus-5-5", "off"],
		["anthropic", "claude-fable-5-1", "off"],
		["amazon-bedrock", "us.anthropic.claude-opus-5-5", "off"],
		["openrouter", "anthropic/claude-opus-5-5", "off"],
	] as const)("%s/%s runs the %s guard", (provider, id, expected) => {
		expect(level(provider, id)).toBe(expected);
	});

	test("enabled: false turns guarded families off; enabled: true opts nothing in", () => {
		for (const [provider, id] of [
			["openrouter", "google/gemini-3.5-flash"],
			["deepseek", "deepseek-reasoner"],
			["cursor", "cursor-grok-4.5-high"],
			["minimax-code", "MiniMax-M4"],
		]) {
			expect(level(provider, id, { enabled: false })).toBe("off");
		}
		expect(level("openai", "gpt-4o", { enabled: true })).toBe("exact");
		expect(level("anthropic", "claude-opus-5-5", { enabled: true })).toBe("off");
	});
});

/** Stream `text` through a fresh header detector in small chunks; true if the header run tripped. */
function feedHeaders(text: string, step = 13): boolean {
	const detector = new GeminiHeaderRunDetector();
	for (let i = 0; i < text.length; i += step) if (detector.push(text.slice(i, i + step))) return true;
	return false;
}

/** A distinct planning runaway: each summary has a new title and fresh anchors, so only the header count catches it. */
const distinctPlanningRunaway = (headers: number) =>
	lines(
		headers,
		i =>
			`**Refining Stage ${i}**\n\nI am now reworking module_${i} so that handler_${i} routes Stage${i}Result through render_${i}.`,
		"\n\n",
	);

describe("isReasoningSummaryHeader", () => {
	test.each([
		["## Examining Result Handling", true],
		["### Refining Grammar Expansion", true],
		["**Defining ApplyResult Details**", true],
		["***Adapting Renderer***", true],
		["I'm now incorporating **targetPath** into the result.", false],
		["**bold start** but the rest is prose", false],
		["*single asterisk italic*", false],
		["#hashtag-not-a-heading", false],
		["plain reasoning line", false],
	])("%p -> %p", (line, expected) => {
		expect(isReasoningSummaryHeader(line)).toBe(expected);
	});
});

describe("GeminiHeaderRunDetector", () => {
	test("trips on a distinct planning runaway the loop guard misses", () => {
		const runaway = distinctPlanningRunaway(GEMINI_HEADER_RUNAWAY_THRESHOLD + 2);
		expect(feed(runaway)).toBeNull();
		expect(feedHeaders(runaway)).toBe(true);
	});

	test("trips exactly at the threshold, never on a productive 10-header block or plain paragraphs", () => {
		expect(feedHeaders(distinctPlanningRunaway(10))).toBe(false);
		expect(feedHeaders(distinctPlanningRunaway(GEMINI_HEADER_RUNAWAY_THRESHOLD - 1))).toBe(false);
		expect(feedHeaders(distinctPlanningRunaway(GEMINI_HEADER_RUNAWAY_THRESHOLD))).toBe(true);
		expect(feedHeaders(DISTINCT_REASONING)).toBe(false);
	});

	test("counts headers across intervening paragraphs (one summary = one header)", () => {
		const detector = new GeminiHeaderRunDetector();
		let tripped = false;
		for (let i = 0; i < GEMINI_HEADER_RUNAWAY_THRESHOLD && !tripped; i++) {
			tripped = detector.push(`**Summary ${i}**\n`) || detector.push("Some distinct reasoning paragraph here.\n\n");
		}
		expect(tripped).toBe(true);
		expect(detector.count).toBe(GEMINI_HEADER_RUNAWAY_THRESHOLD);
	});

	test("fires once per run then stays quiet until reset re-arms it", () => {
		const detector = new GeminiHeaderRunDetector();
		const runaway = distinctPlanningRunaway(GEMINI_HEADER_RUNAWAY_THRESHOLD);
		expect(detector.push(runaway)).toBe(true);
		expect(detector.push("**Another Header**\n")).toBe(false);
		detector.reset();
		expect(detector.count).toBe(0);
		expect(detector.push(runaway)).toBe(true);
	});
});

describe("Gemini planning-header runaway (stream guard)", () => {
	beforeEach(() => registerMockApi());
	afterEach(() => clearCustomApis());
	const runaway = distinctPlanningRunaway(GEMINI_HEADER_RUNAWAY_THRESHOLD + 2);

	test("cuts the planning and continues with all of it and a tool-call reminder", async () => {
		const mockModel = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" });
		mockModel.push({ content: [{ type: "thinking", thinking: runaway }, "Answer."] });
		mockModel.push({ content: ["Done."] });

		const result = await streamSimple(mockModel.model, context()).result();

		expect(result.content).toEqual([
			{ type: "thinking", thinking: runaway.trimEnd() },
			{ type: "text", text: "Done." },
		]);
		const notice = mockModel.calls[1].context.messages.at(-1);
		expect(notice).toMatchObject({
			role: "user",
			content: expect.stringContaining(`after ${GEMINI_HEADER_RUNAWAY_THRESHOLD} consecutive planning headers`),
		});
	});

	test.each([
		["the reminder is off", { provider: "openrouter", id: "google/gemini-3.5-flash" }, false],
		["the model is not Gemini", { provider: "deepseek", id: "deepseek-reasoner" }, undefined],
	] as const)("lets the planning finish when %s", async (_name, spec, toolCallReminder) => {
		const mockModel = createMockModel(spec);
		mockModel.push({ content: [{ type: "thinking", thinking: runaway }, "Answer."] });

		const result = await streamSimple(mockModel.model, context(), { loopGuard: { toolCallReminder } }).result();

		expect(mockModel.calls).toHaveLength(1);
		expect(result.content.at(-1)).toEqual({ type: "text", text: "Answer." });
	});
});

describe("provider-reported repetition stops", () => {
	afterEach(() => clearCustomApis());

	test("continues a turn the provider stopped for repetition, carrying nothing over", async () => {
		const api = "repetition-stop-test";
		const { model: base } = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" });
		const model = { ...base, api } as unknown as Model<Api>;
		const contexts: Context[] = [];
		registerCustomApi(api, (_model, ctx) => {
			contexts.push(ctx);
			const inner = new AssistantMessageEventStream();
			const output: AssistantMessage = {
				role: "assistant",
				content: [],
				api,
				provider: "openrouter",
				model: "google/gemini-3.5-flash",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			inner.push({ type: "start", partial: output });
			if (contexts.length === 1) {
				inner.push({
					type: "error",
					reason: "error",
					error: {
						...output,
						stopReason: "error",
						errorMessage: "Provider reported a repetition stop: finish_reason=repetition",
						errorId: AIError.create(AIError.Flag.ThinkingLoop),
					},
				});
			} else {
				output.content.push({ type: "text", text: "Recovered." });
				inner.push({ type: "done", reason: "stop", message: output });
			}
			return inner;
		});

		const result = await streamSimple(model, context()).result();

		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Recovered." }] });
		expect(contexts).toHaveLength(2);
		// No progress to keep: the original messages, then only the notice.
		expect(contexts[1].messages.slice(0, -1)).toEqual(contexts[0].messages);
		expect(contexts[1].messages.at(-1)).toMatchObject({
			role: "user",
			content: expect.stringContaining("thinking_loop_detected"),
		});
	});
});

describe("loopGuard on mapped provider options", () => {
	// A built-in API, so the request goes through mapOptionsForApi before stream() guards it.
	const model = buildModel({
		api: "openai-responses",
		provider: "loop-guard-test",
		id: "loop-guard-test-model",
		name: "Loop guard test model",
		baseUrl: "https://unused.example.com/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_768,
	} satisfies ModelSpec<"openai-responses">);
	const message = (content: unknown[]) => ({ type: "message", id: "msg_1", role: "assistant", content });
	const fetch = async (): Promise<Response> =>
		sseResponse([
			{ type: "response.output_item.added", output_index: 0, item: message([]) },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			...Array.from({ length: Math.ceil(KIRO_RUNAWAY.length / 23) }, (_, i) => ({
				type: "response.output_text.delta",
				delta: KIRO_RUNAWAY.slice(i * 23, i * 23 + 23),
			})),
			{
				type: "response.output_item.done",
				output_index: 0,
				item: message([{ type: "output_text", text: KIRO_RUNAWAY }]),
			},
			{
				type: "response.completed",
				response: {
					status: "completed",
					usage: {
						input_tokens: 1,
						output_tokens: 1,
						total_tokens: 2,
						input_tokens_details: { cached_tokens: 0 },
					},
				},
			},
		]);

	test("trips on an exact answer-text cycle when loopGuard is unset", async () => {
		const result = await streamSimple(model, context(), { apiKey: "test", fetch }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(THINKING_LOOP_ERROR_MARKER);
	});

	test.each([
		["enabled: false", { enabled: false }],
		["checkAssistantContent: false", { checkAssistantContent: false }],
	] as const)("returns the full answer when %s", async (_label, loopGuard) => {
		const result = await streamSimple(model, context(), { apiKey: "test", fetch, loopGuard }).result();
		expect(result.errorMessage).toBeUndefined();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([expect.objectContaining({ type: "text", text: KIRO_RUNAWAY })]);
	});
});
