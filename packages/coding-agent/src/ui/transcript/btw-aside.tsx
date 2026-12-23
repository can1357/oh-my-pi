/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A mid-turn side answer in the transcript (`steeringTarget: aside`): one per message sent while the agent works,
 * drawn like the agent's own output behind an accent rail. A muted head line carries the message and where its
 * request to the agent stands, and folds the card on click; the answer follows as Markdown (never the `<inject>`
 * markup), then that request. Main's transcript does not show it again. Its rail is the accent color, the success color
 * once a request it passed reached main. Folded, it is one line, plus the request when main got one: that line is
 * then the only place the transcript shows it.
 *
 * Terminal look: `omp.btw.aside` (`src/ui/styles/messages/btw-aside.ts`); Tern: `btw-aside.css`.
 */
import { type Accessor, type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspMenuEntry, TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import { type BtwHistoryTurn, formatBtwInjectText } from "../../session/btw-history-model";
import { splitBtwInject } from "../../session/btw-inject";
import { type SideAnswerSecrets, sideMarkdown, topicSpans } from "../overlays/panels/btw-answer";
import { providerDisplayText } from "./provider-text";
import css from "./btw-aside.css" with { type: "text" };

installNativeStylesheet("omp-btw-aside", css);

/** Where the request passed to the agent stands: on its way, delivered, or not passed on. */
export type BtwAsideDelivery = "sending" | "sent" | "failed";

/** What became of a message the side answer did not settle: the agent got it as written, or the composer did. */
export type BtwAsideHandBack = "agent" | "editor";

export interface BtwAsideProps {
	readonly turn: Accessor<Pick<BtwHistoryTurn, "question" | "answer" | "status" | "error">>;
	readonly delivery: Accessor<BtwAsideDelivery | undefined>;
	readonly handBack: Accessor<BtwAsideHandBack | undefined>;
	readonly folded: Accessor<boolean>;
	/** The key that folds or opens this card, as shown; empty when it acts on another card or is unbound. */
	readonly foldKey: Accessor<string>;
	/** Whether the surface takes clicks on icons (Tern); a terminal shows the key instead. */
	readonly native: Accessor<boolean>;
	readonly toggle: () => void;
	readonly obfuscator?: SideAnswerSecrets;
}

/** What the head and the folded line of a side answer (a mid-turn aside or a /btw note) share. */
export interface SideAnswerLineProps {
	readonly name: "aside" | "btw";
	readonly question: string;
	readonly running: boolean;
	/** Whether the surface takes clicks on icons (Tern); a terminal shows the key instead. */
	readonly native: boolean;
	/** The key that folds or opens it, as shown; empty when it has none. */
	readonly foldKey: string;
	/** The action that folds it (head) or opens it (folded line). */
	readonly toggle: string;
	readonly menu?: readonly TspMenuEntry[];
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
	/** Where the answer stands, at the end of the open head. */
	readonly headStatus?: TspSpan;
	readonly headTools?: JSXNode;
	readonly body?: JSXNode;
}

/**
 * Shared frame for mid-turn asides and `/btw` notes: a stable accented/success rail `<col>` that swaps
 * between a thin single-line folded row and an expanded head + body without remounting the outer node.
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
};

const DELIVERY_NOTE: Readonly<Record<BtwAsideDelivery, TspSpan>> = {
	sending: { s: "dim", t: "Passing to the agent…" },
	sent: { s: "success", t: "Passed to the agent" },
	failed: { s: "warning", t: "Not passed to the agent" },
};

/**
 * A request a side answer passed to the agent (`BTW_INJECT_MESSAGE_TYPE`), as the transcript shows it: a
 * `btw → main` head over its text, behind the same rail as the side answer, never as a user bubble.
 */
export function BtwToMain(props: {
	readonly content: string | readonly { readonly type: string; readonly text?: string }[];
	readonly obfuscator?: SideAnswerSecrets;
}): JSXNode {
	const { content } = props;
	const text = typeof content === "string" ? content : content.map(part => part.text ?? "").join("");
	return (
		<col role="omp.btw.aside" tone="success" gap="sm">
			<text key="head" role="omp.btw.aside.question" spans={[{ s: "accent", t: "btw → main" }]} />
			<md key="body" role="omp.btw.aside.answer" {...sideMarkdown(text, props.obfuscator)} />
		</col>
	);
}

/** `btw → main` messages an aside card shows, each with whether that card is on screen now. */
const asideCards = new WeakMap<object, () => boolean>();

/** Records that `message` (a queued `btw → main` request) shows in an aside card while `onScreen` holds. */
export function showInAsideCard(message: object, onScreen: () => boolean): void {
	asideCards.set(message, onScreen);
}

/** Whether an aside card on screen already shows `message`: main's transcript then draws nothing for it. */
export function shownInAsideCard(message: object): boolean {
	return asideCards.get(message)?.() ?? false;
}

/**
 * The answer's prose (the `<inject>` block taken out) and the block's text, while it streams too. `last` is the part
 * the answer ends in: the only one whose end may still be cut off mid-stream.
 */
function answerParts(answer: string): { prose: string; request?: string; last?: "prose" | "request" } {
	const parts = splitBtwInject(answer);
	if (!parts) return { prose: answer.trim(), last: "prose" };
	const request = formatBtwInjectText(parts.inject);
	return {
		prose: `${parts.before}${parts.after}`.trim(),
		...(request ? { request } : {}),
		last: !parts.closed ? "request" : parts.after.trim() ? "prose" : undefined,
	};
}

export function BtwAside(props: BtwAsideProps): JSXNode {
	// Its rail turns `success` once the request it passed reached main.
	const tone = (): "success" | undefined =>
		props.delivery() === "sent" && answerParts(props.turn().answer).request !== undefined ? "success" : undefined;
	return (
		<SideAnswerShell
			folded={props.folded}
			tone={tone}
			onAction={action => {
				if (action === "aside-toggle") props.toggle();
			}}
			render={() => {
				const turn = props.turn();
				const folded = props.folded();
				const handBack = props.handBack();
				const rawDelivery = props.delivery();
				const native = props.native();
				const foldKey = props.foldKey();
				return untrack(() => {
					const { prose, request, last } = answerParts(turn.answer);
					const running = turn.status === "running";
					const delivery = request === undefined ? undefined : rawDelivery;
					const sent = delivery === "sent" && !handBack;
					const note: TspSpan | undefined = handBack
						? { s: "dim", t: HAND_BACK_NOTE[handBack] }
						: delivery
							? DELIVERY_NOTE[delivery]
							: undefined;
					const line: SideAnswerLineProps = {
						name: "aside",
						question: turn.question,
						running,
						native,
						foldKey,
						toggle: "aside-toggle",
						obfuscator: props.obfuscator,
					};
					return {
						line,
						folded,
						foldedSummary:
							sent && request !== undefined ? steerSummarySpans(request, props.obfuscator) : undefined,
						foldedStatus: sent
							? undefined
							: (note ?? (turn.status === "error" ? { s: "error", t: "Failed" } : undefined)),
						headClick: "aside-toggle",
						headStatus: note,
						body: folded
							? undefined
							: [
									prose && (
										<md
											key="answer"
											role="omp.btw.aside.answer"
											{...sideMarkdown(prose, props.obfuscator, running && last === "prose")}
											stream={running ? true : undefined}
										/>
									),
									request !== undefined && (
										<text
											key="request"
											role="omp.btw.aside.request"
											wrap="word"
											spans={[
												{ s: "accent", t: "→ " },
												{
													s: "muted",
													t: providerDisplayText(
														request,
														props.obfuscator?.(),
														running && last === "request",
													),
												},
											]}
										/>
									),
									turn.status === "error" && turn.error && (
										<SideAnswerError text={sanitizeDisplayText(turn.error)} />
									),
								],
					};
				});
			}}
		/>
	);
}
