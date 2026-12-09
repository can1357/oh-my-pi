/**
 * `@smol`-assisted extract-and-mark compaction driver (`smolscan`).
 *
 * Builds a deterministic chronological turn index and touched-files inventory
 * from the active branch, asks the fast `@smol` role to select which earlier
 * turns to preserve verbatim (`keep_verbatim`) plus concise grounded extracts
 * (`extracts`) and a bounded `working_state` brief tailored to the followup
 * query, then assembles a compact marked transcript delivered as a standard
 * `CompactionResult` with full raw-turn offload to a recovery artifact.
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
	type Model,
	type SimpleStreamOptions,
} from "@oh-my-pi/pi-ai";
import { logger, prompt, spillUrl } from "@oh-my-pi/pi-utils";
import smolscanMarkPrompt from "../../prompts/session/smolscan-mark.md" with { type: "text" };
import type { CompactionDriver } from "./types";

/** Default target token budget for `@smol` marked transcript assembly. */
export const DEFAULT_SMOLSCAN_TARGET_TOKENS = 40_000;

/** Cap on `@smol` marking output to prevent runaway JSON generation on huge sessions. */
const SMOLSCAN_MAX_OUTPUT_TOKENS = 2_500;
const SMOLSCAN_INDEX_CHAR_BUDGET = 60_000;
const SMOLSCAN_MAX_EXTRACTS = 12;
const SMOLSCAN_MAX_WORKING_STATE_CHARS = 1_600;
const SMOLSCAN_MAX_NOTE_CHARS = 480;
const SMOLSCAN_MAX_VERBATIM_TURN_CHARS = 48_000;

/** Unified {@link CompactionDriver} descriptor for `@smol` extract-and-mark compaction (`smolscan`). */
export const smolscanCompactionDriver: CompactionDriver = {
	method: "smolscan",
	requiresWarmPrefix: false,
	canRun: () => true,
};

/** One user turn grouped from the active branch for `@smol` indexing and verbatim delivery. */
export interface SmolscanTurn {
	/** 1-based user turn number (0 for preamble before the first user message). */
	turn: number;
	entries: SessionEntry[];
	firstEntryId: string;
	tokens: number;
	userPreview: string;
	assistantHead: string;
	assistantTail: string;
	tools: string[];
	errors: string[];
	readFiles: string[];
	modifiedFiles: string[];
	hasError: boolean;
}

/** Structured marking plan emitted by `@smol` (or produced by deterministic fallback). */
export interface SmolscanMarkPlan {
	workingState: string;
	keepVerbatim: number[];
	extracts: Array<{ turn: number; note: string }>;
	usedFallback: boolean;
}

/** Details stored alongside a `smolscan` compaction entry. */
export interface SmolscanCompactionDetails {
	readFiles: string[];
	modifiedFiles: string[];
	smolscan: {
		model: string;
		totalTurns: number;
		keptTurns: number[];
		extractedTurns: number[];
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
	/** Entry ID of the latest compaction boundary (`firstKeptEntryId`). */
	keepBoundaryId?: string;
	/** Followup query or focus text guiding `@smol` selection. */
	query?: string;
	/** Target delivered token budget for the marked transcript (default 40k). */
	targetTokens?: number;
	/** Persisted recovery artifact ID holding dropped/summarized full turns. */
	artifactId?: string;
	/** Callback invoked with the raw offload text when an artifact needs to be written. */
	saveArtifact?: (text: string) => Promise<string | undefined>;
	signal?: AbortSignal;
	completeImpl?: SmolscanCompleteFn;
	onAttempt?: (message: AssistantMessage) => void;
}

function collapseWs(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function entryText(entry: SessionEntry): string {
	if (entry.type === "message") {
		if (!("content" in entry.message)) return "";
		const content = entry.message.content;
		if (typeof content === "string") return content;
		if (!Array.isArray(content)) return "";
		const parts: string[] = [];
		for (const block of content) {
			if (block.type === "text" && block.text) parts.push(block.text);
		}
		return parts.join("\n");
	}
	if (entry.type === "custom_message") {
		if (typeof entry.content === "string") return entry.content;
		return entry.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
			.map(b => b.text)
			.join("\n");
	}
	return "";
}

function extractCallFilePaths(name: string, rawArgs: unknown): { read: string[]; modified: string[]; tag: string } {
	const read: string[] = [];
	const modified: string[] = [];
	if (!rawArgs || typeof rawArgs !== "object") return { read, modified, tag: name };
	const args = rawArgs as Record<string, unknown>;
	const primary = args.path ?? args.command ?? args.pattern ?? args.query ?? args.file ?? args.url;
	const summary = typeof primary === "string" ? collapseWs(primary).slice(0, 64) : "";
	if (name === "read" && typeof args.path === "string" && args.path.trim()) {
		read.push(args.path.trim());
	} else if (name === "write" && typeof args.path === "string" && args.path.trim()) {
		modified.push(args.path.trim());
	} else if (name === "edit") {
		if (typeof args.path === "string" && args.path.trim()) modified.push(args.path.trim());
		if (typeof args.input === "string") {
			for (const m of args.input.matchAll(/^\*\*\* (?:Edit|Add|Delete|Update) File:\s*(.+)$/gm)) {
				const p = m[1]?.trim();
				if (p) modified.push(p);
			}
		}
	}
	return { read, modified, tag: summary ? `${name}(${summary})` : name };
}

/** Group branch entries (after `keepBoundaryId`) into chronological user turns with deterministic metadata. */
export function groupSmolscanTurns(
	entries: readonly SessionEntry[],
	tokenizer: Tokenizer,
	keepBoundaryId?: string,
): { turns: SmolscanTurn[]; tokensBefore: number; readFiles: string[]; modifiedFiles: string[] } {
	const boundaryIndex =
		keepBoundaryId === undefined
			? 0
			: Math.max(
					0,
					entries.findIndex(entry => entry.id === keepBoundaryId),
				);
	const turns: SmolscanTurn[] = [];
	const allRead = new Set<string>();
	const allMod = new Set<string>();
	let tokensBefore = 0;
	let current: SmolscanTurn | undefined;
	let currentTurnNum = 0;

	const openTurn = (turnNum: number, firstId: string): SmolscanTurn => {
		const t: SmolscanTurn = {
			turn: turnNum,
			entries: [],
			firstEntryId: firstId,
			tokens: 0,
			userPreview: "",
			assistantHead: "",
			assistantTail: "",
			tools: [],
			errors: [],
			readFiles: [],
			modifiedFiles: [],
			hasError: false,
		};
		turns.push(t);
		return t;
	};

	for (let i = boundaryIndex; i < entries.length; i++) {
		const entry = entries[i];
		const tok = estimateShakeEntryTokens(entry, tokenizer);
		tokensBefore += tok;

		if (entry.type === "message" && entry.message.role === "user") {
			currentTurnNum++;
			current = openTurn(currentTurnNum, entry.id);
		} else if (!current) {
			current = openTurn(0, entry.id);
		}
		current.entries.push(entry);
		current.tokens += tok;

		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "user") {
			const txt = collapseWs(entryText(entry));
			if (txt) current.userPreview = current.userPreview ? `${current.userPreview} ${txt}` : txt;
		} else if (msg.role === "assistant") {
			const txt = collapseWs(entryText(entry));
			if (txt) {
				if (!current.assistantHead) current.assistantHead = txt;
				current.assistantTail = txt;
			}
			for (const block of msg.content) {
				if (block.type !== "toolCall") continue;
				const { read, modified, tag } = extractCallFilePaths(block.name, block.arguments);
				if (!current.tools.includes(tag) && current.tools.length < 24) current.tools.push(tag);
				for (const p of read) {
					allRead.add(p);
					if (!current.readFiles.includes(p)) current.readFiles.push(p);
				}
				for (const p of modified) {
					allMod.add(p);
					if (!current.modifiedFiles.includes(p)) current.modifiedFiles.push(p);
				}
			}
		} else if (msg.role === "toolResult" && msg.isError) {
			current.hasError = true;
			const firstLine = collapseWs(entryText(entry).split("\n")[0] ?? "").slice(0, 140);
			if (firstLine && current.errors.length < 4) current.errors.push(`${msg.toolName}: ${firstLine}`);
		}
	}

	return {
		turns,
		tokensBefore,
		readFiles: [...allRead].slice(0, 80),
		modifiedFiles: [...allMod].slice(0, 80),
	};
}

/** Build the compact chronological turn index shown to `@smol`. */
export function buildSmolscanTurnIndex(
	turns: readonly SmolscanTurn[],
	charBudget = SMOLSCAN_INDEX_CHAR_BUDGET,
): string {
	if (turns.length === 0) return "";
	const perTurn = Math.max(240, Math.min(1_800, Math.floor(charBudget / turns.length)));
	const lines: string[] = [];
	for (const t of turns) {
		const userCap = Math.floor(perTurn * 0.25);
		const asstCap = Math.floor(perTurn * 0.42);
		const parts: string[] = [`[Turn #${t.turn} ~${t.tokens} tok]`];
		if (t.userPreview) {
			parts.push(
				`User: ${t.userPreview.length <= userCap ? t.userPreview : `${t.userPreview.slice(0, userCap - 1)}…`}`,
			);
		}
		if (t.assistantHead) {
			const combined =
				t.assistantTail && t.assistantTail !== t.assistantHead
					? `${t.assistantHead.slice(0, Math.floor(asstCap * 0.55))} … ${t.assistantTail.slice(-Math.floor(asstCap * 0.4))}`
					: t.assistantHead;
			parts.push(`Assistant: ${combined.length <= asstCap ? combined : `${combined.slice(0, asstCap - 1)}…`}`);
		}
		if (t.modifiedFiles.length > 0) parts.push(`Edited: ${t.modifiedFiles.slice(0, 12).join(", ")}`);
		if (t.tools.length > 0) parts.push(`Tools: ${t.tools.slice(0, 12).join(", ")}`);
		if (t.errors.length > 0) parts.push(`Errors: ${t.errors.join("; ")}`);
		const row = parts.join(" | ");
		lines.push((row.length <= perTurn ? row : `${row.slice(0, perTurn - 1)}…`).toWellFormed());
	}
	return lines.join("\n");
}

/** Parse `@smol`'s JSON response safely, enforcing hard caps and validating turn numbers. */
export function parseSmolscanResponse(rawText: string, validTurns: ReadonlySet<number>): SmolscanMarkPlan | undefined {
	const cleaned = rawText
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start < 0 || end <= start) return undefined;

	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned.slice(start, end + 1));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const obj = parsed as Record<string, unknown>;

	const workingState =
		typeof obj.working_state === "string" ? obj.working_state.trim().slice(0, SMOLSCAN_MAX_WORKING_STATE_CHARS) : "";

	const keepVerbatim: number[] = [];
	if (Array.isArray(obj.keep_verbatim)) {
		for (const item of obj.keep_verbatim) {
			const n = typeof item === "number" ? Math.trunc(item) : Number.parseInt(String(item), 10);
			if (Number.isFinite(n) && validTurns.has(n) && !keepVerbatim.includes(n)) keepVerbatim.push(n);
		}
	}

	const extracts: Array<{ turn: number; note: string }> = [];
	const seenExtract = new Set<number>();
	if (Array.isArray(obj.extracts)) {
		for (const item of obj.extracts) {
			if (extracts.length >= SMOLSCAN_MAX_EXTRACTS) break;
			if (!item || typeof item !== "object") continue;
			const rec = item as Record<string, unknown>;
			const n = typeof rec.turn === "number" ? Math.trunc(rec.turn) : Number.parseInt(String(rec.turn), 10);
			const note = typeof rec.note === "string" ? rec.note.trim().slice(0, SMOLSCAN_MAX_NOTE_CHARS) : "";
			if (Number.isFinite(n) && validTurns.has(n) && note && !seenExtract.has(n)) {
				seenExtract.add(n);
				extracts.push({ turn: n, note });
			}
		}
	}

	if (!workingState && keepVerbatim.length === 0 && extracts.length === 0) return undefined;
	return { workingState, keepVerbatim, extracts, usedFallback: false };
}

/** Deterministic fallback selection when `@smol` returns unparseable output: keep recent + error/edit turns. */
function buildFallbackPlan(turns: readonly SmolscanTurn[]): SmolscanMarkPlan {
	const ranked = turns
		.map((t, idx) => ({
			turn: t.turn,
			score:
				(idx / Math.max(1, turns.length - 1)) * 0.7 +
				(t.hasError ? 0.2 : 0) +
				(t.modifiedFiles.length > 0 ? 0.15 : 0),
		}))
		.sort((a, b) => b.score - a.score);
	return {
		workingState: "Fallback selection (preserved highest-priority recent, error, and modified-file turns verbatim).",
		keepVerbatim: ranked.slice(0, Math.min(6, ranked.length)).map(x => x.turn),
		extracts: [],
		usedFallback: true,
	};
}

/** Render one turn verbatim (capped so a single giant tool dump cannot blow the entire budget). */
function renderTurnVerbatim(turn: SmolscanTurn, maxChars: number): string {
	const chunks: string[] = [`### Turn #${turn.turn} (verbatim)`];
	let used = chunks[0].length;
	for (const entry of turn.entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		let line = "";
		if (msg.role === "user") {
			line = `**User:** ${entryText(entry)}`;
		} else if (msg.role === "assistant") {
			const parts: string[] = [];
			for (const b of msg.content) {
				if (b.type === "text" && b.text) parts.push(b.text);
				else if (b.type === "toolCall") {
					const { tag } = extractCallFilePaths(b.name, b.arguments);
					parts.push(`[call ${tag}]`);
				}
			}
			if (parts.length > 0) line = `**Assistant:** ${parts.join("\n")}`;
		} else if (msg.role === "toolResult") {
			if (msg.collapsedAt !== undefined) continue;
			const raw = entryText(entry);
			const clipped = raw.length > 4_000 ? `${raw.slice(0, 2_400)}\n…[truncated]\n${raw.slice(-1_200)}` : raw;
			line = `[result ${msg.toolName}${msg.isError ? " ERROR" : ""}]\n${clipped}`;
		}
		if (!line) continue;
		if (used + line.length + 2 > maxChars) {
			const room = Math.max(0, maxChars - used - 32);
			if (room > 120) chunks.push(`${line.slice(0, room)}\n…[turn clipped to budget]`);
			break;
		}
		chunks.push(line);
		used += line.length + 2;
	}
	return chunks.join("\n\n");
}

/** Build the full recovery artifact body for turns not kept wholly verbatim. */
function renderSmolscanArtifact(turns: readonly SmolscanTurn[]): string {
	const parts: string[] = [];
	for (const t of turns) {
		parts.push(`=== Turn #${t.turn} (~${t.tokens} tok) ===`);
		for (const entry of t.entries) {
			if (entry.type !== "message") continue;
			const text = entryText(entry);
			if (!text) continue;
			const role = entry.message.role === "toolResult" ? `toolResult:${entry.message.toolName}` : entry.message.role;
			parts.push(`[${role}]\n${text}`);
		}
		parts.push("");
	}
	return parts.join("\n");
}

/**
 * Assemble the final grounded marked transcript from `@smol`'s plan while
 * enforcing `targetTokens` and attaching recovery pointers to dropped turns.
 */
export function assembleSmolscanSummary(
	turnsToCompact: readonly SmolscanTurn[],
	plan: SmolscanMarkPlan,
	readFiles: readonly string[],
	modifiedFiles: readonly string[],
	tokenizer: Tokenizer,
	targetTokens: number,
	artifactId?: string,
): { summary: string; keptTurns: number[]; extractedTurns: number[]; tokensAfter: number } {
	const extractByTurn = new Map<number, string>();
	for (const e of plan.extracts) extractByTurn.set(e.turn, e.note);

	// Honor @smol's verbatim priority order within the token budget (reserving room for header + stubs).
	const headerParts: string[] = ["## Working State (Smolscan)"];
	if (plan.workingState) headerParts.push(plan.workingState);
	if (modifiedFiles.length > 0) headerParts.push(`**Modified files:** ${modifiedFiles.join(", ")}`);
	if (readFiles.length > 0) headerParts.push(`**Read files:** ${readFiles.slice(0, 40).join(", ")}`);
	if (artifactId) headerParts.push(`**Full archived turns:** ${spillUrl(artifactId)}`);
	const header = headerParts.join("\n\n");

	let budgetLeft = Math.max(4_000, targetTokens - tokenizer.countTokens(header) - turnsToCompact.length * 24);
	const keptSet = new Set<number>();
	const verbatimRendered = new Map<number, string>();
	const turnByNum = new Map(turnsToCompact.map(t => [t.turn, t]));

	for (const turnNum of plan.keepVerbatim) {
		const turn = turnByNum.get(turnNum);
		if (!turn) continue;
		const charCap = Math.min(SMOLSCAN_MAX_VERBATIM_TURN_CHARS, Math.max(4_000, budgetLeft * 3));
		const rendered = renderTurnVerbatim(turn, charCap);
		const cost = tokenizer.countTokens(rendered);
		if (cost > budgetLeft && keptSet.size > 0) continue;
		keptSet.add(turnNum);
		verbatimRendered.set(turnNum, rendered);
		budgetLeft = Math.max(0, budgetLeft - cost);
	}

	const sections: string[] = [header, "## Marked Transcript"];
	const extractedTurns: number[] = [];
	const recoverSuffix = artifactId ? ` — recover: ${spillUrl(artifactId)}` : "";

	for (const turn of turnsToCompact) {
		const verbatim = verbatimRendered.get(turn.turn);
		if (verbatim !== undefined) {
			sections.push(verbatim);
			continue;
		}
		const note = extractByTurn.get(turn.turn);
		if (note) {
			extractedTurns.push(turn.turn);
			const filesHint =
				turn.modifiedFiles.length > 0 ? ` [edited: ${turn.modifiedFiles.slice(0, 6).join(", ")}]` : "";
			sections.push(
				`### Turn #${turn.turn} (extracted)${filesHint}\n${note}${recoverSuffix ? `\n(${recoverSuffix.slice(3)})` : ""}`,
			);
			continue;
		}
		const toolHint = turn.tools.length > 0 ? ` · tools: ${turn.tools.slice(0, 6).join(", ")}` : "";
		const userShort = turn.userPreview ? ` "${turn.userPreview.slice(0, 90)}"` : "";
		sections.push(`- [Turn #${turn.turn} omitted (~${turn.tokens} tok)${userShort}${toolHint}${recoverSuffix}]`);
	}

	const summary = sections.join("\n\n");
	return {
		summary,
		keptTurns: [...keptSet].sort((a, b) => a - b),
		extractedTurns,
		tokensAfter: tokenizer.countTokens(summary),
	};
}

/**
 * Execute end-to-end `@smol`-assisted extract-and-mark compaction.
 *
 * Keeps the final user turn intact at `firstKeptEntryId` (when there are ≥2 turns)
 * and replaces all earlier turns with the grounded marked transcript inside
 * `CompactionResult.summary`. Returns `undefined` when there are fewer than 2
 * turns to compact.
 */
export async function runSmolscanCompaction(options: RunSmolscanOptions): Promise<CompactionResult | undefined> {
	const targetTokens = options.targetTokens ?? DEFAULT_SMOLSCAN_TARGET_TOKENS;
	const { turns, tokensBefore, readFiles, modifiedFiles } = groupSmolscanTurns(
		options.entries,
		options.tokenizer,
		options.keepBoundaryId,
	);
	if (turns.length < 2) return undefined;

	// Keep the latest turn live in history; compact turns [0 .. length - 2].
	const tailTurn = turns[turns.length - 1];
	const turnsToCompact = turns.slice(0, -1);
	const tailTokens = tailTurn.tokens;
	const summaryBudget = Math.max(6_000, targetTokens - Math.min(tailTokens, Math.floor(targetTokens * 0.4)));

	const turnIndex = buildSmolscanTurnIndex(turnsToCompact);
	const promptText = prompt.render(smolscanMarkPrompt, {
		query: options.query?.trim() || undefined,
		modifiedFiles: modifiedFiles.length > 0 ? modifiedFiles.join(", ") : "(none)",
		readFiles: readFiles.length > 0 ? readFiles.slice(0, 40).join(", ") : "(none)",
		turnIndex,
		maxKeepTokens: Math.max(4_000, Math.floor(summaryBudget * 0.75)),
	});

	const complete = options.completeImpl ?? completeSimple;
	let plan: SmolscanMarkPlan | undefined;
	try {
		const reply = await complete(
			options.smolModel,
			{
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: promptText }],
						timestamp: Date.now(),
					},
				],
			},
			{
				apiKey: options.apiKey,
				maxTokens: SMOLSCAN_MAX_OUTPUT_TOKENS,
				signal: options.signal,
			},
		);
		options.onAttempt?.(reply);
		if (reply.stopReason === "aborted") return undefined;
		const text = reply.content
			.filter((b): b is { type: "text"; text: string } => b.type === "text")
			.map(b => b.text)
			.join("\n");
		const validTurns = new Set(turnsToCompact.map(t => t.turn));
		plan = parseSmolscanResponse(text, validTurns);
	} catch (error) {
		if (options.signal?.aborted) throw error;
		logger.warn("smolscan model call failed; falling back to deterministic turn marks", {
			model: `${options.smolModel.provider}/${options.smolModel.id}`,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	const finalPlan = plan ?? buildFallbackPlan(turnsToCompact);
	let artifactId = options.artifactId;
	if (!artifactId && options.saveArtifact) {
		try {
			artifactId = await options.saveArtifact(renderSmolscanArtifact(turnsToCompact));
		} catch (error) {
			logger.warn("smolscan failed to save recovery artifact", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	const assembled = assembleSmolscanSummary(
		turnsToCompact,
		finalPlan,
		readFiles,
		modifiedFiles,
		options.tokenizer,
		summaryBudget,
		artifactId,
	);

	const details: SmolscanCompactionDetails = {
		readFiles,
		modifiedFiles,
		smolscan: {
			model: `${options.smolModel.provider}/${options.smolModel.id}`,
			totalTurns: turnsToCompact.length,
			keptTurns: assembled.keptTurns,
			extractedTurns: assembled.extractedTurns,
			usedFallback: finalPlan.usedFallback,
			artifactId,
			tokensAfter: assembled.tokensAfter + tailTokens,
		},
	};

	return {
		summary: assembled.summary,
		shortSummary: `Smolscan (${assembled.keptTurns.length} verbatim + ${assembled.extractedTurns.length} extracted of ${turnsToCompact.length} turns)`,
		firstKeptEntryId: tailTurn.firstEntryId,
		tokensBefore,
		details,
	};
}
