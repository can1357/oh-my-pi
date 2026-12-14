/**
 * Tool-output QA corpus for structure-sensitive frame benchmarks.
 *
 * Usage: bun toolflow.ts <seed> <windows> <out-dir>
 *
 * Builds a synthetic session of real `read` (hashline) and `grep` results over
 * this repository's sources, serializes it with the shipping
 * `serializeConversation` (dimmed `<out>` bodies, per-result caps), and writes
 * `<out-dir>/flow.txt` plus `<out-dir>/questions.json`. Every question targets a
 * read window and is unambiguous in the whole flow:
 *   - line:    which line number holds a token that occurs once in the flow
 *   - content: quote a line whose trimmed text occurs once in the flow
 *   - file:    which path holds a token that occurs once in the flow
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { hashlineFormatHeader, hashlineFormatNumberedLines } from "@oh-my-pi/pi-natives";
import { serializeConversation, TOOL_RESULT_MAX_CHARS } from "../src/snapcompact";

const [seedArg, windowsArg, outDir] = Bun.argv.slice(2);
if (!seedArg || !windowsArg || !outDir) throw new Error("usage: bun toolflow.ts <seed> <windows> <out-dir>");
const ROOT = path.resolve(import.meta.dir, "../../..");
const RESULT_BUDGET = TOOL_RESULT_MAX_CHARS - 200;
const TOKEN = /[A-Za-z_][A-Za-z0-9_]{5,}/g;

/** mulberry32: deterministic corpus per seed. */
function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const rand = rng(Number(seedArg));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)];
const tag = () => Math.floor(rand() * 0x10000).toString(16).toUpperCase().padStart(4, "0");

const files: string[] = [];
for (const pattern of ["packages/*/src/**/*.ts", "crates/*/src/**/*.rs"]) {
	for await (const p of new Bun.Glob(pattern).scan({ cwd: ROOT })) {
		if (!p.includes(".generated.") && !p.endsWith(".d.ts")) files.push(p);
	}
}
files.sort();

interface Window {
	file: string;
	start: number;
	lines: string[];
}

/** A contiguous printable-ASCII window whose numbered read fits one uncapped tool result. */
async function readWindow(file: string): Promise<Window | undefined> {
	const all = (await Bun.file(path.join(ROOT, file)).text()).split("\n");
	if (all.length < 80) return undefined;
	const start = Math.floor(rand() * (all.length - 60));
	const lines: string[] = [];
	let size = 0;
	for (let i = start; i < all.length; i++) {
		const line = all[i];
		if (!/^[\x20-\x7e\t]*$/.test(line) || line.length > 160) break;
		size += `${i + 1}:${line}\n`.length;
		if (size > RESULT_BUDGET) break;
		lines.push(line);
	}
	return lines.length >= 15 ? { file, start: start + 1, lines } : undefined;
}

const windows: Window[] = [];
const used = new Set<string>();
while (windows.length < Number(windowsArg)) {
	const file = pick(files);
	if (used.has(file)) continue;
	const w = await readWindow(file);
	if (!w) continue;
	used.add(file);
	windows.push(w);
}

const intents = ["Checking how this is wired.", "Looking at the surrounding logic.", "Reading the next section.", "Following the call site."];
const messages: Message[] = [
	{ role: "user", content: "Audit the rendering and tool plumbing for regressions; read whatever you need.", timestamp: 0 },
];
const call = (id: string, name: string, args: Record<string, unknown>, text: string, say: string) => {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			{ type: "text", text: say },
			{ type: "toolCall", id, name, arguments: args },
		],
		api: "openai-responses",
		provider: "openai",
		model: "bench",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 0,
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
	messages.push(assistant, result);
};

for (const [i, w] of windows.entries()) {
	const end = w.start + w.lines.length - 1;
	const body = `${hashlineFormatHeader(w.file, tag())}\n${hashlineFormatNumberedLines(w.lines.join("\n"), w.start)}`;
	call(`r${i}`, "read", { path: `${w.file}:${w.start}-${end}` }, body, pick(intents));
	// Every third window also gets a grep over a neighbouring file: realistic distractor rows.
	if (i % 3 === 2) {
		const other = pick(files);
		const lines = (await Bun.file(path.join(ROOT, other)).text()).split("\n");
		const ident = pick(w.lines.join(" ").match(TOKEN) ?? ["return"]);
		const rows: string[] = [];
		for (const [n, line] of lines.entries()) {
			if (rows.length >= 12) break;
			if (line.includes(ident) && /^[\x20-\x7e\t]*$/.test(line) && line.length <= 160) rows.push(`*${n + 1}:${line}`);
		}
		if (rows.length > 0) {
			call(`g${i}`, "grep", { pattern: ident, path: other }, `${hashlineFormatHeader(other, tag())}\n${rows.join("\n")}`, "Searching for other uses.");
		}
	}
}

const flow = serializeConversation(messages);
const tokenCount = new Map<string, number>();
for (const t of flow.match(TOKEN) ?? []) tokenCount.set(t, (tokenCount.get(t) ?? 0) + 1);

interface Question {
	type: "line" | "content" | "file";
	q: string;
	golds: string[];
	pos_rel: number;
}
const questions: Question[] = [];
for (const [i, w] of windows.entries()) {
	const pos = flow.indexOf(`${w.file}:${w.start}-`) / flow.length;
	const unique = w.lines.flatMap((line, k) =>
		(line.match(TOKEN) ?? []).filter(t => tokenCount.get(t) === 1).map(t => ({ t, k })),
	);
	const lineQ = unique.length > 0 ? pick(unique) : undefined;
	if (lineQ) {
		questions.push({
			type: "line",
			q: `In the file ${w.file}, which line number is the line that contains the token \`${lineQ.t}\`? Answer with the number only.`,
			golds: [String(w.start + lineQ.k)],
			pos_rel: pos,
		});
	}
	const quotable = w.lines
		.map((line, k) => ({ text: line.trim(), k }))
		.filter(({ text, k }) => k !== lineQ?.k && text.length >= 25 && text.length <= 110 && flow.split(text).length === 2);
	if (quotable.length > 0) {
		const c = pick(quotable);
		questions.push({
			type: "content",
			q: `In the file ${w.file}, quote verbatim the full text shown on line ${w.start + c.k}.`,
			golds: [c.text],
			pos_rel: pos,
		});
	}
	const others = unique.filter(u => u.t !== lineQ?.t);
	if (i % 2 === 0 && others.length > 0) {
		questions.push({
			type: "file",
			q: `Which file path contains a line with the token \`${pick(others).t}\`? Answer with the path only.`,
			golds: [w.file],
			pos_rel: pos,
		});
	}
}

await fs.mkdir(outDir, { recursive: true });
await Bun.write(path.join(outDir, "flow.txt"), flow);
await Bun.write(path.join(outDir, "questions.json"), JSON.stringify(questions, null, 1));
console.log(JSON.stringify({ chars: flow.length, windows: windows.length, questions: questions.length }));
