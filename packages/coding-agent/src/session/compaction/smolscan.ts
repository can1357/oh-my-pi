/**
 * `@smol` keep-mark compaction driver (`smolscan`).
 *
 * Splits the active branch (after the latest compaction boundary) into cells: a whole turn when it
 * is small, otherwise its dialogue (user and assistant prose) and its tool calls and results. Each
 * cell is shown to the fast `@smol` role either open or collapsed to deterministic anchors (tools,
 * files, commands, numbers, identifiers, errors) under a random 6-character base32 key. `@smol` lists
 * only the cells to keep: `<key>` keeps one verbatim, `<key>="<JSON string>"` or `<key>=<note>` keeps
 * it as that note instead. Unlisted cells are dropped, so a truncated reply still yields marks.
 *
 * The driver then assembles the summary under the token budget: a deterministic ledger (touched
 * files, check/commit commands with outcomes, tool errors), kept cells verbatim with query-aware
 * trimming of oversized tool output, notes, and folded drop stubs pointing at the recovery
 * artifact holding every compacted turn in full. The latest turn stays live.
 *
 * Does not require the active model's warm prompt prefix (`requiresWarmPrefix: false`),
 * so idle compaction applies it on cold resumption using the user's real followup
 * query rather than firing speculatively on an idle timer.
 */

import type { Tokenizer } from "@oh-my-pi/pi-agent-core";
import { type CompactionResult, estimateShakeEntryTokens, type SessionEntry } from "@oh-my-pi/pi-agent-core/compaction";
import {
	type AssistantMessage,
	completeSimple,
	type Context,
	type Effort,
	type Model,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { isRecord, logger, prompt, spillUrl } from "@oh-my-pi/pi-utils";
import smolscanMarkPrompt from "../../prompts/session/smolscan-mark.md" with { type: "text" };
import { getEditInputPaths } from "../../tools/details/edit";

/** Default target token budget for `@smol` marked transcript assembly. */
export const DEFAULT_SMOLSCAN_TARGET_TOKENS = 40_000;

/** Turns up to this many characters form one cell; larger turns split into dialogue and tools cells. */
const OPEN_CELL_CHARS = 10_000;
/** Tool runs larger than this (with at least {@link SPLIT_TOOLS_MIN_RECORDS} records) split into two cells. */
const SPLIT_TOOLS_CHARS = 240_000;
const SPLIT_TOOLS_MIN_RECORDS = 20;
/** Characters per token used to allocate the budget; the final summary is measured with the tokenizer. */
const CHARS_PER_TOKEN = 3.5;
const MAX_NOTE_CHARS = 1_600;
/** Crockford base32 alphabet for cell keys. */
const KEY_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const KEY_LENGTH = 6;
const LIVE_TURN_PROMPT_CHARS = 6_000;
const MAX_LISTED_FILES = 80;

/** A cell `@smol` kept; with `note`, the note replaces the cell's verbatim content. */
export interface SmolscanMark {
	note?: string;
}

/** Details stored alongside a `smolscan` compaction entry. */
export interface SmolscanCompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	smolscan: {
		model: string;
		totalCells: number;
		keptCells: number[];
		rewrittenCells: number[];
		usedFallback: boolean;
		artifactId?: string;
		tokensAfter: number;
	};
}

/** Injectable completion function for testing and telemetry journaling. */
export type SmolscanCompleteFn = (
	model: Model,
	context: Context,
	options?: SimpleStreamOptions,
) => Promise<AssistantMessage>;

/** Options for {@link runSmolscanCompaction}. */
export interface RunSmolscanOptions {
	entries: SessionEntry[];
	tokenizer: Tokenizer;
	smolModel: Model;
	apiKey?: string;
	/** Reasoning effort for the `@smol` call (the role's configured thinking level). */
	reasoning?: Effort;
	/** Entry ID of the latest compaction boundary (`firstKeptEntryId`). */
	keepBoundaryId?: string;
	/** Followup query or focus text guiding `@smol` selection. */
	query?: string;
	/** Target delivered token budget for the marked transcript (default 40k). */
	targetTokens?: number;
	/** Room for the summary and the whole kept turn. A larger turn leaves a smaller summary, down to the minimum. */
	roomTokens?: number;
	/** Entry the kept part must hold: its turn and everything after it stay live. Defaults to the last turn. */
	keepEntryId?: string;
	/** Persisted recovery artifact ID holding the compacted turns in full. */
	artifactId?: string;
	/** Callback invoked with the raw offload text when an artifact needs to be written. */
	saveArtifact?: (text: string) => Promise<string | undefined>;
	signal?: AbortSignal;
	completeImpl?: SmolscanCompleteFn;
	onAttempt?: (message: AssistantMessage) => void;
}

/** One flattened transcript record cells are built from. */
interface SmolscanRecord {
	kind: "user" | "assistant" | "call" | "result";
	text: string;
	tool?: string;
	args?: Record<string, unknown>;
	isError?: boolean;
	chars: number;
}

/** One user turn (turn 0 = preamble before the first user message). */
interface SmolscanTurn {
	turn: number;
	firstEntryId: string;
	records: SmolscanRecord[];
	tokens: number;
	chars: number;
}

/** Unit `@smol` marks with one output line. */
interface SmolscanCell {
	/** 1-based position, used in summary labels and details. */
	id: number;
	/** Random key `@smol` references the cell by. */
	key: string;
	turn: number;
	kind: "turn" | "dialogue" | "tools";
	records: SmolscanRecord[];
	chars: number;
	collapsed: boolean;
}

function collapseWs(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}…`;
}

/** Keep the head and tail of `text` within `cap` characters, marking the elided middle. */
function headTail(text: string, cap: number, headShare: number): string {
	if (text.length <= cap) return text;
	const head = Math.floor(cap * headShare);
	return `${text.slice(0, head)}\n…[+${text.length - cap} chars]…\n${text.slice(text.length - (cap - head))}`;
}

function estimateTokens(chars: number): number {
	return Math.round(chars / CHARS_PER_TOKEN);
}

function firstLine(text: string): string {
	return collapseWs(text.split("\n").find(line => line.trim().length > 0) ?? "");
}

/**
 * Text of a message's content. Images never pass through: each becomes `[image: <source>]`, the
 * source being `imageSource` (the path the producing tool call named) or the image's URL, else
 * `[image omitted: <mime type>]`.
 */
function entryText(entry: SessionEntry, imageSource?: string): string {
	if (entry.type !== "message" || !("content" in entry.message)) return "";
	const content = entry.message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text" && block.text) {
			parts.push(block.text);
		} else if (block.type === "image") {
			const source = imageSource ?? block.url;
			parts.push(source ? `[image: ${source}]` : `[image omitted: ${block.mimeType}]`);
		}
	}
	return parts.join("\n");
}

function makeRecord(
	kind: SmolscanRecord["kind"],
	text: string,
	extra?: Pick<SmolscanRecord, "tool" | "args" | "isError">,
): SmolscanRecord {
	const argChars = extra?.args ? JSON.stringify(extra.args).length : 0;
	return { kind, text, ...extra, chars: text.length + argChars };
}

/** Path or URL a tool call names, used to label images in its result. */
function callSource(args: Record<string, unknown>): string | undefined {
	for (const key of ["path", "file_path", "url"]) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

/**
 * Flatten a branch entry into records; collapsed tool results and non-message entries contribute
 * nothing. `callSources` maps tool call ids to the path they named so result images can cite it;
 * assistant entries add to it.
 */
function entryRecords(entry: SessionEntry, callSources: Map<string, string>): SmolscanRecord[] {
	if (entry.type !== "message") return [];
	const msg = entry.message;
	if (msg.role === "user") return [makeRecord("user", entryText(entry))];
	if (msg.role === "assistant") {
		const records: SmolscanRecord[] = [];
		const text = entryText(entry);
		if (text.trim()) records.push(makeRecord("assistant", text));
		for (const block of msg.content) {
			if (block.type !== "toolCall") continue;
			const args = isRecord(block.arguments) ? block.arguments : {};
			const source = callSource(args);
			if (source) callSources.set(block.id, source);
			records.push(makeRecord("call", "", { tool: block.name, args }));
		}
		return records;
	}
	if (msg.role === "toolResult" && msg.collapsedAt === undefined) {
		const text = entryText(entry, callSources.get(msg.toolCallId));
		return [makeRecord("result", text, { tool: msg.toolName, isError: msg.isError })];
	}
	return [];
}

/** Files a tool call read and modified, derived from its arguments. */
function touchedPaths(tool: string | undefined, args: Record<string, unknown>): { read?: string; modified: string[] } {
	const path = typeof args.path === "string" ? args.path.trim() : "";
	if (tool === "read" && path) return { read: path.replace(/:[^/\\]*$/, ""), modified: [] };
	if (tool === "write" && path) return { modified: [path] };
	if (tool !== "edit") return { modified: [] };
	const modified = path ? [path] : [];
	if (typeof args.input === "string") {
		for (const target of getEditInputPaths(args.input)) modified.push(target);
	}
	return { modified };
}

/** Group branch entries (after `keepBoundaryId`) into chronological user turns; the one with `keepEntryId` is the last. */
function groupSmolscanTurns(
	entries: readonly SessionEntry[],
	tokenizer: Tokenizer,
	keepBoundaryId: string | undefined,
	keepEntryId?: string,
): { turns: SmolscanTurn[]; tokensBefore: number } {
	const start =
		keepBoundaryId === undefined
			? 0
			: Math.max(
					0,
					entries.findIndex(entry => entry.id === keepBoundaryId),
				);
	const turns: SmolscanTurn[] = [];
	const callSources = new Map<string, string>();
	let tokensBefore = 0;
	let current: SmolscanTurn | undefined;
	let lastTurn = false;
	for (let i = start; i < entries.length; i++) {
		const entry = entries[i];
		const tokens = estimateShakeEntryTokens(entry, tokenizer);
		tokensBefore += tokens;
		const opensTurn = !lastTurn && entry.type === "message" && entry.message.role === "user";
		lastTurn ||= entry.id === keepEntryId;
		if (opensTurn || !current) {
			current = {
				turn: opensTurn ? (turns.at(-1)?.turn ?? 0) + 1 : 0,
				firstEntryId: entry.id,
				records: [],
				tokens: 0,
				chars: 0,
			};
			turns.push(current);
		}
		current.tokens += tokens;
		for (const record of entryRecords(entry, callSources)) {
			current.records.push(record);
			current.chars += record.chars;
		}
	}
	return { turns, tokensBefore };
}

function sumChars(records: readonly SmolscanRecord[]): number {
	return records.reduce((total, r) => total + r.chars, 0);
}

function randomCellKey(taken: Set<string>): string {
	const bytes = new Uint8Array(KEY_LENGTH);
	for (;;) {
		crypto.getRandomValues(bytes);
		let key = "";
		for (const byte of bytes) key += KEY_ALPHABET[byte & 31];
		if (!taken.has(key)) {
			taken.add(key);
			return key;
		}
	}
}

/** Split turns into cells: small turns whole, large turns into dialogue and (possibly halved) tools cells. */
function buildCells(turns: readonly SmolscanTurn[]): SmolscanCell[] {
	const cells: SmolscanCell[] = [];
	const keys = new Set<string>();
	const push = (turn: number, kind: SmolscanCell["kind"], records: SmolscanRecord[]) => {
		const chars = sumChars(records);
		const key = randomCellKey(keys);
		cells.push({ id: cells.length + 1, key, turn, kind, records, chars, collapsed: chars > OPEN_CELL_CHARS });
	};
	for (const t of turns) {
		if (t.chars <= OPEN_CELL_CHARS) {
			push(t.turn, "turn", t.records);
			continue;
		}
		const dialogue = t.records.filter(r => r.kind === "user" || r.kind === "assistant");
		const tools = t.records.filter(r => r.kind === "call" || r.kind === "result");
		if (dialogue.length > 0) push(t.turn, "dialogue", dialogue);
		if (tools.length === 0) continue;
		if (sumChars(tools) > SPLIT_TOOLS_CHARS && tools.length >= SPLIT_TOOLS_MIN_RECORDS) {
			// Split at the midpoint without separating a call from its result.
			let mid = Math.floor(tools.length / 2);
			if (tools[mid]?.kind === "result") mid++;
			push(t.turn, "tools", tools.slice(0, mid));
			if (mid < tools.length) push(t.turn, "tools", tools.slice(mid));
		} else {
			push(t.turn, "tools", tools);
		}
	}
	return cells;
}

const PATH_RE = /(?<!\w)(?:\/[A-Za-z0-9._-]+){2,}|(?<!\w)(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,8}/g;
const METRIC_RE =
	/(?<!\w)(?:\$\d+(?:\.\d+)?|\d+(?:,\d{3})*(?:\.\d+)?\s*(?:ms|us|µs|ns|req\/s|tok\/s|%|pp|MB|GB|KB|MiB|GiB|nats|passed|failed)|[×x]\d+\.\d+)(?!\w)/g;
/** CLI flags, short hashes, dotted identifiers (CSS classes, extensions), and `org/name-1.2` slugs. */
const IDENT_RE =
	/(?:--[a-z0-9][a-z0-9-]{2,}|\b[0-9a-f]{7,10}\b|\.[a-z][a-z0-9_-]{2,}\b|\b[a-z0-9_-]{3,20}\/[a-z0-9._-]{5,36}\b)/gi;

/** Identifier worth surfacing from tool arguments: flags and hashes only (paths already show extensions). */
function isArgIdent(token: string): boolean {
	return token.startsWith("--") || (!token.startsWith(".") && /[0-9]/.test(token) && /[a-f]/i.test(token));
}

function isOutputIdent(token: string): boolean {
	return (
		token.startsWith("--") ||
		token.startsWith(".") ||
		(token.includes("/") && /[0-9-]/.test(token)) ||
		(/[0-9]/.test(token) && /[a-f]/.test(token))
	);
}

/** Deterministic facts extracted from records, shown in place of a collapsed cell's content. */
interface CellAnchors {
	tools: string;
	modified: string[];
	read: string[];
	paths: string[];
	commands: string[];
	metrics: string[];
	idents: string[];
	errors: string[];
}

function mineAnchors(records: readonly SmolscanRecord[]): CellAnchors {
	const toolCounts = new Map<string, number>();
	const modified = new Set<string>();
	const read = new Set<string>();
	const paths = new Set<string>();
	const metrics = new Set<string>();
	const idents = new Set<string>();
	const commands: string[] = [];
	const errors: string[] = [];
	const addPaths = (text: string) => {
		for (const m of text.matchAll(PATH_RE)) {
			if (paths.size >= 25) break;
			const p = m[0];
			if (p.length < 110 && !p.startsWith("//") && !p.includes("http")) paths.add(p);
		}
	};
	const addMetrics = (text: string) => {
		for (const m of text.matchAll(METRIC_RE)) {
			if (metrics.size >= 14) break;
			metrics.add(collapseWs(m[0]));
		}
	};
	const addIdents = (text: string, accept: (token: string) => boolean) => {
		for (const m of text.matchAll(IDENT_RE)) {
			if (idents.size >= 18) break;
			if (accept(m[0])) idents.add(m[0]);
		}
	};

	for (const r of records) {
		if (r.kind === "call") {
			const args = r.args ?? {};
			const tool = r.tool ?? "tool";
			toolCounts.set(tool, (toolCounts.get(tool) ?? 0) + 1);
			const touched = touchedPaths(r.tool, args);
			if (touched.read) read.add(touched.read);
			for (const p of touched.modified) modified.add(p);
			if (tool === "bash" && typeof args.command === "string" && commands.length < 6) {
				commands.push(clip(collapseWs(args.command), 140));
			}
			const argText = JSON.stringify(args);
			addPaths(argText);
			addIdents(argText, isArgIdent);
		} else if (r.kind === "result") {
			// Scan head and tail only: giant dumps repeat themselves and would dominate scan time.
			const sample = r.text.length > 24_000 ? `${r.text.slice(0, 14_000)}\n${r.text.slice(-10_000)}` : r.text;
			if (r.isError && errors.length < 4) {
				const line = firstLine(sample);
				if (line) errors.push(`${r.tool ?? "tool"}: ${clip(line, 160)}`);
			}
			addPaths(sample);
			addMetrics(sample);
			addIdents(sample, isOutputIdent);
		} else if (r.kind === "assistant") {
			addPaths(r.text);
			addMetrics(r.text);
		}
	}
	for (const p of modified) paths.delete(p);
	for (const p of read) paths.delete(p);

	return {
		tools: [...toolCounts]
			.sort((a, b) => b[1] - a[1])
			.slice(0, 6)
			.map(([tool, n]) => `${tool}×${n}`)
			.join(", "),
		modified: [...modified],
		read: [...read],
		paths: [...paths],
		commands,
		metrics: [...metrics],
		idents: [...idents],
		errors,
	};
}

/** Files read and modified across `turns`, in first-touch order. */
function collectTouchedFiles(turns: readonly SmolscanTurn[]): { read: string[]; modified: string[] } {
	const read = new Set<string>();
	const modified = new Set<string>();
	for (const t of turns) {
		for (const r of t.records) {
			if (r.kind !== "call") continue;
			const touched = touchedPaths(r.tool, r.args ?? {});
			if (touched.read) read.add(touched.read);
			for (const p of touched.modified) modified.add(p);
		}
	}
	return { read: [...read], modified: [...modified] };
}

/** Render a long file list grouped by parent directory so hundreds of edits stay listable. */
function formatFileList(files: readonly string[]): string {
	if (files.length === 0) return "(none)";
	if (files.length <= 35) return files.join(", ");
	const byDir = new Map<string, string[]>();
	for (const file of files) {
		const slash = file.lastIndexOf("/");
		const dir = slash > 0 ? file.slice(0, slash) : ".";
		const names = byDir.get(dir) ?? [];
		names.push(slash > 0 ? file.slice(slash + 1) : file);
		byDir.set(dir, names);
	}
	return [...byDir]
		.map(([dir, names]) =>
			names.length <= 5
				? `${dir}/{${names.join(",")}}`
				: `${dir}/{${names.slice(0, 5).join(",")},+${names.length - 5}}`,
		)
		.join("; ");
}

const CHECK_COMMAND_RE = /\b(?:test|check|build|bench|lint|commit|push|deploy|release)\b/i;
const OUTCOME_LINE_RE = /\b(?:test result:|passed|failed|error|exit code|commit|checkout)\b/i;

/** Deterministic session ledger: touched files, check/commit commands with outcomes, and tool errors. */
function buildLedger(compacted: readonly SmolscanTurn[], files: { read: string[]; modified: string[] }): string {
	const checks: string[] = [];
	const errors: string[] = [];
	for (const t of compacted) {
		const records = t.records;
		for (let i = 0; i < records.length; i++) {
			const r = records[i];
			if (r.kind === "call" && r.tool === "bash" && typeof r.args?.command === "string") {
				const command = collapseWs(r.args.command);
				if (!CHECK_COMMAND_RE.test(command)) continue;
				const next = records[i + 1];
				let outcome = "";
				if (next?.kind === "result" && next.text) {
					const lines = next.text.split("\n");
					outcome = clip(collapseWs(lines.findLast(line => OUTCOME_LINE_RE.test(line)) ?? lines[0] ?? ""), 140);
				}
				checks.push(`Turn #${t.turn}: \`${clip(command, 110)}\`${outcome ? ` → ${outcome}` : ""}`);
			} else if (r.kind === "result" && r.isError) {
				const line = firstLine(r.text);
				if (line) errors.push(`Turn #${t.turn} (${r.tool ?? "tool"}): ${clip(line, 150)}`);
			}
		}
	}
	const lines = [
		"## Session Ledger",
		`- **Modified files (${files.modified.length}):** ${formatFileList(files.modified)}`,
		`- **Read files (${files.read.length}, most recent):** ${files.read.length > 0 ? files.read.slice(-40).join(", ") : "(none)"}`,
	];
	if (checks.length > 0) lines.push(`- **Checks & commits:**\n  - ${checks.slice(-10).join("\n  - ")}`);
	if (errors.length > 0) lines.push(`- **Recent tool errors:**\n  - ${errors.slice(-5).join("\n  - ")}`);
	return lines.join("\n");
}

const CALL_ARG_KEYS = [
	"path",
	"file_path",
	"command",
	"pattern",
	"query",
	"url",
	"i",
	"title",
	"input",
	"content",
	"code",
];

function formatCall(r: SmolscanRecord, maxChars = 320): string {
	const args = r.args ?? {};
	const parts: string[] = [];
	for (const key of CALL_ARG_KEYS) {
		const value = args[key];
		if (value === undefined || value === null) continue;
		const text = collapseWs(typeof value === "string" ? value : JSON.stringify(value));
		parts.push(`${key}=${JSON.stringify(clip(text, 180))}`);
	}
	return `[CALL ${r.tool ?? "tool"}(${clip(parts.length > 0 ? parts.join(", ") : JSON.stringify(args), maxChars)})]`;
}

/** Render one cell for the `@smol` prompt: open content (capped) or deterministic anchors. */
function renderCellForPrompt(cell: SmolscanCell, openCap: number): string {
	const header = `<cell id="${cell.key}" turn="${cell.turn}" kind="${cell.kind}" tok="${estimateTokens(cell.chars)}">`;
	if (!cell.collapsed) {
		const lines = cell.records.map(r => {
			switch (r.kind) {
				case "user":
					return `U: ${r.text}`;
				case "assistant":
					return `A: ${r.text.trim()}`;
				case "call":
					return formatCall(r, 220);
				case "result":
					return `R(${r.tool ?? ""}${r.isError ? " ERR" : ""}): ${headTail(r.text, 1_700, 0.65)}`;
			}
		});
		return `${header}\n${headTail(lines.join("\n"), openCap, 0.58)}\n</cell>`;
	}
	if (cell.kind !== "tools") {
		const text = cell.records.map(r => `${r.kind === "user" ? "U" : "A"}: ${r.text}`).join("\n");
		return `${header}\n[COLLAPSED DIALOGUE]\n${headTail(text, 6_400, 0.56)}\n</cell>`;
	}
	const a = mineAnchors(cell.records);
	const lines = [`[COLLAPSED TOOLS — ${cell.records.filter(r => r.kind === "call").length} calls: ${a.tools}]`];
	if (a.modified.length > 0) lines.push(`Modified: ${a.modified.slice(0, 20).join(", ")}`);
	if (a.read.length > 0) lines.push(`Read: ${a.read.slice(0, 16).join(", ")}`);
	if (a.paths.length > 0) lines.push(`Paths in output: ${a.paths.slice(0, 12).join(", ")}`);
	if (a.commands.length > 0) lines.push(`Commands: ${a.commands.slice(0, 5).join(" ; ")}`);
	if (a.metrics.length > 0) lines.push(`Numbers: ${a.metrics.join(", ")}`);
	if (a.idents.length > 0) lines.push(`Flags/IDs: ${a.idents.join(", ")}`);
	if (a.errors.length > 0) lines.push(`Errors: ${a.errors.join(" | ")}`);
	return `${header}\n${lines.join("\n")}\n</cell>`;
}

const QUERY_STOP_WORDS: Record<string, true> = {
	the: true,
	and: true,
	for: true,
	that: true,
	this: true,
	with: true,
	from: true,
	what: true,
	when: true,
	where: true,
	which: true,
	have: true,
	has: true,
	had: true,
	can: true,
	you: true,
	lets: true,
	let: true,
	now: true,
	still: true,
	also: true,
	just: true,
	into: true,
	about: true,
	there: true,
	their: true,
	they: true,
	would: true,
	could: true,
	should: true,
	make: true,
	more: true,
	one: true,
	thing: true,
	pretty: true,
	bad: true,
	why: true,
	how: true,
	did: true,
	not: true,
	all: true,
	are: true,
	was: true,
	were: true,
};

/** Distinctive lowercase terms of the followup, used to keep matching parts of trimmed tool output. */
function extractQueryTerms(query: string): string[] {
	const terms = new Set<string>();
	for (const word of query.match(/[A-Za-z0-9_./-]{3,}/g) ?? []) {
		const term = word.toLowerCase();
		if (!QUERY_STOP_WORDS[term]) terms.add(term);
		if (terms.size >= 24) break;
	}
	return [...terms];
}

/** A tool call paired with its result (or an orphan result). */
interface ToolUnit {
	index: number;
	call: string;
	result: string;
	isError: boolean;
	isEdit: boolean;
	hits: number;
}

/** Trim a tool result to `cap`, keeping head, tail, and the first mid-body window matching a query term. */
function trimResult(text: string, cap: number, queryTerms: readonly string[]): string {
	if (text.length <= cap) return text;
	let window = "";
	const lower = text.toLowerCase();
	for (const term of queryTerms) {
		const pos = lower.indexOf(term);
		if (pos > cap * 0.5 && pos < text.length - cap * 0.35) {
			window = `\n…[match ${term}]…\n${text.slice(Math.max(0, pos - 220), pos + 380)}`;
			break;
		}
	}
	const room = Math.max(160, cap - window.length - 40);
	const head = Math.floor(room * 0.62);
	return `${text.slice(0, head)}${window}\n…[trimmed ${text.length - room} chars]…\n${text.slice(text.length - (room - head))}`;
}

function renderToolUnit(unit: ToolUnit, body: string, gap: string): string {
	const lines: string[] = [];
	if (gap) lines.push(gap);
	if (unit.call) lines.push(unit.call);
	if (unit.result) lines.push(unit.isError ? "[RESULT ERROR]" : "[RESULT]", body);
	return lines.join("\n");
}

/**
 * Render records verbatim within `budget` characters. Prose is kept whole when it fits; tool output
 * that does not fit keeps the units scoring highest on query matches, errors, edits, and recency,
 * with per-result caps weighted the same way.
 */
function renderVerbatim(
	records: readonly SmolscanRecord[],
	budget: number,
	label: string,
	queryTerms: readonly string[],
): string {
	const parts = new Map<number, string>();
	const prose: Array<{ index: number; text: string }> = [];
	const units: ToolUnit[] = [];
	for (let i = 0; i < records.length; i++) {
		const r = records[i];
		if (r.kind === "user" || r.kind === "assistant") {
			prose.push({ index: i, text: `[${r.kind === "user" ? "USER" : "ASSISTANT"}]\n${r.text}` });
			continue;
		}
		const index = i;
		let result: SmolscanRecord | undefined = r.kind === "result" ? r : undefined;
		if (r.kind === "call" && records[i + 1]?.kind === "result") {
			result = records[i + 1];
			i++;
		}
		const call = r.kind === "call" ? formatCall(r) : "";
		const resultText = result?.text ?? "";
		const hay = `${call}\n${resultText.slice(0, 16_000)}`.toLowerCase();
		units.push({
			index,
			call,
			result: resultText,
			isError: result?.isError === true,
			isEdit: r.tool === "edit" || r.tool === "write",
			hits: queryTerms.filter(term => hay.includes(term)).length,
		});
	}

	const proseChars = label.length + prose.reduce((total, p) => total + p.text.length + 2, 0);
	const proseCap = Math.max(1_500, Math.floor(budget * 0.7));
	for (const p of prose) {
		const trim = proseChars > budget && p.text.length > Math.max(2_000, proseCap);
		parts.set(p.index, trim ? headTail(p.text, proseCap, 0.6) : p.text);
	}

	let summary = "";
	let room = Math.max(0, budget - proseChars);
	if (units.length > 0 && room <= 300) {
		const a = mineAnchors(records);
		const edited = a.modified.length > 0 ? ` · edited: ${a.modified.slice(0, 12).join(", ")}` : "";
		parts.set(units[0].index, `[${units.length} tool calls (${a.tools})${edited}]`);
	} else if (units.reduce((total, u) => total + u.call.length + u.result.length + 24, 0) <= room) {
		for (const u of units) parts.set(u.index, renderToolUnit(u, u.result, ""));
	} else if (units.length > 0) {
		const n = units.length;
		const maxUnits = Math.min(n, Math.max(8, Math.floor(room / 700)));
		const chosen = units
			.map((u, k) => ({
				k,
				score:
					u.hits * 3 +
					(u.isError ? 2 : 0) +
					(u.isEdit ? 1.2 : 0) +
					(k / Math.max(1, n - 1)) * 1.5 +
					(k < 4 ? 0.5 : 0),
			}))
			.sort((a, b) => b.score - a.score)
			.slice(0, maxUnits)
			.map(x => x.k)
			.sort((a, b) => a - b);
		if (chosen.length < n * 0.7) {
			const a = mineAnchors(records);
			const bits = [`[Tool summary across ${n} calls: ${a.tools}`];
			if (a.modified.length > 0) bits.push(`edited: ${a.modified.slice(0, 25).join(", ")}`);
			if (a.metrics.length > 0) bits.push(`numbers: ${a.metrics.slice(0, 10).join(", ")}`);
			summary = `${bits.join(" | ")}]`;
			room = Math.max(0, room - summary.length - 4);
		}
		const weight = (u: ToolUnit) => 1 + u.hits * 1.5 + (u.isError ? 1 : 0);
		const pool = Math.max(0, room - chosen.reduce((total, k) => total + units[k].call.length + 20, 0));
		const totalWeight = chosen.reduce((total, k) => total + weight(units[k]), 0) || 1;
		let prev = -1;
		for (const k of chosen) {
			const u = units[k];
			const cap = Math.max(220, Math.min(8_000, Math.floor(pool * (weight(u) / totalWeight))));
			const gap = prev >= 0 && k > prev + 1 ? `… [${k - prev - 1} tool calls omitted] …` : "";
			prev = k;
			parts.set(u.index, renderToolUnit(u, trimResult(u.result, cap, queryTerms), gap));
		}
	}

	const ordered = [...parts].sort((a, b) => a[0] - b[0]).map(([, text]) => text);
	if (summary) ordered.unshift(summary);
	return `${label}\n${ordered.join("\n\n")}`;
}

/** A standalone 6-character token, possibly a cell key. */
const KEY_TOKEN_RE = /(?<![0-9a-z])[0-9a-z]{6}(?![0-9a-z])/gi;

/**
 * Parse `@smol`'s keep marks: `<key>` keeps a cell verbatim; `<key>="<JSON string>"` or
 * `<key>=<note>` keeps it as that note.
 *
 * Never fails: the first known key before any `=` counts, whatever decoration surrounds it
 * (bullets, backticks, `<key>`, an echoed `<cell id="key">`, a leading turn number); a quoted note
 * without `=` counts as a note; malformed JSON notes are kept verbatim; other text after a key (e.g.
 * a comment) is ignored; lines without a known key are skipped; keys match case-insensitively; the
 * first mark per cell wins. Returns marks keyed by cell id; unlisted cells are absent (dropped).
 */
export function parseSmolscanMarks(
	rawText: string,
	cellIdByKey: ReadonlyMap<string, number>,
): Map<number, SmolscanMark> {
	const marks = new Map<number, SmolscanMark>();
	for (const rawLine of rawText.split(/\r?\n/)) {
		// An echoed `<cell id="…">` tag carries an `=` that is not a note separator.
		const line = rawLine.replace(/^\s*<cell\s+id\s*=\s*/i, "");
		const firstEquals = line.indexOf("=");
		let id: number | undefined;
		let restStart = 0;
		for (const m of line.matchAll(KEY_TOKEN_RE)) {
			if (firstEquals >= 0 && m.index > firstEquals) break;
			id = cellIdByKey.get(m[0].toLowerCase());
			if (id === undefined) continue;
			restStart = m.index + m[0].length;
			break;
		}
		if (id === undefined || marks.has(id)) continue;
		const rest = line
			.slice(restStart)
			.replace(/^["'`\]]?>?/, "")
			.trim();
		const raw = rest.startsWith("=") ? rest.slice(1).trim() : rest.startsWith('"') ? rest : "";
		let note = raw;
		if (raw.startsWith('"')) {
			try {
				const parsed: unknown = JSON.parse(raw);
				if (typeof parsed === "string") note = parsed;
			} catch {
				// Malformed JSON: keep the note exactly as written.
			}
		}
		note = note.trim();
		marks.set(id, note ? { note: note.slice(0, MAX_NOTE_CHARS) } : {});
	}
	return marks;
}

/** Deterministic marks when `@smol` fails: keep the newest dialogue (and the newest tool cells) that fit. */
function fallbackMarks(cells: readonly SmolscanCell[], charBudget: number): Map<number, SmolscanMark> {
	const marks = new Map<number, SmolscanMark>();
	let left = charBudget * 0.8;
	for (let i = cells.length - 1; i >= 0; i--) {
		const cell = cells[i];
		const isTools = cell.kind === "tools";
		const cost = Math.min(cell.chars, isTools ? 40_000 : 20_000);
		if (cost < left && (!isTools || i >= cells.length - 3)) {
			marks.set(cell.id, {});
			left -= cost;
		}
	}
	return marks;
}

/**
 * Assemble the marked transcript within `charBudget` characters: ledger header, then cells in
 * order — kept cells verbatim (dialogue sized first so prose is never starved by tool dumps),
 * notes, and consecutive unmarked (dropped) cells folded into one stub carrying `recoverHint`.
 */
function assembleSmolscanSummary(
	cells: readonly SmolscanCell[],
	marks: ReadonlyMap<number, SmolscanMark>,
	header: string,
	charBudget: number,
	queryTerms: readonly string[],
	recoverHint: string,
): { summary: string; keptCells: number[]; rewrittenCells: number[] } {
	const isDrop = (cell: SmolscanCell) => !marks.has(cell.id);
	const fixed = new Map<number, string>();
	const kept: SmolscanCell[] = [];
	const rewrittenCells: number[] = [];
	for (let i = 0; i < cells.length;) {
		const cell = cells[i];
		const mark = marks.get(cell.id);
		if (!mark) {
			let j = i;
			let chars = cell.chars;
			while (j + 1 < cells.length && isDrop(cells[j + 1])) {
				j++;
				chars += cells[j].chars;
			}
			const last = cells[j];
			const label =
				i === j
					? `Cell #${cell.id} (turn #${cell.turn} ${cell.kind})`
					: `Cells #${cell.id}–#${last.id} (turns #${cell.turn}–#${last.turn})`;
			fixed.set(cell.id, `- [${label} omitted, ~${estimateTokens(chars).toLocaleString()} tok${recoverHint}]`);
			i = j + 1;
			continue;
		}
		if (mark.note) {
			rewrittenCells.push(cell.id);
			fixed.set(cell.id, `### Turn #${cell.turn} · ${cell.kind} [cell #${cell.id}, rewritten]\n${mark.note}`);
		} else {
			kept.push(cell);
		}
		i++;
	}

	const head = `${header}\n\n## Marked Transcript`;
	const fixedChars = head.length + [...fixed.values()].reduce((total, text) => total + text.length + 2, 0);
	const pool = Math.max(8_000, charBudget - fixedChars - 120);
	const rendered = new Map<number, string>();
	let dialogueUsed = 0;
	for (const cell of kept) {
		if (cell.kind === "tools") continue;
		const cap = Math.min(28_000, Math.max(4_000, Math.floor((pool - dialogueUsed) * 0.6)));
		const label = `### Turn #${cell.turn}${cell.kind === "dialogue" ? " · dialogue" : ""} [cell #${cell.id}, verbatim]`;
		const text = renderVerbatim(cell.records, cap, label, queryTerms);
		rendered.set(cell.id, text);
		dialogueUsed += text.length + 2;
	}
	const toolCells = kept.filter(cell => cell.kind === "tools");
	const toolPool = Math.max(4_000, pool - dialogueUsed);
	const toolWeight = (cell: SmolscanCell) => Math.min(40_000, Math.max(3_000, cell.chars));
	const totalWeight = toolCells.reduce((total, cell) => total + toolWeight(cell), 0) || 1;
	for (const cell of toolCells) {
		const cap = Math.max(1_800, Math.floor(toolPool * (toolWeight(cell) / totalWeight)));
		const label = `### Turn #${cell.turn} · tools [cell #${cell.id}, verbatim]`;
		rendered.set(cell.id, renderVerbatim(cell.records, cap, label, queryTerms));
	}

	const sections: string[] = [];
	for (const cell of cells) {
		const text = rendered.get(cell.id) ?? fixed.get(cell.id);
		if (text) sections.push(text);
	}
	let summary = `${head}\n\n${sections.join("\n\n")}`;
	if (summary.length > charBudget) {
		// Over budget: keep the ledger and the newest sections, trim the oldest material.
		const tail = sections.slice(-2).join("\n\n");
		const prefixCap = charBudget - tail.length - 80;
		summary =
			prefixCap > head.length + 500
				? `${`${head}\n\n${sections.slice(0, -2).join("\n\n")}`.slice(0, prefixCap)}\n\n…[trimmed to budget]…\n\n${tail}`
				: summary.slice(0, charBudget);
	}
	return { summary: summary.toWellFormed(), keptCells: kept.map(cell => cell.id), rewrittenCells };
}

/** Build the full recovery artifact body for the compacted turns. */
function renderSmolscanArtifact(turns: readonly SmolscanTurn[]): string {
	const parts: string[] = [];
	for (const t of turns) {
		parts.push(`=== Turn #${t.turn} (~${t.tokens} tok) ===`);
		for (const r of t.records) {
			if (r.kind === "call") parts.push(`[call ${r.tool}] ${JSON.stringify(r.args ?? {})}`);
			else if (r.kind === "result") parts.push(`[toolResult:${r.tool}${r.isError ? " error" : ""}]\n${r.text}`);
			else if (r.text) parts.push(`[${r.kind}]\n${r.text}`);
		}
		parts.push("");
	}
	return parts.join("\n");
}

/**
 * Execute end-to-end `@smol` line-protocol compaction.
 *
 * Keeps the final user turn intact at `firstKeptEntryId` and replaces all earlier turns with the
 * marked transcript inside `CompactionResult.summary`. Falls back to deterministic marks when the
 * `@smol` reply marks no cell; propagates `@smol` call failures. Returns `undefined` when there
 * are fewer than 2 turns or the call was aborted.
 */
export async function runSmolscanCompaction(options: RunSmolscanOptions): Promise<CompactionResult | undefined> {
	const targetTokens = options.targetTokens ?? DEFAULT_SMOLSCAN_TARGET_TOKENS;
	const { turns, tokensBefore } = groupSmolscanTurns(
		options.entries,
		options.tokenizer,
		options.keepBoundaryId,
		options.keepEntryId,
	);
	if (turns.length < 2) return undefined;

	const tail = turns[turns.length - 1];
	const compacted = turns.slice(0, -1);
	const summaryBudget = Math.max(
		6_000,
		Math.min(
			targetTokens - Math.min(tail.tokens, Math.floor(targetTokens * 0.4)),
			(options.roomTokens ?? Number.POSITIVE_INFINITY) - tail.tokens,
		),
	);
	const charBudget = Math.floor(summaryBudget * CHARS_PER_TOKEN);
	const cells = buildCells(compacted);
	const files = collectTouchedFiles(turns);
	const ledger = buildLedger(compacted, files);
	const query = options.query?.trim() || undefined;
	const queryTerms = query ? extractQueryTerms(query) : [];
	const liveDialogue = tail.records
		.filter(r => r.kind === "user" || r.kind === "assistant")
		.map(r => `${r.kind === "user" ? "U" : "A"}: ${r.text}`)
		.join("\n");
	const openCap = cells.length > 48 ? 4_500 : 7_500;
	const promptText = prompt.render(smolscanMarkPrompt, {
		query,
		ledger,
		liveTurn: liveDialogue ? headTail(liveDialogue, LIVE_TURN_PROMPT_CHARS, 0.4) : undefined,
		cells: cells.map(cell => renderCellForPrompt(cell, openCap)).join("\n\n"),
		cellCount: cells.length,
		keepTokens: Math.floor(summaryBudget * 0.8),
	});

	const complete = options.completeImpl ?? completeSimple;
	const reply = await complete(
		options.smolModel,
		{ messages: [{ role: "user", content: [{ type: "text", text: promptText }], timestamp: Date.now() }] },
		{
			apiKey: options.apiKey,
			reasoning: options.reasoning,
			signal: options.signal,
			oneOff: true,
		},
	);
	options.onAttempt?.(reply);
	if (reply.stopReason === "aborted") return undefined;
	if (reply.stopReason === "error") {
		throw new Error(reply.errorMessage?.trim() || "smolscan model call failed");
	}
	const text = reply.content
		.filter((b): b is { type: "text"; text: string } => b.type === "text")
		.map(b => b.text)
		.join("\n");
	let marks = parseSmolscanMarks(text, new Map(cells.map(cell => [cell.key, cell.id])));

	const usedFallback = marks.size === 0;
	if (usedFallback) marks = fallbackMarks(cells, charBudget);

	let artifactId = options.artifactId;
	if (!artifactId && options.saveArtifact) {
		try {
			artifactId = await options.saveArtifact(renderSmolscanArtifact(compacted));
		} catch (error) {
			logger.warn("smolscan failed to save recovery artifact", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	const header = artifactId ? `${ledger}\n- **Full archived turns:** ${spillUrl(artifactId)}` : ledger;
	const recoverHint = artifactId ? ` — recover: ${spillUrl(artifactId)}` : "";

	let assembled = assembleSmolscanSummary(cells, marks, header, charBudget, queryTerms, recoverHint);
	let tokensAfter = options.tokenizer.countTokens(assembled.summary);
	if (tokensAfter > summaryBudget) {
		// Dense text (JSON, code) runs below the chars-per-token estimate; shrink once to the measured ratio.
		const scaled = Math.floor(charBudget * (summaryBudget / tokensAfter) * 0.95);
		assembled = assembleSmolscanSummary(cells, marks, header, scaled, queryTerms, recoverHint);
		tokensAfter = options.tokenizer.countTokens(assembled.summary);
	}

	const details: SmolscanCompactionDetails = {
		readFiles: files.read.slice(0, MAX_LISTED_FILES),
		modifiedFiles: files.modified.slice(0, MAX_LISTED_FILES),
		smolscan: {
			model: `${options.smolModel.provider}/${options.smolModel.id}`,
			totalCells: cells.length,
			keptCells: assembled.keptCells,
			rewrittenCells: assembled.rewrittenCells,
			usedFallback,
			artifactId,
			tokensAfter: tokensAfter + tail.tokens,
		},
	};

	return {
		summary: assembled.summary,
		shortSummary: `Smolscan (${assembled.keptCells.length} kept + ${assembled.rewrittenCells.length} rewritten of ${cells.length} cells)`,
		firstKeptEntryId: tail.firstEntryId,
		tokensBefore,
		details,
	};
}
