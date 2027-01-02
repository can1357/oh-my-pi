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
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { computed, type JSXNode, type Reactive } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspCardStatus, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { structuredReport, structuredSummary } from "../../../task/report-summary";
import { oneLineLabel } from "../../../task/task-details";
import { reportLine, shortenEmbeddedPaths } from "../../../utils/render-utils";
import { cardExpansion } from "../expansion";
import { providerDisplayText, providerMarkdown } from "../provider-text";

/** Plain text as Markdown that reads it literally: emphasis, code and markup characters escaped. */
function literalMarkdown(text: string): string {
	return text.replace(/[\\`*_[\]<>#|~]/g, char => `\\${char}`);
}

/**
 * A report as the card draws it: one summary line (`lead` when given, else a structured report's
 * fields or a text report's lead), then the whole report (JSON pretty-printed, text as Markdown)
 * behind the fold, home paths shown as `~` and terminal controls the JSON decoding revived stripped
 * (the report itself stays as it was saved). The summary line names its secrets by label, since
 * escaping would break their placeholders; the report keeps them for `providerMarkdown`.
 */
export function reportView(
	text: string,
	lead?: string,
	obfuscator?: SecretObfuscator,
): { readonly markdown: string; readonly previewLines: number } {
	const summaryLine = (line: string): string => literalMarkdown(providerDisplayText(line, obfuscator));
	const structured = structuredReport(text);
	if (structured) {
		const summary = summaryLine(lead ? shortenEmbeddedPaths(lead) : structuredSummary(structured));
		const json = sanitizeText(shortenEmbeddedPaths(JSON.stringify(structured, null, 2)));
		return { markdown: `${summary}\n\n\`\`\`json\n${json}\n\`\`\``, previewLines: 1 };
	}
	const trimmed = shortenEmbeddedPaths(text.trim());
	if (lead) {
		const shown = shortenEmbeddedPaths(lead);
		const head = summaryLine(shown);
		return { markdown: trimmed && trimmed !== shown ? `${head}\n\n${trimmed}` : head, previewLines: 1 };
	}
	const lines = trimmed.split("\n");
	if (lines.length === 1) return { markdown: trimmed || "_No report._", previewLines: 1 };
	return { markdown: `${summaryLine(reportLine(lines))}\n\n${trimmed}`, previewLines: 1 };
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
	readonly obfuscator?: () => SecretObfuscator | undefined;
}

/** A finished result as a card (see the module docs). */
export function ResultCard(props: ResultCardProps): JSXNode {
	const look = STATUS_LOOKS[props.status];
	const name = oneLineLabel(props.name);
	const { facts } = props;
	const obfuscator = props.obfuscator?.();
	const { markdown, previewLines } = reportView(props.report, props.summary, obfuscator);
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
			<md {...providerMarkdown(markdown, obfuscator)} />
		</card>
	);
}
