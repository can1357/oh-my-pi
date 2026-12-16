/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A side-question note in the transcript: the topic head (tag, question, copy/fold tools), one column per turn
 * and the latest turn's status; folded, a one-line topic. Only a head click points the composer at the note.
 * The host supplies the menu and inject states (read on render: bump `revision` after they change) and runs presses.
 */
import { type Accessor, type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeErrorLine } from "../../../modes/view-model/chrome/error-block";
import type { BtwInjectState } from "../../../modes/view-model/overlays/btw-inject";
import type { BtwNoteAction, BtwNoteHost } from "../../../modes/view-model/overlays/btw-note";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	getBtwCopyText,
	getBtwLatestTurn,
	getBtwTurns,
} from "../../../session/btw-history-model";
import { BtwAnswerBody, topicSpans } from "./btw-answer";
import { sanitizeDisplayText } from "../../../extensibility/inventory/display-text";
import { BtwImages, btwQuestionText } from "./btw-question";

export interface BtwNoteProps {
	readonly record: Accessor<BtwHistoryRecord>;
	readonly showImages?: Accessor<boolean>;
	readonly folded: Accessor<boolean>;
	/** The note the composer's follow-ups go to. */
	readonly active?: Accessor<boolean>;
	/** Bumped when the host's answers (menu, inject states) changed. */
	readonly revision?: Accessor<number>;
	readonly host: BtwNoteHost;
}

/** A turn's status line, by status (none when settled). */
const TURN_STATUS: Partial<Record<BtwHistoryTurn["status"], TspSpan[]>> = {
	running: [
		{ s: "accent", t: "●", fx: "pulse" },
		{ s: "accent", t: " Answering" },
	],
	error: [{ s: "error", t: "Failed" }],
	interrupted: [{ s: "warning", t: "Interrupted" }],
	cancelled: [{ s: "warning", t: "Cancelled" }],
};

/** The body of one turn: its answer, a placeholder, and its error. */
function BtwTurnBody(props: { readonly turn: BtwHistoryTurn; readonly inject: BtwInjectState | undefined }): JSXNode {
	const { turn } = props;
	const running = turn.status === "running";
	const hasAnswer = turn.answer.trim() !== "";
	const out: JSXNode[] = [];
	if (hasAnswer) out.push(<BtwAnswerBody answer={turn.answer} inject={props.inject} stream={running} />);
	else if (running) out.push(<text role="omp.btw.pending" spans={[{ s: "dim", t: "Thinking…" }]} />);
	if (turn.status === "error") {
		out.push(
			<text role="omp.btw.error" wrap="word" spans={[{ s: "error", t: sanitizeErrorLine(turn.error ?? "") }]} />,
		);
	} else if (!hasAnswer && !running) {
		out.push(<text role="omp.btw.pending" spans={[{ s: "dim", t: "No answer text." }]} />);
	}
	return out;
}

const NOTE_ACTIONS: ReadonlySet<string> = new Set<BtwNoteAction>([
	"btw-focus",
	"btw-blur",
	"btw-expand",
	"btw-reply",
	"btw-fold",
	"btw-copy",
	"btw-copy-conversation",
	"btw-inject",
	"btw-steer",
	"btw-branch",
	"btw-stop",
	"btw-history",
]);

export function BtwNote(props: BtwNoteProps): JSXNode {
	const run = (action: string): void => {
		if (NOTE_ACTIONS.has(action)) props.host.run(props.record(), action as BtwNoteAction);
	};
	return () => {
		const record = props.record();
		const folded = props.folded();
		const active = props.active?.() ?? false;
		props.revision?.();
		return untrack(() => {
			const menu = props.host.menu(record, folded);
			const latest = getBtwLatestTurn(record);
			const topic = sanitizeDisplayText(record.title ?? btwQuestionText(record));
			if (folded) {
				return (
					<row
						role="omp.btw.note.folded"
						align="center"
						gap="sm"
						title="Show this side answer"
						actions={{ click: "btw-expand", menu, hold: menu }}
						onAction={run}
					>
						<icon key="chev" name="chev-r" />
						<text
							role="omp.btw.note.topic"
							lines={1}
							truncate="end"
							spans={[{ s: "accent", t: "btw" }, { t: "  " }, ...topicSpans(topic)]}
						/>
						{latest.status === "running" && <spinner key="spinner" />}
					</row>
				);
			}
			const status = TURN_STATUS[latest.status];
			const tool = (key: string, name: string, title: string) => (
				<icon key={key} role="omp.btw.note.tool" name={name} title={title} actions={{ click: `btw-${key}` }} />
			);
			return (
				<col
					role={active ? "omp.btw.note.active" : "omp.btw.note"}
					gap="sm"
					actions={active ? { menu, hold: menu, outside: "btw-blur" } : { menu, hold: menu }}
					onAction={run}
				>
					<row key="head" role="omp.btw.note.head" align="start" gap="sm" actions={{ click: "btw-focus" }}>
						<text role="omp.btw.note.tag" spans={[{ s: "accent", t: "btw" }]} />
						<md role="omp.btw.note.question" text={topic} />
						<row role="omp.btw.note.tools" align="center" gap="xs">
							{!active &&
								latest.status !== "running" &&
								tool("reply", "corner-down-right", "Follow up in this note")}
							{props.host.canSteer(record) && tool("steer", "send", "Steer with this")}
							{getBtwCopyText(record) !== undefined && tool("copy", "copy", "Copy answer")}
							{tool("fold", "x", "Fold to one line")}
						</row>
					</row>
					{getBtwTurns(record).map((turn, index) => (
						<col key={`turn-${index}`} role="omp.btw.note.turn" gap="sm">
							{index > 0 && <md role="omp.btw.followup" text={sanitizeDisplayText(btwQuestionText(turn))} />}
							<BtwImages images={turn.images} showImages={props.showImages} />
							<BtwTurnBody turn={turn} inject={props.host.injectState(record, index)} />
						</col>
					))}
					{status && <text key="status" role="omp.btw.note.status" spans={status} />}
				</col>
			);
		});
	};
}
