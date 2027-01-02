/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Unified transcript card for side answers — both mid-turn `aside` messages (`steeringTarget: aside`, one card
 * each) and explicit `/btw` (`? …`) threads — in Tern and plain terminals alike.
 *
 * Drawn behind an accent rail (`omp.btw.aside`), turning `success` once any turn steered the main session.
 * Folded: a single thin line carrying the badge (`aside` or `btw`), topic question, and any non-redundant steer
 * summary or delivery status. Expanded: head with hover tools & menu (Tern) or fold hint (terminal), multi-turn
 * thread body with images, markdown answers, steer blocks/status, and optional terminal key hints.
 *
 * Terminal look: `omp.btw.aside` (`src/ui/styles/messages/btw-aside.ts`); Tern: `btw-aside.css`.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { type Accessor, type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspMenuEntry, TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import { sanitizeErrorLine } from "../../modes/view-model/chrome/error-block";
import type { BtwInjectState } from "../../modes/view-model/overlays/btw-inject";
import type { BtwNoteAction, BtwNoteHost } from "../../modes/view-model/overlays/btw-note";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	formatBtwInjectText,
	getBtwCopyText,
	getBtwLatestTurn,
	getBtwTurns,
	resolveBtwInject,
} from "../../session/btw-history-model";
import { splitBtwInject } from "../../session/btw-inject";
import type { BtwInjectDetails } from "../../session/transcript/messages";
import {
	BtwAnswerBody,
	type SideAnswerSecrets,
	sideMarkdown,
	SideText,
	topicSpans,
} from "../overlays/panels/btw-answer";
import { type SideFigureOptions, SideFigures } from "../overlays/panels/btw-figures";
import { BtwImages, btwQuestionText } from "../overlays/panels/btw-question";
import { SideThinking, type SideThinkingDisplay, SideThinkingView } from "../overlays/panels/btw-thinking";
import { providerDisplayText } from "./provider-text";
import css from "./btw-aside.css" with { type: "text" };

installNativeStylesheet("omp-btw-aside", css);

/** Where an auto-steered request stands: on its way, delivered, or not passed on. */
export type BtwAsideDelivery = "sending" | "sent" | "failed";

/**
 * What became of a message the side answer did not settle: the agent got it as written, it stays unsent, or the
 * user took its queued steer back to the editor.
 */
export type BtwAsideHandBack = "agent" | "editor" | "unsent";

/** Per-turn runtime state layered onto a {@link BtwHistoryRecord} (mid-turn auto-steer delivery, hand-back, staging). */
export interface SideTurnMeta {
	readonly delivery?: BtwAsideDelivery;
	readonly handBack?: BtwAsideHandBack;
	/** True while waiting the brief double-Enter direct-steer window before dispatching the side turn. */
	readonly staging?: boolean;
	/** The `btw → main` message queued for this turn, if any. */
	readonly injected?: AgentMessage;
	/** True when this turn ran in mid-turn auto-steer (`working`) mode rather than ask-first `/btw` mode. */
	readonly autoSteer?: boolean;
}

export interface BtwCardProps {
	/** Badge label: `"aside"` for mid-turn auto-steer threads, `"btw"` for explicit `/btw` threads. */
	readonly name: "aside" | "btw";
	readonly record: Accessor<BtwHistoryRecord>;
	/** The first turn the card draws, heading it with its question; default `0`. Earlier ones show in other cards. */
	readonly firstTurn?: Accessor<number>;
	/** Per-turn auto-steer metadata keyed by turn index (`0` = opening turn, `1+` = follow-ups). */
	readonly turnMeta?: Accessor<ReadonlyMap<number, SideTurnMeta>>;
	readonly showImages?: Accessor<boolean>;
	/** How the answers' figures draw; absent: they stay Markdown. */
	readonly figures?: SideFigureOptions;
	/** How the turns' thinking shows; absent: in full. */
	readonly thinking?: SideThinkingDisplay;
	readonly folded: Accessor<boolean>;
	/** Key hint for folding/expanding this card (shown on the newest card in plain terminals). */
	readonly foldKey: Accessor<string>;
	/** True in Tern (native click/hover/menu); defaults to true when omitted. */
	readonly native?: Accessor<boolean>;
	/** True when the composer currently targets this card for follow-ups. */
	readonly active?: Accessor<boolean>;
	/** Bumped when host state (menu, inject states) changed. */
	readonly revision?: Accessor<number>;
	readonly host: BtwNoteHost;
	readonly obfuscator?: SideAnswerSecrets;
}

/** What the head and the folded line of a side answer share. */
export interface SideAnswerLineProps {
	readonly name: "aside" | "btw";
	readonly question: string;
	readonly running: boolean;
	readonly native: boolean;
	/** Key hint for folding/expanding this card; empty when none applies. */
	readonly foldKey: string;
	readonly menu?: readonly TspMenuEntry[];
	/** Action id emitted when the user clicks to fold or expand. */
	readonly toggle: string;
	readonly obfuscator?: SideAnswerSecrets;
}

/** A side answer's question as muted spans, its code in `mono`. */
export function sideQuestionSpans(question: string, obfuscator?: SideAnswerSecrets): TspSpan[] {
	const shown = providerDisplayText(sanitizeDisplayText(question), obfuscator?.());
	return topicSpans(shown).map(span => ({ s: "muted", ...span }));
}

/** Inline trailing spans for a steer passed to main on a single collapsed line. */
export function steerSummarySpans(request: string, obfuscator?: SideAnswerSecrets): TspSpan[] {
	const shown = providerDisplayText(sanitizeDisplayText(request), obfuscator?.()).replace(/\s+/g, " ").trim();
	return [{ s: "accent", t: "  → " }, ...topicSpans(shown).map(span => ({ s: "muted", ...span }))];
}

/** Error line shared by mid-turn asides and `/btw` notes. */
export function SideAnswerError(props: { readonly text: string }): JSXNode {
	return <text key="error" role="omp.btw.aside.error" wrap="word" spans={[{ s: "error", t: props.text }]} />;
}

/** What renders inside {@link SideAnswerShell}: the shared head/folded line and expanded body. */
export interface SideAnswerContent {
	readonly line: SideAnswerLineProps;
	readonly folded: boolean;
	readonly foldedSummary?: readonly TspSpan[];
	readonly foldedStatus?: TspSpan;
	readonly headClick?: string;
	readonly headStatus?: TspSpan;
	readonly headTools?: JSXNode;
	readonly body: JSXNode;
}

/**
 * Shared frame for side answers: a stable accented/success rail `<col>` that swaps between a thin
 * single-line folded row and an expanded head + body without remounting the outer node.
 */
export function SideAnswerShell(props: {
	readonly folded: Accessor<boolean>;
	readonly tone: Accessor<"success" | undefined>;
	readonly outsideAction?: Accessor<string | undefined>;
	readonly onAction: (action: string) => void;
	readonly render: () => SideAnswerContent;
}): JSXNode {
	return (
		<col
			role="omp.btw.aside"
			tone={props.tone}
			gap={() => (props.folded() ? "none" : "sm")}
			actions={
				props.outsideAction
					? () => {
							const outside = props.outsideAction?.();
							return outside ? { outside } : undefined;
						}
					: undefined
			}
			onAction={props.onAction}
		>
			{() => {
				const content = props.render();
				if (content.folded) {
					return (
						<SideAnswerFolded {...content.line} summary={content.foldedSummary} status={content.foldedStatus} />
					);
				}
				return [
					<SideAnswerHead
						{...content.line}
						click={content.headClick}
						status={content.headStatus}
						tools={content.headTools}
					/>,
					content.body,
				];
			}}
		</col>
	);
}

function labelledQuestion({ name, obfuscator }: SideAnswerLineProps, question: string): TspSpan[] {
	return [
		{ s: "accent", t: `${currentTheme().symbols.symbol("btw.aside")} ${name}`.trimStart() },
		{ s: "muted", t: "  " },
		...sideQuestionSpans(question, obfuscator),
	];
}

function keyHint(props: SideAnswerLineProps, verb: string): JSXNode {
	return (
		!props.native &&
		props.foldKey !== "" && <text key="hint" shrink={0} spans={[{ s: "dim", t: `${props.foldKey} ${verb}` }]} />
	);
}

/** The head of an open side answer: its label and question, fold chevron, a spinner while it runs, its status and tools. */
export function SideAnswerHead(
	props: SideAnswerLineProps & {
		/** The action of a click on the head itself. */
		readonly click?: string;
		readonly status?: TspSpan;
		/** Tools at the end of the head, shown while the pointer is on the answer. */
		readonly tools?: JSXNode;
	},
): JSXNode {
	const { menu, click, foldKey } = props;
	return (
		<row
			key="head"
			role="omp.btw.aside.head"
			gap="sm"
			align="center"
			actions={click || menu ? { ...(click ? { click } : {}), ...(menu ? { menu, hold: menu } : {}) } : undefined}
		>
			<text role="omp.btw.aside.question" wrap="word" spans={labelledQuestion(props, props.question)} />
			{props.native && (
				<icon
					key="chev"
					name="chev"
					shrink={0}
					title={`Fold${foldKey && `  ${foldKey}`}`}
					actions={{ click: props.toggle }}
				/>
			)}
			{props.running && <spinner key="spinner" />}
			{props.status && <text key="note" role="omp.btw.aside.note" shrink={0} spans={[props.status]} />}
			{props.native && props.tools && (
				<row key="tools" role="omp.btw.aside.tools" align="center" gap="xs">
					{props.tools}
				</row>
			)}
			{keyHint(props, "fold")}
		</row>
	);
}

/** A side answer folded to a single thin line: its label, question, optional inline summary, spinner, and status. */
export function SideAnswerFolded(
	props: SideAnswerLineProps & {
		readonly status?: TspSpan;
		/** Inline trailing spans kept on the same single truncated line (e.g. a steer passed to main). */
		readonly summary?: readonly TspSpan[];
	},
): JSXNode {
	const { menu, foldKey } = props;
	const spans = [...labelledQuestion(props, props.question.replace(/\s+/g, " ").trim()), ...(props.summary ?? [])];
	return (
		<row
			key="folded"
			role="omp.btw.aside.folded"
			gap="sm"
			align="center"
			title={props.native ? `Show this ${props.name}${foldKey && `  ${foldKey}`}` : undefined}
			actions={{ click: props.toggle, ...(menu ? { menu, hold: menu } : {}) }}
		>
			<text key="question" role="omp.btw.aside.question" lines={1} truncate="end" spans={spans} />
			{props.native && <icon key="chev" name="chev-r" shrink={0} />}
			{props.running && <spinner key="spinner" />}
			{props.status && <text key="note" role="omp.btw.aside.note" shrink={0} spans={[props.status]} />}
			{keyHint(props, "expand")}
		</row>
	);
}

const HAND_BACK_NOTE: Readonly<Record<BtwAsideHandBack, string>> = {
	agent: "Sent to the agent as you wrote it",
	editor: "Back in the editor",
	unsent: "Not sent",
};

const DELIVERY_NOTE: Readonly<Record<BtwAsideDelivery, TspSpan>> = {
	sending: { s: "dim", t: "Passing to the agent…" },
	sent: { s: "success", t: "Passed to the agent" },
	failed: { s: "warning", t: "Not passed to the agent" },
};

const STAGING_NOTE: TspSpan = { s: "dim", t: "Enter again to steer" };

const FAILED: TspSpan = { s: "error", t: "Failed" };

const TURN_STATUS: Partial<Record<BtwHistoryTurn["status"], TspSpan>> = {
	error: FAILED,
	interrupted: { s: "warning", t: "Interrupted" },
	cancelled: { s: "warning", t: "Cancelled" },
};

const NOTE_ACTIONS: Readonly<Record<BtwNoteAction, true>> = {
	"btw-focus": true,
	"btw-blur": true,
	"btw-expand": true,
	"btw-reply": true,
	"btw-fold": true,
	"btw-copy": true,
	"btw-copy-conversation": true,
	"btw-inject": true,
	"btw-steer": true,
	"btw-branch": true,
	"btw-stop": true,
	"btw-history": true,
};

/**
 * A request a side answer passed to the agent (`BTW_INJECT_MESSAGE_TYPE`), as the transcript shows it: a
 * `btw → main` head (or the subagent's name) over its text, behind the same rail as the side answer, never as a
 * user bubble.
 */
export function BtwToAgent(props: {
	/** The subagent it went to; undefined for main. */
	readonly agent?: string;
	readonly content: string | readonly { readonly type: string; readonly text?: string }[];
	readonly obfuscator?: SideAnswerSecrets;
}): JSXNode {
	const { content } = props;
	const text = typeof content === "string" ? content : content.map(part => part.text ?? "").join("");
	return (
		<col role="omp.btw.aside" tone="success" gap="sm">
			<text
				key="head"
				role="omp.btw.aside.question"
				spans={[{ s: "accent", t: `btw → ${props.agent ?? "main"}` }]}
			/>
			<md key="body" role="omp.btw.aside.answer" {...sideMarkdown(text, props.obfuscator)} />
		</col>
	);
}

/**
 * `btw → main` requests a side card shows, per owning transcript and keyed by the correlation id their `details`
 * carry, each with whether that transcript has the card or puts it back. Keyed by id, not by message: a
 * worker-homed agent's messages reach the transcript as structured clones, so the object the request was queued
 * as is never the one drawn. Scoped per transcript so secondary views without the card (e.g. Rewind) still draw
 * the saved request.
 */
const asideCards = new WeakMap<object, Map<string, () => boolean>>();

/** Records that the `btw → main` request carrying `asideId` shows in a side card of `owner` while `shown` holds. */
export function showInAsideCard(owner: object, asideId: string, shown: () => boolean): void {
	let cards = asideCards.get(owner);
	if (!cards) {
		cards = new Map();
		asideCards.set(owner, cards);
	}
	cards.set(asideId, shown);
}

/** Forgets `asideId`'s card from `owner`: a request with no card on screen draws in that transcript again. */
export function forgetAsideCard(owner: object, asideId: string): void {
	const cards = asideCards.get(owner);
	if (!cards) return;
	cards.delete(asideId);
	if (cards.size === 0) asideCards.delete(owner);
}

/** Whether a side card of `owner` already shows the request with these details: `owner` then draws nothing for it. */
export function shownInAsideCard(details: BtwInjectDetails | undefined, owner: object | undefined): boolean {
	if (!owner || !details?.asideId) return false;
	return asideCards.get(owner)?.get(details.asideId)?.() ?? false;
}

/**
 * Auto-steer answer parts: prose without `<inject>` markup, plus a non-verbatim steer request when the
 * model extracted a narrower slice or added side-thread context (verbatim `<inject/>` steers omit the echo).
 */
function autoSteerParts(
	answer: string,
	question: string,
): { prose: string; request?: string; last?: "prose" | "request" } {
	const parts = splitBtwInject(answer);
	if (!parts) return { prose: answer.trim(), last: "prose" };
	const prose = `${parts.before}${parts.after}`.trim();
	if (parts.closed) {
		const resolved = resolveBtwInject(answer, question);
		return {
			prose,
			...(resolved && !resolved.verbatim ? { request: resolved.text } : {}),
			last: parts.after.trim() ? "prose" : undefined,
		};
	}
	const streaming = formatBtwInjectText(parts.inject);
	return {
		prose,
		...(streaming ? { request: streaming } : {}),
		last: "request",
	};
}

function metaStatusSpan(meta: SideTurnMeta | undefined, turn: BtwHistoryTurn): TspSpan | undefined {
	if (!meta) return undefined;
	if (meta.staging) return STAGING_NOTE;
	if (meta.handBack) return { s: "dim", t: HAND_BACK_NOTE[meta.handBack] };
	if (meta.delivery && (resolveBtwInject(turn.answer, turn.question) !== undefined || meta.delivery === "failed")) {
		return DELIVERY_NOTE[meta.delivery];
	}
	return undefined;
}

function turnSteeredMain(
	record: BtwHistoryRecord,
	turn: BtwHistoryTurn,
	index: number,
	meta: SideTurnMeta | undefined,
	host: BtwNoteHost,
): string | undefined {
	if (meta?.delivery === "sent" && !meta.handBack) {
		return resolveBtwInject(turn.answer, turn.question)?.text;
	}
	if (host.injectState(record, index) === "sent") {
		return resolveBtwInject(turn.answer, turn.question)?.text;
	}
	return undefined;
}

function AutoSteerTurnBody(props: {
	readonly turn: BtwHistoryTurn;
	readonly meta: SideTurnMeta | undefined;
	readonly retryAction?: string;
	readonly retryKey?: string;
	readonly obfuscator?: SideAnswerSecrets;
	readonly figures?: SideFigures;
	readonly scope: string;
}): JSXNode {
	const { turn, meta } = props;
	const running = turn.status === "running";
	const { prose, request, last } = autoSteerParts(turn.answer, turn.question);
	const out: JSXNode[] = [];
	if (prose) {
		out.push(
			<SideText
				nodeKey="answer"
				role="omp.btw.aside.answer"
				text={prose}
				growing={running && last === "prose"}
				stream={running}
				obfuscator={props.obfuscator}
				figures={props.figures}
				scope={props.scope}
			/>,
		);
	}
	if (request !== undefined && !meta?.handBack) {
		out.push(
			<text
				key="request"
				role="omp.btw.aside.request"
				wrap="word"
				spans={[
					{ s: "accent", t: "→ " },
					{
						s: "muted",
						t: providerDisplayText(request, props.obfuscator?.(), running && last === "request"),
					},
				]}
			/>,
		);
	}
	if (meta?.delivery === "failed" && !meta.handBack && props.retryAction) {
		const spans: TspSpan[] = [
			{ s: "customMessageLabel", t: "Retry steer" },
			...(props.retryKey ? [{ s: "dim", t: `  ${props.retryKey}` } as TspSpan] : []),
		];
		out.push(
			<text
				key="retry"
				role="omp.btw.inject.action"
				title={`Retry steer${props.retryKey ? `  ${props.retryKey}` : ""}`}
				actions={{ click: props.retryAction }}
				spans={spans}
			/>,
		);
	}
	if (turn.status === "error") {
		out.push(<SideAnswerError text={turn.error ? sanitizeErrorLine(turn.error) : "Failed"} />);
	}
	return out;
}

function AskFirstTurnBody(props: {
	readonly turn: BtwHistoryTurn;
	readonly inject: BtwInjectState | undefined;
	readonly sendAction?: string;
	readonly sendKey?: string;
	readonly obfuscator?: SideAnswerSecrets;
	readonly figures?: SideFigures;
	readonly scope: string;
}): JSXNode {
	const { turn } = props;
	const running = turn.status === "running";
	const hasAnswer = turn.answer.trim().length > 0;
	const out: JSXNode[] = [];
	if (hasAnswer) {
		out.push(
			<BtwAnswerBody
				role="omp.btw.aside.answer"
				answer={turn.answer}
				fallbackInjectText={btwQuestionText(turn)}
				inject={props.inject}
				stream={running}
				sendAction={props.sendAction}
				sendKey={props.sendKey}
				obfuscator={props.obfuscator}
				figures={props.figures}
				scope={props.scope}
			/>,
		);
	}
	if (turn.status === "error") {
		out.push(<SideAnswerError text={turn.error ? sanitizeErrorLine(turn.error) : "Failed"} />);
	} else if (!hasAnswer && !running) {
		out.push(<text role="omp.btw.pending" spans={[{ s: "dim", t: "No answer text." }]} />);
	}
	return out;
}

export function BtwCard(props: BtwCardProps): JSXNode {
	const figures = props.figures && new SideFigures(props.figures);
	const thinkingView = new SideThinkingView(props.thinking);
	const run = (action: string): void => {
		if (Object.hasOwn(NOTE_ACTIONS, action)) props.host.run(props.record(), action as BtwNoteAction);
	};
	const latestSentSteerOf = (
		record: BtwHistoryRecord,
		metaMap: ReadonlyMap<number, SideTurnMeta> | undefined,
	): string | undefined => {
		const turns = getBtwTurns(record);
		const first = props.firstTurn?.() ?? 0;
		for (let i = turns.length - 1; i >= first; i--) {
			const sent = turnSteeredMain(record, turns[i]!, i, metaMap?.get(i), props.host);
			if (sent !== undefined) return sent;
		}
		return undefined;
	};
	return (
		<SideAnswerShell
			folded={props.folded}
			tone={() => {
				props.revision?.();
				return latestSentSteerOf(props.record(), props.turnMeta?.()) !== undefined ? "success" : undefined;
			}}
			outsideAction={() => (props.active?.() ? "btw-blur" : undefined)}
			onAction={run}
			render={() => {
				const record = props.record();
				const first = props.firstTurn?.() ?? 0;
				const metaMap = props.turnMeta?.();
				const folded = props.folded();
				const foldKey = props.foldKey();
				const native = props.native?.() ?? true;
				const active = props.active?.() ?? false;
				props.revision?.();
				figures?.track();
				thinkingView.track();
				return untrack(() => {
					const menu = props.host.menu(record, folded);
					const turns = getBtwTurns(record);
					const latest = getBtwLatestTurn(record);
					const latestIndex = turns.length - 1;
					const latestMeta = metaMap?.get(latestIndex);
					const firstMeta = metaMap?.get(first);
					const headQuestion = (first === 0 ? record.title : undefined) ?? btwQuestionText(turns[first]!);
					const sentSteer = latestSentSteerOf(record, metaMap);
					const canInject = props.host.canInject?.(record) ?? false;
					const latestStatus = TURN_STATUS[latest.status];
					const latestMetaNote = metaStatusSpan(latestMeta, latest);
					const firstMetaNote = metaStatusSpan(firstMeta, turns[first]!);
					const sameAsHead =
						sentSteer !== undefined && formatBtwInjectText(sentSteer) === formatBtwInjectText(headQuestion);
					const foldedSummary =
						sentSteer !== undefined && !sameAsHead && !latestMeta?.handBack && !latestMeta?.staging
							? steerSummarySpans(sentSteer, props.obfuscator)
							: undefined;
					const foldedStatus: TspSpan | undefined =
						foldedSummary !== undefined
							? undefined
							: (latestMetaNote ??
								(sentSteer !== undefined && sameAsHead
									? { s: "success", t: props.name === "aside" ? "Passed to the agent" : "Sent to main" }
									: undefined) ??
								latestStatus ??
								(canInject ? { s: "accent", t: "Steer ready" } : undefined));
					const line: SideAnswerLineProps = {
						name: props.name,
						question: headQuestion,
						running: latest.status === "running",
						native,
						foldKey,
						menu: native ? menu : undefined,
						toggle: folded ? "btw-expand" : "btw-fold",
						obfuscator: props.obfuscator,
					};
					const tool = (key: string, iconName: string, title: string) => (
						<icon
							key={key}
							role="omp.btw.aside.tool"
							name={iconName}
							title={title}
							actions={{ click: `btw-${key}` }}
						/>
					);
					const headStatus =
						latestIndex === first
							? (firstMetaNote ?? (latestStatus === FAILED ? undefined : latestStatus))
							: firstMetaNote;
					return {
						line,
						folded,
						foldedSummary,
						foldedStatus,
						headClick: native ? "btw-focus" : undefined,
						headStatus,
						headTools: [
							!active &&
								!line.running &&
								(props.host.canFollowUp?.() ?? true) &&
								tool("reply", "corner-down-right", "Follow up in this thread"),
							props.host.canSteer(record) && tool("steer", "send", "Steer with this"),
							props.host.canBranch(record) && tool("branch", "branch", "Branch into chat"),
							getBtwCopyText(record, first) !== undefined && tool("copy", "copy", "Copy answer"),
						],
						body: folded
							? undefined
							: [
									...turns.slice(first).map((turn, offset) => {
										const index = first + offset;
										const meta = metaMap?.get(index);
										const inject = props.host.injectState(record, index);
										const isAutoSteer = meta?.autoSteer ?? (props.name === "aside" && inject === undefined);
										const thinking = thinkingView.text(turn.thinking);
										const answered = turn.answer.trim() !== "";
										// Nothing to show under the head yet: an empty column would still take a gap.
										if (
											index === first &&
											turn.status === "running" &&
											!answered &&
											!thinking &&
											!turn.images?.length
										) {
											return null;
										}
										const isLatest = index === latestIndex;
										const turnNote = index > first ? metaStatusSpan(meta, turn) : undefined;
										const questionSpans: TspSpan[] =
											index > first
												? [
														...sideQuestionSpans(btwQuestionText(turn), props.obfuscator),
														...(turnNote ? [{ s: "dim", t: "  " } as TspSpan, turnNote] : []),
													]
												: [];
										return (
											<col key={`turn-${index}`} role="omp.btw.aside.turn" gap="sm">
												{index > first && (
													<text role="omp.btw.aside.question" wrap="word" spans={questionSpans} />
												)}
												<BtwImages images={turn.images} showImages={props.showImages} />
												{thinking && (
													<SideThinking
														view={thinkingView}
														text={thinking}
														stream={turn.status === "running"}
														answered={answered}
														scope={`${index}`}
														obfuscator={props.obfuscator}
													/>
												)}
												{isAutoSteer ? (
													<AutoSteerTurnBody
														turn={turn}
														meta={meta}
														retryAction={isLatest && canInject ? "btw-inject" : undefined}
														retryKey={isLatest && canInject ? props.host.injectKey?.() : undefined}
														obfuscator={props.obfuscator}
														figures={figures}
														scope={`${index}`}
													/>
												) : (
													<AskFirstTurnBody
														turn={turn}
														inject={inject}
														sendAction={isLatest && canInject ? "btw-inject" : undefined}
														sendKey={isLatest && canInject ? props.host.injectKey?.() : undefined}
														obfuscator={props.obfuscator}
														figures={figures}
														scope={`${index}`}
													/>
												)}
											</col>
										);
									}),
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
