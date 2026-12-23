/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A side-question note in the transcript, drawn like a mid-turn aside (`btw-aside.tsx`): the topic head (question,
 * tools), one column per turn and how the latest turn ended behind an accent rail; folded, a one-line topic. The
 * head alone carries the note's click and menu, so the answers select and copy like the agent's own output.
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
	getBtwRecordInject,
	getBtwTurns,
} from "../../../session/btw-history-model";
import { SideAnswerError, SideAnswerShell, sideQuestionSpans, steerSummarySpans } from "../../transcript/btw-aside";
import { BtwAnswerBody, type SideAnswerSecrets } from "./btw-answer";
import { BtwImages, btwQuestionText } from "./btw-question";

export interface BtwNoteProps {
	readonly record: Accessor<BtwHistoryRecord>;
	readonly showImages?: Accessor<boolean>;
	readonly folded: Accessor<boolean>;
	/** The key that folds or opens this note, as shown; empty when it acts on another card or is unbound. */
	readonly foldKey: Accessor<string>;
	/** The note the composer's follow-ups go to. */
	readonly active?: Accessor<boolean>;
	/** Bumped when the host's answers (menu, inject states) changed. */
	readonly revision?: Accessor<number>;
	readonly host: BtwNoteHost;
	readonly obfuscator?: SideAnswerSecrets;
}

const FAILED: TspSpan = { s: "error", t: "Failed" };

/** How a turn ended, by status (none when it runs or completed). */
const TURN_STATUS: Partial<Record<BtwHistoryTurn["status"], TspSpan>> = {
	error: FAILED,
	interrupted: { s: "warning", t: "Interrupted" },
	cancelled: { s: "warning", t: "Cancelled" },
};

/** The body of one turn: its answer and its error, or a placeholder once it settled without either. */
function BtwTurnBody(props: {
	readonly turn: BtwHistoryTurn;
	readonly inject: BtwInjectState | undefined;
	readonly sendAction?: string;
	readonly sendKey?: string;
	readonly obfuscator?: SideAnswerSecrets;
}): JSXNode {
	const { turn } = props;
	const running = turn.status === "running";
	const hasAnswer = turn.answer.trim() !== "";
	const out: JSXNode[] = [];
	if (hasAnswer)
		out.push(
			<BtwAnswerBody
				role="omp.btw.aside.answer"
				answer={turn.answer}
				inject={props.inject}
				stream={running}
				sendAction={props.sendAction}
				sendKey={props.sendKey}
				obfuscator={props.obfuscator}
			/>,
		);
	if (turn.status === "error") {
		out.push(<SideAnswerError text={turn.error ? sanitizeErrorLine(turn.error) : "Failed"} />);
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
	const sentSteerOf = (record: BtwHistoryRecord): string | undefined => {
		const latestIndex = getBtwTurns(record).length - 1;
		return latestIndex >= 0 && props.host.injectState(record, latestIndex) === "sent"
			? getBtwRecordInject(record)
			: undefined;
	};
	return (
		<SideAnswerShell
			folded={props.folded}
			tone={() => {
				props.revision?.();
				return sentSteerOf(props.record()) !== undefined ? "success" : undefined;
			}}
			outsideAction={() => (props.active?.() ? "btw-blur" : undefined)}
			onAction={run}
			render={() => {
				const record = props.record();
				const folded = props.folded();
				const foldKey = props.foldKey();
				const active = props.active?.() ?? false;
				props.revision?.();
				return untrack(() => {
					const menu = props.host.menu(record, folded);
					const turns = getBtwTurns(record);
					const latest = getBtwLatestTurn(record);
					const latestIndex = turns.length - 1;
					const sentSteer = sentSteerOf(record);
					const canInject = props.host.canInject?.(record) ?? false;
					const status = TURN_STATUS[latest.status];
					const foldedStatus: TspSpan | undefined =
						status ?? (canInject ? { s: "accent", t: "Steer ready" } : undefined);
					const line = {
						name: "btw" as const,
						question: record.title ?? btwQuestionText(record),
						running: latest.status === "running",
						native: true,
						foldKey,
						menu,
						toggle: folded ? "btw-expand" : "btw-fold",
						obfuscator: props.obfuscator,
					};
					const tool = (key: string, name: string, title: string) => (
						<icon
							key={key}
							role="omp.btw.aside.tool"
							name={name}
							title={title}
							actions={{ click: `btw-${key}` }}
						/>
					);
					return {
						line,
						folded,
						foldedSummary: sentSteer !== undefined ? steerSummarySpans(sentSteer, props.obfuscator) : undefined,
						foldedStatus: sentSteer !== undefined ? undefined : foldedStatus,
						headClick: "btw-focus",
						headTools: [
							!active && !line.running && tool("reply", "corner-down-right", "Follow up in this note"),
							props.host.canSteer(record) && tool("steer", "send", "Steer with this"),
							getBtwCopyText(record) !== undefined && tool("copy", "copy", "Copy answer"),
						],
						body: folded
							? undefined
							: [
									...turns.map((turn, index) => {
										// Nothing to show under the head yet: an empty column would still take a gap.
										if (
											index === 0 &&
											turn.status === "running" &&
											!turn.answer.trim() &&
											!turn.images?.length
										)
											return null;
										const isLatest = index === latestIndex;
										return (
											<col key={`turn-${index}`} role="omp.btw.aside.turn" gap="sm">
												{index > 0 && (
													<text
														role="omp.btw.aside.question"
														wrap="word"
														spans={sideQuestionSpans(btwQuestionText(turn), props.obfuscator)}
													/>
												)}
												<BtwImages images={turn.images} showImages={props.showImages} />
												<BtwTurnBody
													turn={turn}
													inject={props.host.injectState(record, index)}
													sendAction={isLatest && canInject ? "btw-inject" : undefined}
													sendKey={isLatest && canInject ? props.host.injectKey?.() : undefined}
													obfuscator={props.obfuscator}
												/>
											</col>
										);
									}),
									status && status !== FAILED && (
										<text key="status" role="omp.btw.aside.note" spans={[status]} />
									),
									active && (
										<text
											key="active"
											role="omp.btw.aside.note"
											spans={[{ s: "dim", t: "Your next message goes to this side chat" }]}
										/>
									),
								],
					};
				});
			}}
		/>
	);
}
