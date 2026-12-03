/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A finished agent's result as one card (a subagent's receipt, `ui/fleet/thread.tsx`).
 *
 * - The head: the agent's name, its status and facts (model, run time, cost).
 * - One summary line: the caller's (a failed run's reason) when given; else a structured (JSON)
 *   report's scalar fields and leading prose field, or a text report's first line.
 * - The whole report behind the fold: JSON pretty-printed, text as Markdown.
 *
 * Terminal look: the `omp.custom` frame (`src/ui/styles/messages/frame.ts`).
 */
import { computed, type JSXNode, type Reactive } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspCardStatus, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { oneLineLabel } from "../../../task/task-details";
import { cardExpansion } from "../expansion";

/** A Markdown heading line (`## Files changed`). */
const HEADING = /^\s{0,3}#{1,6}\s/;
/** A Markdown line's block marker: heading, list bullet or number, quote. */
const BLOCK_MARKER = /^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)?/;
/** Longest scalar a structured summary quotes inline. */
const FACT_MAX = 48;
/** Scalar and count facts a structured summary lists. */
const FACT_LIMIT = 4;
/** Longest summary line. */
const SUMMARY_MAX = 200;
/** Keys whose string value reads as the report's prose summary. */
const PROSE_KEYS = ["summary", "result", "conclusion", "message", "description", "title"];

const FENCED_JSON = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/;

/** The JSON object or array a report consists of (optionally in one fenced block), else undefined. */
export function structuredReport(text: string): object | undefined {
	const trimmed = text.trim();
	const inner = (FENCED_JSON.exec(trimmed)?.[1] ?? trimmed).trim();
	if (!inner.startsWith("{") && !inner.startsWith("[")) return undefined;
	try {
		const value: unknown = JSON.parse(inner);
		return typeof value === "object" && value !== null ? value : undefined;
	} catch {
		return undefined;
	}
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function firstSentence(text: string): string {
	const line = oneLineLabel(text, SUMMARY_MAX * 2);
	const end = line.search(/[.!?](\s|$)/);
	return end === -1 ? line : line.slice(0, end + 1);
}

/** One line naming a structured report's verdict-like scalars, list sizes and prose summary. */
export function structuredSummary(value: object): string {
	if (Array.isArray(value)) return plural(value.length, "item");
	const record = value as Record<string, unknown>;
	const facts: string[] = [];
	for (const [key, field] of Object.entries(record)) {
		if (facts.length === FACT_LIMIT) break;
		if (PROSE_KEYS.includes(key)) continue;
		if (typeof field === "number" || typeof field === "boolean") facts.push(`${key}: ${field}`);
		else if (typeof field === "string") {
			const line = oneLineLabel(field, FACT_MAX + 1);
			if (line && line.length <= FACT_MAX) facts.push(`${key}: ${line}`);
		} else if (Array.isArray(field)) facts.push(`${key}: ${field.length}`);
	}
	const proseKey = PROSE_KEYS.find(key => typeof record[key] === "string" && (record[key] as string).trim());
	if (proseKey) facts.push(firstSentence(record[proseKey] as string));
	if (facts.length > 0) return oneLineLabel(facts.join(" · "), SUMMARY_MAX);
	const keys = Object.keys(record);
	return oneLineLabel(`${plural(keys.length, "field")}${keys.length ? `: ${keys.join(", ")}` : ""}`, SUMMARY_MAX);
}

/** Plain text as Markdown that reads it literally: emphasis, code and markup characters escaped. */
function literalMarkdown(text: string): string {
	return text.replace(/[\\`*_[\]<>#|~]/g, char => `\\${char}`);
}

/** A text report's lead: its first line that is no heading (else its first line), without block markers. */
function textSummary(lines: readonly string[]): string {
	const bare = lines
		.filter(line => !line.trimStart().startsWith("```"))
		.map(line => ({ heading: HEADING.test(line), text: line.replace(BLOCK_MARKER, "").trim() }))
		.filter(line => line.text);
	return oneLineLabel((bare.find(line => !line.heading) ?? bare[0])?.text ?? "", SUMMARY_MAX);
}

/**
 * A report as the card draws it: one summary line (`lead` when given, else a structured report's
 * fields or a text report's lead), then the whole report (JSON pretty-printed, text as Markdown)
 * behind the fold.
 */
export function reportView(text: string, lead?: string): { readonly markdown: string; readonly previewLines: number } {
	const structured = structuredReport(text);
	if (structured) {
		const summary = literalMarkdown(lead || structuredSummary(structured));
		return { markdown: `${summary}\n\n\`\`\`json\n${JSON.stringify(structured, null, 2)}\n\`\`\``, previewLines: 1 };
	}
	const trimmed = text.trim();
	if (lead) {
		const head = literalMarkdown(lead);
		return { markdown: trimmed && trimmed !== lead ? `${head}\n\n${trimmed}` : head, previewLines: 1 };
	}
	const lines = trimmed.split("\n");
	if (lines.length === 1) return { markdown: trimmed || "_No report._", previewLines: 1 };
	return { markdown: `${literalMarkdown(textSummary(lines))}\n\n${trimmed}`, previewLines: 1 };
}

/** How a result ended. */
export type ResultStatus = "done" | "failed" | "stopped";

interface StatusLook {
	readonly label: string;
	readonly tone: TspTone;
	readonly card: TspCardStatus;
	readonly symbol: string;
	readonly border: string;
}

const STATUS_LOOKS: Readonly<Record<ResultStatus, StatusLook>> = {
	done: { label: "done", tone: "success", card: "done", symbol: "status.success", border: "success" },
	failed: { label: "failed", tone: "error", card: "error", symbol: "status.error", border: "error" },
	stopped: { label: "stopped", tone: "warning", card: "cancelled", symbol: "status.aborted", border: "warning" },
};

/** What a {@link ResultCard} shows. */
export interface ResultCardProps {
	readonly name: string;
	readonly status: ResultStatus;
	/** Facts after the status, in order (model, run time, cost, …). */
	readonly facts: readonly string[];
	/** The report: JSON (structured output) or Markdown text. */
	readonly report: string;
	/** The summary line, as plain text (a failed run's reason); derived from the report when absent or empty. */
	readonly summary?: string;
	readonly expanded: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
}

/** A finished result as a card (see the module docs). */
export function ResultCard(props: ResultCardProps): JSXNode {
	const look = STATUS_LOOKS[props.status];
	const name = oneLineLabel(props.name);
	const { facts } = props;
	const { markdown, previewLines } = reportView(props.report, props.summary);
	const foldable = markdown.split("\n").length > previewLines;
	const { expanded, toggle } = cardExpansion(props.expanded, props.onToggle);
	const collapsed = computed(() => (foldable ? !expanded() : undefined));
	const head: TspSpan[] = [
		{ t: name, s: "strong" },
		{ t: ` ${look.label}`, s: look.tone },
	];
	const tag = [`${name} ${look.label}`, ...facts].join(" · ");
	return (
		<card
			role="omp.custom"
			tone={look.tone}
			head={head}
			{...(facts.length > 0 ? { meta: facts.join(" · ") } : {})}
			status={look.card}
			collapsible={foldable}
			collapsed={collapsed}
			// Tern fades the last preview line: one more keeps the summary lines legible.
			preview={foldable ? { lines: previewLines + 1 } : undefined}
			term={() => ({
				glyph: currentTheme().symbols.symbol(look.symbol),
				tag,
				border: look.border,
				collapseAfterLines: foldable ? previewLines : undefined,
			})}
			onToggle={toggle}
		>
			<md text={markdown} />
		</card>
	);
}
