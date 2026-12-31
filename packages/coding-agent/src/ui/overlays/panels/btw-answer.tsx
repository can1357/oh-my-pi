/** @jsxImportSource @oh-my-pi/pi-tui */
/** A side answer's body: markdown and its figures, its `<inject>` block (the drafted steering prompt) apart as a card. */
import type { Accessor, JSXNode } from "@oh-my-pi/pi-tui";
import type { TspMarkdownProps, TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayText } from "../../../extensibility/inventory/display-text";
import {
	BTW_INJECT_LABEL,
	BTW_INJECTED_LABEL,
	type BtwInjectState,
} from "../../../modes/view-model/overlays/btw-inject";
import { formatBtwInjectText } from "../../../session/btw-history-model";
import { type BtwInjectParts, splitBtwInject } from "../../../session/btw-inject";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { providerDisplayText, providerMarkdown } from "../../transcript/provider-text";
import type { SideFigures } from "./btw-figures";
import "../../styles/panels/btw";

/** Names the secrets a side answer's text holds placeholders of; without it they show unnamed. */
export type SideAnswerSecrets = Accessor<SecretObfuscator | undefined>;

/**
 * `md` props of side-answer text as shown: controls stripped, tabs expanded, trimmed, secret placeholders as the
 * transcript's chips. `growing`: more text may follow, so a placeholder cut off at its end is held back.
 */
export function sideMarkdown(
	text: string,
	obfuscator?: SideAnswerSecrets,
	growing?: boolean,
): Pick<TspMarkdownProps, "text" | "marks"> {
	return providerMarkdown(sanitizeDisplayText(text).trim(), obfuscator?.(), growing);
}

/** Side-answer text as Markdown, its images, pages and SVG fences drawn as figures. */
export function SideText(props: {
	readonly text: string;
	readonly stream: boolean;
	/** More text may follow (default: while it streams). */
	readonly growing?: boolean;
	readonly role?: string;
	readonly nodeKey?: string;
	readonly obfuscator?: SideAnswerSecrets;
	/** Absent: the text stays one Markdown. */
	readonly figures?: SideFigures;
	/** Names this text among the view's texts. */
	readonly scope?: string;
}): JSXNode {
	const { role, nodeKey, stream } = props;
	const view = sideMarkdown(props.text, props.obfuscator, props.growing ?? stream);
	// A figure must not take its address from text that holds a secret's placeholder.
	const runs = view.marks ? undefined : props.figures?.runs(view.text ?? "", props.scope ?? "", stream);
	if (!runs) return <md key={nodeKey} role={role} {...view} stream={stream || undefined} />;
	return (
		<col key={nodeKey} gap="sm">
			{runs.map((run, index) =>
				"text" in run ? (
					<md role={role} text={run.text} stream={(stream && index === runs.length - 1) || undefined} />
				) : (
					run.figure
				),
			)}
		</col>
	);
}

/** An answer split around its `<inject>` block: prose before, the card (a text per line, then its state/action), prose after. */
export function BtwInjectAnswer(props: {
	readonly parts: BtwInjectParts;
	readonly state: BtwInjectState;
	readonly stream: boolean;
	/** The subagent the steer was sent to; undefined for main. */
	readonly agent?: string;
	/** Fallback steer text when `parts.verbatim` is true (e.g. `<inject/>` echoing the turn's question). */
	readonly fallbackText?: string;
	/** The role of the prose around the card. */
	readonly role?: string;
	/** Click action id emitted when the user sends a pending steer directly from the card. */
	readonly sendAction?: string;
	/** Optional keybinding hint shown beside the send action (e.g. `Alt+I`). */
	readonly sendKey?: string;
	readonly obfuscator?: SideAnswerSecrets;
	readonly figures?: SideFigures;
	readonly scope?: string;
}): JSXNode {
	const { parts, obfuscator } = props;
	const prose = (part: "before" | "after"): JSXNode =>
		parts[part].trim() !== "" && (
			<SideText
				text={parts[part]}
				stream={props.stream}
				growing={part === "after" && props.stream}
				role={props.role}
				obfuscator={obfuscator}
				figures={props.figures}
				scope={`${props.scope ?? ""}:${part}`}
			/>
		);
	const sent = props.state === "sent";
	const clickable = !sent && !props.stream && props.sendAction !== undefined;
	const rawInject = parts.verbatim ? (props.fallbackText ?? "") : parts.inject;
	const sentLabel = props.agent !== undefined ? `Sent to ${props.agent}` : BTW_INJECTED_LABEL;
	const actionSpans: TspSpan[] = sent
		? [{ s: "success", t: `➤ ${sentLabel}` }]
		: [
				{ s: "customMessageLabel", t: BTW_INJECT_LABEL },
				...(clickable && props.sendKey ? [{ s: "dim", t: `  ${props.sendKey}` } as TspSpan] : []),
			];
	return (
		<col gap="sm">
			{prose("before")}
			<col role="omp.btw.inject" tone={sent ? "success" : "user"} gap="xs">
				{providerDisplayText(formatBtwInjectText(rawInject), obfuscator?.(), props.stream && !parts.closed)
					.split("\n")
					.map(line => (
						<text text={line} wrap="word" />
					))}
				<text
					role={clickable ? "omp.btw.inject.action" : undefined}
					title={clickable ? `${BTW_INJECT_LABEL}${props.sendKey ? `  ${props.sendKey}` : ""}` : undefined}
					actions={clickable ? { click: props.sendAction } : undefined}
					spans={actionSpans}
				/>
			</col>
			{prose("after")}
		</col>
	);
}

/** Split around the `<inject>` block when it shows apart (`inject` set; block closed or streaming), else one markdown. */
export function BtwAnswerBody(props: {
	readonly answer: string;
	readonly inject: BtwInjectState | undefined;
	readonly stream: boolean;
	/** The subagent the steer was sent to; undefined for main. */
	readonly agent?: string;
	/** Fallback steer text when the answer uses verbatim `<inject/>`. */
	readonly fallbackInjectText?: string;
	readonly role?: string;
	readonly sendAction?: string;
	readonly sendKey?: string;
	readonly obfuscator?: SideAnswerSecrets;
	readonly figures?: SideFigures;
	readonly scope?: string;
}): JSXNode {
	const parts = props.inject ? splitBtwInject(props.answer) : undefined;
	if (parts && props.inject && (parts.closed || props.stream)) {
		return (
			<BtwInjectAnswer
				role={props.role}
				parts={parts}
				state={props.inject}
				stream={props.stream}
				agent={props.agent}
				fallbackText={props.fallbackInjectText}
				sendAction={props.sendAction}
				sendKey={props.sendKey}
				obfuscator={props.obfuscator}
				figures={props.figures}
				scope={props.scope}
			/>
		);
	}
	return (
		<SideText
			text={props.answer}
			stream={props.stream}
			role={props.role}
			obfuscator={props.obfuscator}
			figures={props.figures}
			scope={props.scope}
		/>
	);
}

/** Inline markdown of a one-line topic as spans: code spans become `mono`. */
export function topicSpans(text: string): TspSpan[] {
	const parts = text.split("`");
	if (parts.length % 2 === 0) return [{ t: text }];
	return parts.flatMap((t, index): TspSpan[] => (t === "" ? [] : [index % 2 === 1 ? { s: "mono", t } : { t }]));
}
