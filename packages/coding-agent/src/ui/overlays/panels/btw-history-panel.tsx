/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `/btw` history: the session's side questions (newest first) beside the
 * selected one's thread — each turn's question, when it was asked, its answer
 * (an `<inject>` block apart while it can be sent) — and the follow-up
 * composer under the newest answer; the footer holds what the answer allows
 * (Stop, Inject, Branch, Copy), Close and Follow up (Cancel/Send while
 * composing). With one side question the reader stands alone.
 *
 * The terminal draws its own boxed sheet from the same model
 * (`styles/panels/btw-history-panel.ts`).
 */
import { type Accessor, type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeErrorLine } from "../../../modes/view-model/chrome/error-block";
import type { BtwHistoryRecord, BtwHistoryTurn } from "../../../session/btw-history-model";
import { getBtwLatestTurn } from "../../../session/btw-history-model";
import { BtwImages, btwQuestionText } from "./btw-question";
import "../../styles/panels/btw-history-panel";
import { BtwInjectAnswer, sideMarkdown, type SideAnswerSecrets, SideText } from "./btw-answer";
import { SideFigures } from "./btw-figures";
import { SideThinking, SideThinkingView } from "./btw-thinking";
import {
	type BtwHistoryModel,
	DATE_FORMAT,
	displayTurns,
	type FollowUpComposer,
	type InjectBlock,
	listStamp,
	sameLocalDay,
	TIME_FORMAT,
	topicLabel,
} from "./btw-history-panel-model";
import { ActionButton, applyEdit } from "./common";
import { actionKeyId, kbdOf } from "../../keys/hints";
import { keyTitle } from "../../styles/panels/common";
import { rowsRole, type SheetAttributes } from "../sheet";

/** Tern's sheet: a large centered one (the list beside the reader), palette-sized while there is nothing to list. */
export function btwHistorySheet(model: BtwHistoryModel): SheetAttributes {
	return {
		role: "omp.overlay.btwHistory",
		anchor: "center",
		size: () => (model.rev(), model.records.length > 0 ? "lg" : "md"),
		head: "BTW history",
		modal: true,
	};
}

/** A status worth naming beside an answer natively; an answered question needs none. */
export function btwStatusSpans(status: BtwHistoryTurn["status"]): TspSpan[] | undefined {
	switch (status) {
		case "running":
			return [
				{ s: "accent", t: "●", fx: "pulse" },
				{ s: "accent", t: " Answering" },
			];
		case "cancelled":
			return [{ s: "warning", t: "Cancelled" }];
		case "error":
			return [{ s: "error", t: "Failed" }];
		case "interrupted":
			return [{ s: "warning", t: "Interrupted" }];
		case "complete":
			return undefined;
	}
}

function Button(props: {
	readonly label: string;
	readonly act: string;
	readonly shortcut?: string;
	readonly accent?: boolean;
}) {
	const keys = props.shortcut === undefined ? undefined : kbdOf(props.shortcut);
	return (
		<ActionButton
			id={props.act}
			label={props.label}
			title={props.shortcut ? `${props.label}  ${keyTitle(props.shortcut)}` : props.label}
			keys={keys}
			tone={props.accent ? "accent" : undefined}
		/>
	);
}

function HistoryList(props: { readonly model: BtwHistoryModel }): JSXNode {
	const { model } = props;
	const now = model.now();
	return (
		<col key="history" role="omp.btw.history" shrink={0}>
			<list
				key="records"
				role={model.focus === "list" ? "omp.btw.list" : "omp.btw.list.idle"}
				selected={model.selectedId ?? null}
			>
				{model.records.map(record => {
					const followUps = record.followUps?.length ?? 0;
					const detail: TspSpan[] = [{ s: "mono", t: listStamp(record.createdAt, now) }];
					if (followUps > 0) detail.push({ t: ` · ${followUps} follow-up${followUps === 1 ? "" : "s"}` });
					// The topic is markdown: its `code` reads as mono, without the backticks.
					const label = topicLabel(record, model.options.obfuscator)
						.split(/`([^`]+)`/)
						.flatMap((part, index): TspSpan[] =>
							part ? [index % 2 === 1 ? { s: "mono", t: part } : { t: part }] : [],
						);
					return (
						<item
							key={record.id}
							label={label}
							detail={detail}
							value={btwStatusSpans(getBtwLatestTurn(record).status)}
						/>
					);
				})}
			</list>
		</col>
	);
}

function Turn(props: {
	readonly turn: BtwHistoryTurn;
	readonly showImages?: Accessor<boolean>;
	readonly index: number;
	readonly block: InjectBlock | undefined;
	readonly sendAction?: string;
	readonly sendKey?: string;
	readonly topicCreatedAt: number;
	readonly obfuscator?: SideAnswerSecrets;
	readonly figures?: SideFigures;
	readonly thinking: SideThinkingView;
	readonly scope: string;
}): JSXNode {
	const { turn, index, block } = props;
	const thinking = props.thinking.text(turn.thinking);
	// A follow-up asked on the topic's day needs only its time.
	const meta: TspSpan[] =
		index === 0
			? [{ t: DATE_FORMAT.format(turn.createdAt) }]
			: [
					{ t: "Follow-up · " },
					{
						t: (sameLocalDay(turn.createdAt, props.topicCreatedAt) ? TIME_FORMAT : DATE_FORMAT).format(
							turn.createdAt,
						),
					},
				];
	const status = btwStatusSpans(turn.status);
	if (status) meta.push({ t: "  ·  " }, ...status);
	const stream = turn.status === "running";
	let answer: JSXNode = null;
	// A failed turn with no text says only why it failed.
	if (turn.answer.trim() || (!turn.error && !(stream && thinking))) {
		answer = block ? (
			<BtwInjectAnswer
				parts={block.parts}
				state={block.state}
				stream={stream}
				fallbackText={btwQuestionText(turn)}
				sendAction={props.sendAction}
				sendKey={props.sendKey}
				obfuscator={props.obfuscator}
				figures={props.figures}
				scope={props.scope}
			/>
		) : turn.answer.trim() ? (
			<SideText
				text={turn.answer}
				stream={stream}
				obfuscator={props.obfuscator}
				figures={props.figures}
				scope={props.scope}
			/>
		) : (
			<text role="omp.btw.pending" spans={[{ s: "dim", t: stream ? "Thinking…" : "No answer text." }]} />
		);
	}
	return (
		<col key={`turn-${index}`} role="omp.btw.turn">
			<md
				{...sideMarkdown(btwQuestionText(turn), props.obfuscator)}
				role={index === 0 ? "omp.btw.question" : "omp.btw.followup"}
			/>
			{props.showImages && <BtwImages images={turn.images} showImages={props.showImages} />}
			<text role="omp.btw.meta" spans={meta} truncate="end" lines={1} />
			{thinking && (
				<SideThinking
					view={props.thinking}
					text={thinking}
					stream={stream}
					answered={turn.answer.trim() !== ""}
					scope={props.scope}
					obfuscator={props.obfuscator}
				/>
			)}
			{answer && (
				<col key="answer" role="omp.btw.answer">
					{answer}
				</col>
			)}
			{turn.error && (
				<text role="omp.btw.error" spans={[{ s: "error", t: sanitizeErrorLine(turn.error) }]} wrap="word" />
			)}
			{turn.status === "interrupted" && (
				<text role="omp.btw.note" spans={[{ s: "muted", t: "Not resumed in this view." }]} />
			)}
		</col>
	);
}

function Composer(props: { readonly model: BtwHistoryModel; readonly composer: FollowUpComposer }): JSXNode {
	const { model, composer } = props;
	return (
		<col key="composer" role="omp.btw.composer" gap="sm">
			<input
				text={composer.draft.text}
				cursor={composer.draft.cursor}
				placeholder="Ask about this answer…"
				prompt="Follow up: "
				sendable={false}
				hold={() => model.holdKeys()}
				onEdit={event => {
					const next = applyEdit(composer.draft, event);
					if (next) model.setDraft(next);
				}}
				onHold={event => model.hold(event.held, event.on)}
			/>
			{composer.notice && (
				<text
					role="omp.btw.notice"
					spans={[{ s: model.followUpPending ? "dim" : "warning", t: composer.notice }]}
					wrap="word"
				/>
			)}
		</col>
	);
}

function Thread(props: {
	readonly model: BtwHistoryModel;
	readonly record: BtwHistoryRecord;
	readonly figures?: SideFigures;
	readonly thinking: SideThinkingView;
}): JSXNode {
	const { model, record } = props;
	const turns = displayTurns(record);
	const canInject = model.canInject(record);
	return (
		<col key="thread" role="omp.btw.thread">
			{turns.map((turn, index) => {
				const isLatest = index === turns.length - 1;
				return (
					<Turn
						turn={turn}
						showImages={model.options.showImages}
						index={index}
						block={model.injectBlock(record, turn, index)}
						sendAction={isLatest && canInject ? "inject" : undefined}
						sendKey={isLatest && canInject ? model.injectKey : undefined}
						topicCreatedAt={record.createdAt}
						obfuscator={model.options.obfuscator}
						figures={props.figures}
						thinking={props.thinking}
						scope={`${record.id}/${index}`}
					/>
				);
			})}
			{model.composer && <Composer model={model} composer={model.composer} />}
		</col>
	);
}

function Actions(props: { readonly model: BtwHistoryModel; readonly record: BtwHistoryRecord | undefined }) {
	const { model, record } = props;
	const cancelKey = actionKeyId("tui.select.cancel", "escape");
	if (model.composer) {
		return (
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<Button label="Cancel" act="discard" shortcut={cancelKey} />
				<Button
					label={model.followUpPending ? "Sending…" : "Send"}
					act="send"
					shortcut={actionKeyId("tui.input.submit", "enter")}
					accent
				/>
			</row>
		);
	}
	const running = model.running(record);
	const hides = model.options.escapeHides === true;
	const copied = record !== undefined && model.isCopied(record);
	return (
		<row key="actions" role="omp.actions" align="center" gap="sm">
			{running && <Button label="Stop answer" act="stop" shortcut={hides ? "x" : cancelKey} />}
			{model.canInject(record) && <Button label="Send as steer" act="inject" shortcut={model.injectKey} />}
			{model.canBranch(record) && <Button label="Branch to chat" act="branch" shortcut="b" />}
			{model.canCopy(record) && [
				<Button label={copied ? "Copy again" : "Copy answer"} act="copy-answer" shortcut="c" />,
				copied && <text role="omp.btw.copied" spans={[{ s: "success", t: "✓ Copied" }]} />,
			]}
			<spacer grow={1} />
			{/* Clicking Close always dismisses; its tooltip names Esc only where Esc does too. */}
			<Button label="Close" act="close" shortcut={running && !hides ? undefined : cancelKey} />
			{model.canFollowUp(record) && <Button label="Follow up" act="follow-up" shortcut="f" accent />}
		</row>
	);
}

export function BtwHistoryPanel(props: { readonly model: BtwHistoryModel }): JSXNode {
	const { model } = props;
	const figures = model.options.figures && new SideFigures(model.options.figures);
	const thinking = new SideThinkingView(model.options.thinking);
	return () => {
		model.rev();
		figures?.track();
		thinking.track();
		return untrack(() => {
			const record = model.selected();
			return (
				<col
					gap="none"
					role={rowsRole("omp.btw.sheet")}
					// The mic glyph moves alone (every animation frame), without rebuilding the sheet.
					term={() => ({ model, rev: untrack(model.rev), caretGlyph: model.caretGlyph() })}
					onKey={key => model.key(key)}
					onPaste={paste => {
						if (!model.composer) return false;
						model.paste(paste.text);
						return true;
					}}
					onAction={act => model.action(act)}
					onSelect={item => model.pick(item, false)}
					onActivate={item => model.pick(item, true)}
				>
					{record ? (
						<row key="body" role="omp.btw.body">
							{model.records.length > 1 && <HistoryList model={model} />}
							<col
								key="details"
								role="omp.btw.reader"
								grow={1}
								basis={0}
								min={{ w: 0 }}
								scroll={model.nativeScroll}
							>
								<Thread model={model} record={record} figures={figures} thinking={thinking} />
							</col>
						</row>
					) : (
						<col key="empty" role="omp.btw.empty" align="center" gap="sm">
							<text role="omp.btw.empty.title" text="No side questions yet" />
							<text
								role="omp.btw.empty.hint"
								spans={[
									{ t: "Ask one with " },
									{ s: "code", t: "/btw <question>" },
									{ t: ". The answer stays out of the main conversation." },
								]}
								wrap="word"
							/>
						</col>
					)}
					<Actions model={model} record={record} />
				</col>
			);
		});
	};
}
