/** @jsxImportSource @oh-my-pi/pi-tui */
/** A side answer's body: markdown, its `<inject>` block (the drafted steering prompt) shown apart as a card. */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayText } from "../../../extensibility/inventory/display-text";
import {
	BTW_INJECT_LABEL,
	BTW_INJECTED_LABEL,
	type BtwInjectState,
} from "../../../modes/view-model/overlays/btw-inject";
import { formatBtwInjectText } from "../../../session/btw-history-model";
import { type BtwInjectParts, splitBtwInject } from "../../../session/btw-inject";
import "../../styles/panels/btw";

/** Markdown of answer text as shown: controls stripped, tabs expanded, trimmed. */
function answerMarkdown(text: string): string {
	return sanitizeDisplayText(text).trim();
}

/** An answer split around its `<inject>` block: prose before, the card (a text per line, then its state), prose after. */
export function BtwInjectAnswer(props: {
	readonly parts: BtwInjectParts;
	readonly state: BtwInjectState;
	readonly stream: boolean;
	/** The role of the prose around the card. */
	readonly role?: string;
}): JSXNode {
	const before = answerMarkdown(props.parts.before);
	const after = answerMarkdown(props.parts.after);
	const sent = props.state === "sent";
	const label: TspSpan = sent
		? { s: "success", t: `➤ ${BTW_INJECTED_LABEL}` }
		: { s: "customMessageLabel", t: BTW_INJECT_LABEL };
	return (
		<col gap="sm">
			{before && <md role={props.role} text={before} stream={props.stream} />}
			<card role="omp.btw.inject" tone={sent ? "success" : "user"}>
				{formatBtwInjectText(props.parts.inject)
					.split("\n")
					.map(line => (
						<text text={line} wrap="word" />
					))}
				<text spans={[label]} />
			</card>
			{after && <md role={props.role} text={after} stream={props.stream} />}
		</col>
	);
}

/** Split around the `<inject>` block when it shows apart (`inject` set; block closed or streaming), else one markdown. */
export function BtwAnswerBody(props: {
	readonly answer: string;
	readonly inject: BtwInjectState | undefined;
	readonly stream: boolean;
	readonly role?: string;
}): JSXNode {
	const parts = props.inject ? splitBtwInject(props.answer) : undefined;
	if (parts && props.inject && (parts.closed || props.stream)) {
		return <BtwInjectAnswer role={props.role} parts={parts} state={props.inject} stream={props.stream} />;
	}
	return <md role={props.role} text={answerMarkdown(props.answer)} stream={props.stream} />;
}

/** Inline markdown of a one-line topic as spans: code spans become `mono`. */
export function topicSpans(text: string): TspSpan[] {
	const parts = text.split("`");
	if (parts.length % 2 === 0) return [{ t: text }];
	return parts.flatMap((t, index): TspSpan[] => (t === "" ? [] : [index % 2 === 1 ? { s: "mono", t } : { t }]));
}
