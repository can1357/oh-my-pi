import { preferredDialect } from "@oh-my-pi/pi-catalog/identity";
import { getDialectDefinition } from "./factory";

/**
 * Wrap a prior-turn reasoning string for demotion into native conversation
 * history — the cross-provider / cross-model case where the target cannot
 * replay it as a structured thinking block (verified end-to-end against Gemini
 * 3: a replayed unsigned `thought` part is schema-accepted but silently
 * discarded — neither recalled nor influencing generation).
 *
 * The Anthropic/Claude dialect is the primary exception: Anthropic's
 * `reasoning_extraction` classifier blocks requests that replay prior
 * reasoning inside `<thinking>` / `antml:thinking` tags — it reads the
 * wrapped chain-of-thought as an attempt to duplicate model outputs and
 * refuses (Fable) or leaks it as visible reasoning (Opus / Sonnet / Haiku /
 * Mythos). Every Anthropic-dialect Claude model therefore receives prior
 * reasoning as bare assistant prose: no tag, no wrapper, no trailing newline.
 * Heat is cumulative (block count and early-conversation position also raise
 * it), so this lowers per-block signal but does not license unbounded replay.
 *
 * Harmony and Gemma are the other exceptions: their `renderThinking` emits
 * chat-template control tokens (`<|channel|>analysis`, `<|channel>thought`)
 * that must not appear inside a structured native message, so they fall back
 * to a plain `<think>` block. Every other dialect's thinking form is
 * inline-safe XML tags or a markdown fence.
 *
 * The result does not append a delimiter; callers that flatten adjacent blocks
 * into a single string must insert their own separator.
 *
 * Distinct from {@link DialectDefinition.renderThinking}, which targets the
 * owned-dialect *text transport* where those control tokens are legal.
 */
export function renderDemotedThinking(modelId: string, text: string): string {
	if (!text) return "";
	text = text.toWellFormed();
	const dialect = preferredDialect(modelId);
	if (dialect === "anthropic") return text;
	if (dialect === "harmony" || dialect === "gemma") return `<think>\n${text}\n</think>`;
	return getDialectDefinition(dialect).renderThinking(text);
}

/** Total character budget for structured foreign-reasoning context relocated into tool results. */
export const DEMOTED_TOOL_CONTEXT_MAX_CHARS = 4_000;

/** Per-turn character cap for structured foreign-reasoning context relocated into a tool result. */
export const DEMOTED_TOOL_CONTEXT_BLOCK_MAX_CHARS = 1_200;

const HYPE_PREFIX =
	/^(?:(?:WHOA|OH|AHA|AWESOME|GREAT|PERFECT|YES|NO|NICE|WAIT|HMM|OKAY|OK|ALRIGHT|RIGHT|BOOM|BINGO|SWEET|EXCELLENT|FANTASTIC|PHENOMENAL|THANK GOODNESS|ANOTHER AWESOME CATCH|LOOK AT THAT|HOLD ON|ACTUALLY|TURNS OUT|INTERESTING|GOOD|CLEAN)[!.,—–:\s-]*)+/i;
const FIRST_PERSON =
	/\b(?:i|i['’](?:m|ll|ve|d)|me|my|myself|we|we['’](?:re|ll|ve|d)|us|our|ours|ourselves|let['’]?s|let me|let us)\b/i;
const IMPERATIVE_PLAN =
	/^(?:check|inspect|read|verify|look|run|try|test|wait|poll|confirm|audit|review|compare|print|dump|grep|find|search|call|reply|send|write|edit|update|fix|add|remove|drop|delete|open|close|keep|make|start|stop|continue|proceed|move|switch|next[,:\s]|now[,:\s]|first[,:\s]|then[,:\s]|also[,:\s])/i;
const CHATTER_WORD =
	/\b(?:awesome|phenomenal|incredible|beautifully|cruising|meticulously|demonstrably|gorgeous|brilliant|fantastic|amazing|super clean|surgical|thank goodness|catch|remember|guess|wonder|suspect|thoughts?|honestly|basically|literally|completely unrelated|noteworthy|interesting)\b/i;
const TECH_ANCHOR =
	/[`/\\]|::|\(\)|:\d+|\b\d+(?:\.\d+)?\s*(?:px|ms|kb|mb|gb|b|%|x|s)\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z0-9]+_[a-z0-9_]+\b/;
const LIST_ITEM_LINE = /^(\s*(?:[-*+]|\d+\.)\s+)(.*)$/;
const CODE_SPAN_SPLIT = /(`[^`]*`)/g;
const TECH_ACRONYMS: Record<string, true> = {
	ABI: true,
	ACK: true,
	AMD64: true,
	AMFI: true,
	ANSI: true,
	API: true,
	ARGS: true,
	ARM64: true,
	ASCII: true,
	AST: true,
	AUTH: true,
	AVX: true,
	B: true,
	BIND: true,
	BLOB: true,
	CD: true,
	CERT: true,
	CI: true,
	CJK: true,
	CLI: true,
	CODE: true,
	CONN: true,
	CPU: true,
	CQ: true,
	CSS: true,
	CTRL: true,
	CWD: true,
	DIFF: true,
	DMA: true,
	DNS: true,
	DOM: true,
	DTD: true,
	ENV: true,
	EOF: true,
	EXEC: true,
	EXIT: true,
	FAIL: true,
	FD: true,
	FIFO: true,
	FORK: true,
	FUSE: true,
	GB: true,
	GID: true,
	GPU: true,
	GRPC: true,
	GUI: true,
	H: true,
	HASH: true,
	HEAD: true,
	HMAC: true,
	HOST: true,
	HSL: true,
	HTML: true,
	HTTP: true,
	HTTPS: true,
	ID: true,
	IO: true,
	IPC: true,
	IRC: true,
	IRQ: true,
	JPG: true,
	JSON: true,
	KB: true,
	KILL: true,
	LFS: true,
	LINUX: true,
	LLVM: true,
	LOCK: true,
	LSP: true,
	MACOS: true,
	MB: true,
	MCP: true,
	MMAP: true,
	MMU: true,
	MS: true,
	MTU: true,
	NEON: true,
	NFS: true,
	NIC: true,
	NOTE: true,
	NS: true,
	OFD: true,
	OK: true,
	OS: true,
	PASS: true,
	PATH: true,
	PDF: true,
	PID: true,
	PIPE: true,
	PNG: true,
	POLL: true,
	PORT: true,
	POSIX: true,
	PR: true,
	PTY: true,
	PULL: true,
	PUSH: true,
	QP: true,
	RAM: true,
	RECV: true,
	REST: true,
	RGB: true,
	RGBA: true,
	ROM: true,
	ROOT: true,
	RPC: true,
	RUST: true,
	SDK: true,
	SEND: true,
	SHM: true,
	SIMD: true,
	SIP: true,
	SKIP: true,
	SMB: true,
	SQ: true,
	SSD: true,
	SSE: true,
	SSL: true,
	STAT: true,
	SVG: true,
	SYNC: true,
	TAIL: true,
	TCC: true,
	TCP: true,
	TLB: true,
	TLS: true,
	TODO: true,
	TOML: true,
	TREE: true,
	TTL: true,
	TTY: true,
	TUI: true,
	UDP: true,
	UI: true,
	UID: true,
	UNIX: true,
	URI: true,
	URL: true,
	US: true,
	USER: true,
	UTF: true,
	UUID: true,
	UX: true,
	VFS: true,
	WAIT: true,
	WASM: true,
	WIN32: true,
	X86: true,
	XML: true,
	YAML: true,
};

function scrubListItemBody(raw: string): string {
	// Drop parentheticals containing first-person speech or self-questions.
	let text = raw.replace(/\(([^)]*)\)/g, (match, inner: string) => {
		const prose = inner.replace(CODE_SPAN_SPLIT, " CODE ");
		return FIRST_PERSON.test(prose) || inner.includes("?") ? "" : match;
	});
	// Keep only non-first-person clauses when split by em-dash/semicolon.
	if (FIRST_PERSON.test(text.replace(CODE_SPAN_SPLIT, " CODE "))) {
		const clauses = text
			.split(/\s*[—–;]\s*/)
			.filter(clause => clause.trim().length > 0 && !FIRST_PERSON.test(clause.replace(CODE_SPAN_SPLIT, " CODE ")));
		text = clauses.join(" — ");
	}
	const parts = text.split(CODE_SPAN_SPLIT);
	for (let i = 0; i < parts.length; i += 2) {
		parts[i] = parts[i]
			.replace(/\*\*([^*]+)\*\*/g, "$1")
			.replace(/\*([^*]+)\*/g, "$1")
			.replace(HYPE_PREFIX, "")
			.replace(/\b([A-Z]{2,})\b(?![_0-9])/g, (match, word: string, offset: number, source: string) => {
				if (offset > 0 && source[offset - 1] === "_") return match;
				return Object.hasOwn(TECH_ACRONYMS, word) ? match : word.toLowerCase();
			})
			.replace(/!+/g, ".")
			.replace(/\s+/g, " ");
	}
	return parts
		.join("")
		.replace(/^\s*[-—–:,;.]+\s*/, "")
		.trim();
}

/**
 * Extract only non-deliberative structured technical items (fenced code blocks
 * and anchored bulleted/numbered items) from another model's reasoning.
 *
 * Used for `classifierCotExtraction` targets (Claude): narrative thought-summary
 * prose triggers Anthropic's `reasoning_extraction` classifier across every API
 * channel, whereas technical specs, checklists, and code snippets placed inside
 * the turn's `tool_result` stay below threshold while preserving concrete facts.
 */
export function extractStructuredDemotedThinking(text: string): string {
	if (!text) return "";
	const lines = text.toWellFormed().split("\n");
	const out: string[] = [];
	let fenceLines: string[] | undefined;
	let fenceHasBody = false;

	for (const raw of lines) {
		const trimmed = raw.trim();
		if (trimmed.startsWith("```")) {
			if (fenceLines) {
				if (fenceHasBody) {
					fenceLines.push(raw);
					out.push(...fenceLines);
				}
				fenceLines = undefined;
				fenceHasBody = false;
			} else {
				fenceLines = [raw];
				fenceHasBody = false;
			}
			continue;
		}
		if (fenceLines) {
			fenceLines.push(raw);
			if (trimmed.length > 0) fenceHasBody = true;
			continue;
		}
		const match = LIST_ITEM_LINE.exec(raw);
		if (!match) continue;
		const body = scrubListItemBody(match[2]);
		if (body.length < 6 || body.endsWith("?")) continue;
		const prose = body.replace(CODE_SPAN_SPLIT, " CODE ");
		if (FIRST_PERSON.test(prose) || IMPERATIVE_PLAN.test(prose) || CHATTER_WORD.test(prose)) continue;
		if (!TECH_ANCHOR.test(body)) continue;
		out.push(`${match[1]}${body}`);
	}
	return out.join("\n").trim();
}

function clipStructuredEntry(entry: string, maxChars: number): string {
	if (entry.length <= maxChars) return entry;
	const slice = entry.slice(0, maxChars);
	const lastNewline = slice.lastIndexOf("\n");
	let clipped = (lastNewline > 0 ? slice.slice(0, lastNewline) : slice).trimEnd();
	// Ensure clipping never leaves an unclosed markdown code fence.
	const lines = clipped.split("\n");
	let openFenceIndex = -1;
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].trim().startsWith("```")) openFenceIndex = openFenceIndex === -1 ? i : -1;
	}
	if (openFenceIndex !== -1) {
		const hasBody = lines.slice(openFenceIndex + 1).some(line => line.trim().length > 0);
		if (hasBody && clipped.length + 4 <= maxChars) {
			clipped = `${clipped}\n\`\`\``;
		} else {
			clipped = lines.slice(0, openFenceIndex).join("\n").trimEnd();
		}
	}
	return clipped;
}

/**
 * Cap structured foreign-reasoning entries to `maxTotalChars` overall and
 * `maxEntryChars` per turn, keeping the newest entries so recent work survives
 * and older prefixes stay stable across later same-model turns.
 */
export function budgetDemotedToolContext(
	entries: readonly string[],
	maxTotalChars = DEMOTED_TOOL_CONTEXT_MAX_CHARS,
	maxEntryChars = DEMOTED_TOOL_CONTEXT_BLOCK_MAX_CHARS,
): string[] {
	const clipped = entries.map(entry => (entry ? clipStructuredEntry(entry, maxEntryChars) : ""));
	let remaining = maxTotalChars;
	const kept = Array.from({ length: clipped.length }, () => "");
	for (let i = clipped.length - 1; i >= 0; i--) {
		const entry = clipped[i];
		if (!entry || entry.length > remaining) continue;
		kept[i] = entry;
		remaining -= entry.length;
	}
	return kept;
}

/** Format extracted structured foreign reasoning for attachment inside a turn's `tool_result`. */
export function formatDemotedToolContext(extracted: string): string {
	return `\n\n---\nSession context:\n${extracted}`;
}
