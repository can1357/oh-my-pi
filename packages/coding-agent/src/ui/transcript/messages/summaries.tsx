/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * History-collapse points: compaction, handoff and branch summaries, and the
 * shared context a subagent was spawned with. Each is a collapsible `section`
 * headed by its label with the summary under it; a text terminal draws a slim
 * labeled rule with the expansion hint and, expanded, the summary in a filled
 * box below it.
 *
 * Terminal look: `omp.compaction` / `omp.handoff` / `omp.branch` / `omp.task.context`
 * (`src/ui/styles/messages/summary.ts`).
 */
import type { IdleCompactionInfo } from "@oh-my-pi/pi-agent-core/compaction/idle";
import { computed, type JSXNode, type Reactive, read } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { compactionLabel, compactionSummaryLabel } from "../../../session/compaction/labels";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { cardExpansion } from "../expansion";
import { providerMarkdown } from "../provider-text";
import { Notice } from "./notices";

/** What a summary divider shows in a text terminal. */
export interface SummaryTerm {
	/** Symbol key of the label's glyph. */
	readonly glyph?: string;
	readonly label: string;
	/** A warning glyph ends the label. */
	readonly warning?: boolean;
	/** The expanded detail, as Markdown, its secrets as their labels. */
	readonly detail: string;
	/** The labels in `detail`. */
	readonly marks?: readonly TspSpan[];
}

/** A collapsible history-collapse summary. */
export function SummaryDivider(props: {
	role: string;
	head: Reactive<readonly TspSpan[]>;
	expanded: Reactive<boolean>;
	term: Reactive<SummaryTerm>;
	onToggle?: (expanded: boolean) => void;
	children: JSXNode;
}): JSXNode {
	const { expanded, toggle } = cardExpansion(props.expanded, props.onToggle);
	return (
		<section
			role={props.role}
			head={props.head}
			collapsible
			collapsed={() => !expanded()}
			term={() => ({ ...read(props.term) })}
			onToggle={toggle}
		>
			{props.children}
		</section>
	);
}

/** A compaction entry. */
export interface CompactionSummary {
	readonly summary: string;
	readonly tokensBefore: number;
	readonly tokensAfter?: number;
	readonly method?: string;
	readonly idle?: IdleCompactionInfo;
	readonly warning?: string;
	readonly images?: readonly unknown[];
}

function compactionDetail(message: CompactionSummary, frames: number): string {
	const name = compactionSummaryLabel(message);
	const before = message.tokensBefore.toLocaleString();
	const after = message.tokensAfter?.toLocaleString();
	const tokenLine =
		message.tokensBefore > 0
			? after !== undefined
				? `${name} from ${before} to ${after} tokens`
				: `${name} from ${before} tokens`
			: after !== undefined
				? `${name} to ${after} tokens`
				: `${name} context`;
	const frameNote = frames > 0 ? `\n\n_${frames} snapcompact frame${frames === 1 ? "" : "s"} attached_` : "";
	const warning = message.warning
		? `\n\n${currentTheme().symbols.icon("status.warning")} **Warning:** ${message.warning}`
		: "";
	return `**${tokenLine}**${warning}\n\n${message.summary}${frameNote}`;
}

/** A compaction point: the method that fired and the before → after amounts. */
export function CompactionSummaryBlock(props: {
	message: CompactionSummary;
	/** A replay viewer keeps the frame count without holding the archived image payloads. */
	frameCount?: number;
	expanded: Reactive<boolean>;
	onToggle?: (expanded: boolean) => void;
	obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const message = props.message;
	const name = computed(() => compactionSummaryLabel(message, currentTheme().symbols));
	const amounts =
		message.tokensAfter !== undefined && message.tokensBefore > 0
			? { before: formatNumber(message.tokensBefore), after: formatNumber(message.tokensAfter) }
			: undefined;
	const head = (): TspSpan[] => {
		const spans: TspSpan[] = [{ t: name(), s: "muted" }];
		if (amounts)
			spans.push(
				{ t: ` · ${amounts.before}`, s: "muted mono" },
				{ t: " → ", s: "dim" },
				{ t: `${amounts.after} tokens`, s: "muted mono" },
			);
		if (message.warning) spans.push({ t: ` ${currentTheme().symbols.icon("status.warning")}`, s: "warning" });
		return spans;
	};
	const frames = props.frameCount ?? message.images?.length ?? 0;
	const caption =
		frames > 0
			? `Summary · ${frames} snapcompact frame${frames === 1 ? "" : "s"} attached`
			: "Summary of the earlier conversation";
	const tokenSuffix = amounts ? ` · ${amounts.before}→${amounts.after}` : "";
	return (
		<SummaryDivider
			role="omp.compaction"
			head={head}
			expanded={props.expanded}
			onToggle={props.onToggle}
			term={() => {
				const { text, marks } = providerMarkdown(compactionDetail(message, frames), props.obfuscator?.());
				return { label: name() + tokenSuffix, warning: !!message.warning, detail: text ?? "", marks };
			}}
		>
			<text propKey="caption" role="omp.compaction.caption" spans={[{ t: caption, s: "dim" }]} />
			{message.warning && <Notice tone="warning" nodeKey="warning" message={message.warning} />}
			<md propKey="summary" {...providerMarkdown(message.summary, props.obfuscator?.())} />
		</SummaryDivider>
	);
}

/** The text of a custom message's content (text parts joined by newlines). */
function contentText(content: string | readonly { readonly type: string; readonly text?: string }[]): string {
	if (typeof content === "string") return content;
	return content.flatMap(part => (part.type === "text" && part.text !== undefined ? [part.text] : [])).join("\n");
}

/** The document between `<handoff-context>` tags (the whole text when untagged). */
function handoffDocument(text: string): string {
	const open = "<handoff-context>";
	const at = text.indexOf(open);
	if (at === -1) return text.trim();
	const start = at + open.length;
	const end = text.indexOf("</handoff-context>", start);
	return (end === -1 ? text.slice(start) : text.slice(start, end)).trim();
}

/** A handoff (a compaction persisted as a custom message for the model's context). */
export function HandoffSummaryBlock(props: {
	content: string | readonly { readonly type: string; readonly text?: string }[];
	expanded: Reactive<boolean>;
	onToggle?: (expanded: boolean) => void;
	obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const detail = `**Handoff context**\n\n${handoffDocument(contentText(props.content)) || "_No handoff content._"}`;
	const shown = providerMarkdown(detail, props.obfuscator?.());
	const label = computed(() => compactionLabel("handoff", "done", currentTheme().symbols));
	return (
		<SummaryDivider
			role="omp.handoff"
			head={() => [{ t: label(), s: "muted" }]}
			expanded={props.expanded}
			onToggle={props.onToggle}
			term={() => ({ label: label(), detail: shown.text ?? "", marks: shown.marks })}
		>
			<md {...shown} />
		</SummaryDivider>
	);
}

/**
 * The shared `context` of the `task` call that spawned a subagent, opening the
 * subagent's view: only its system prompt carries it, so its transcript can't.
 */
export function SharedContextBlock(props: {
	context: string;
	expanded: Reactive<boolean>;
	obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const shown = providerMarkdown(props.context, props.obfuscator?.());
	return (
		<SummaryDivider
			role="omp.task.context"
			head={[{ t: "Shared context", s: "muted" }]}
			expanded={props.expanded}
			term={{ glyph: "icon.context", label: "shared context", detail: shown.text ?? "", marks: shown.marks }}
		>
			<md {...shown} />
		</SummaryDivider>
	);
}

/** A side branch collapsed back into the main line. */
export function BranchSummaryBlock(props: {
	summary: string;
	expanded: Reactive<boolean>;
	onToggle?: (expanded: boolean) => void;
	obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const shown = providerMarkdown(`**Branch summary**\n\n${props.summary}`, props.obfuscator?.());
	return (
		<SummaryDivider
			role="omp.branch"
			head={[{ t: "Branch summarized", s: "muted" }]}
			expanded={props.expanded}
			onToggle={props.onToggle}
			term={{ glyph: "icon.branch", label: "branch", detail: shown.text ?? "", marks: shown.marks }}
		>
			<md {...shown} />
		</SummaryDivider>
	);
}
