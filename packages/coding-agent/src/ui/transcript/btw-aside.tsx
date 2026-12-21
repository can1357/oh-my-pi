/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A mid-turn side answer in the transcript (`steeringTarget: aside`): one per message sent while the agent works,
 * drawn like the agent's own output behind an accent rail. A muted head line carries the message; the answer
 * follows as Markdown (never the `<inject>` markup), then the request it passed to the agent and where that
 * stands. Main's transcript does not show that request again. Its rail is the accent color, the success color
 * once a request it passed reached main.
 *
 * Terminal look: `omp.btw.aside` (`src/ui/styles/messages/btw-aside.ts`); Tern: `btw-aside.css`.
 */
import { type Accessor, type JSXNode } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayText } from "../../extensibility/inventory/display-text";
import { type BtwHistoryTurn, formatBtwInjectText } from "../../session/btw-history-model";
import { splitBtwInject } from "../../session/btw-inject";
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
}): JSXNode {
	const { content } = props;
	const text = typeof content === "string" ? content : content.map(part => part.text ?? "").join("");
	return (
		<col role="omp.btw.aside" tone="success" gap="sm">
			<text key="head" role="omp.btw.aside.question" spans={[{ s: "accent", t: "btw → main" }]} />
			<md key="body" role="omp.btw.aside.answer" text={sanitizeDisplayText(text)} />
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

/** The answer's prose (the `<inject>` block taken out) and the block's text, while it streams too. */
function answerParts(answer: string): { prose: string; request?: string } {
	const parts = splitBtwInject(answer);
	if (!parts) return { prose: answer.trim() };
	const request = formatBtwInjectText(parts.inject);
	return { prose: `${parts.before}${parts.after}`.trim(), ...(request ? { request } : {}) };
}

export function BtwAside(props: BtwAsideProps): JSXNode {
	// Its rail turns `success` once the request it passed reached main.
	const passed = (): boolean => props.delivery() === "sent" && answerParts(props.turn().answer).request !== undefined;
	return (
		<col role="omp.btw.aside" tone={() => (passed() ? "success" : undefined)} gap="sm">
			{() => {
				const turn = props.turn();
				const { prose, request } = answerParts(turn.answer);
				const running = turn.status === "running";
				const handBack = props.handBack();
				const delivery = request === undefined && !handBack ? undefined : props.delivery();
				const out: JSXNode[] = [
					<row key="head" role="omp.btw.aside.head" gap="sm" align="center">
						<text
							role="omp.btw.aside.question"
							wrap="word"
							spans={[
								{ s: "accent", t: `${currentTheme().symbols.symbol("btw.aside")} aside`.trimStart() },
								{ s: "muted", t: `  ${sanitizeDisplayText(turn.question)}` },
							]}
						/>
						{running && <spinner key="spinner" />}
					</row>,
				];
				if (prose)
					out.push(
						<md
							key="answer"
							role="omp.btw.aside.answer"
							text={sanitizeDisplayText(prose)}
							stream={running ? true : undefined}
						/>,
					);
				if (request !== undefined)
					out.push(
						<text
							key="request"
							role="omp.btw.aside.request"
							wrap="word"
							spans={[
								{ s: "accent", t: "→ " },
								{ s: "muted", t: sanitizeDisplayText(request) },
							]}
						/>,
					);
				if (turn.status === "error" && turn.error)
					out.push(
						<text
							key="error"
							role="omp.btw.aside.error"
							wrap="word"
							spans={[{ s: "error", t: sanitizeDisplayText(turn.error) }]}
						/>,
					);
				const note =
					handBack && delivery !== "sending"
						? { s: "dim", t: HAND_BACK_NOTE[handBack] }
						: delivery
							? DELIVERY_NOTE[delivery]
							: undefined;
				if (note) out.push(<text key="note" role="omp.btw.aside.note" spans={[note]} />);
				return out;
			}}
		</col>
	);
}
