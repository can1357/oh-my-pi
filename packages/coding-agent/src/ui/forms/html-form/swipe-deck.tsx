/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The swipe deck dialog: an ask whose form is a `<booldeck>` deck, drawn as a stack of cards in the ask card's
 * chrome (`omp.ask.card`) with the deck's own roles (`omp.swipe.*`). In Tern the pointer throws the top card
 * (`actions.swipe`: right yes, left no, up skip); keys and the round buttons decide it too, and the card they
 * decide flies off (`omp.swipe.gone`). The note button (↑) opens an editor under the deck for the top card's
 * note, which its face shows once saved. A pip per card previews its card on hover and brings it on top on a
 * click. The terminal draws the deck from the model (`../../styles/forms/swipe-deck.ts`).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { flattenLine } from "@oh-my-pi/pi-tui/text/sanitize";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspPropNode, TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { cardContext, cardTitle } from "../../../tools/html-form/data";
import { actionKbd, actionKeyId, cancelKbd, confirmKbd } from "../../keys/hints";
import { ActionButton } from "../../overlays/panels/common";
import "../../styles/forms";
import type { SwipeDeckLook } from "../../styles/forms/swipe-deck";
import { keyTitle } from "../../styles/panels/common";
import { idleCountdown } from "./countdown";
import { formatAskHeaderMeta, sanitizeAskTitle } from "./header";
import { Block, tspSpans } from "./html-form";
import { type MediaState, pictureRowLimit } from "./media";
import { GO_ACT, type SwipeDeckModel, type Verdict } from "./swipe-model";

export interface SwipeDeckProps {
	readonly model: SwipeDeckModel;
	/** A title replacing "Ask" on the header. */
	readonly title?: string;
	/** Reactive count of additional queued dialogs waiting behind this one. */
	readonly queued?: () => number;
	/** Rows of the terminal (pictures shrink on short ones). */
	readonly terminalRows?: () => number;
	/** What became of each picture (by `c<section>.<block>` and `k<card>.<block>` key). */
	readonly media?: () => ReadonlyMap<string, MediaState>;
	/** Copy the host shows while sending the draft skips the deck. */
	readonly skipNotice?: () => string | undefined;
	/** Clock (ms) the countdown reads. */
	readonly now?: () => number;
	/** Idle time (ms) after which the verdicts so far are sent. */
	readonly timeout?: number;
}

/** The action each throw of the top card runs. */
const THROW = { left: "no", right: "yes", up: "skip" } as const;

/** Tone of each verdict: its stamp, its pip, a card leaving with it. */
const TONE: Record<Verdict, TspTone> = { yes: "success", no: "error", skip: "muted" };

/** Where a card sits in the deck. */
type CardRole = "omp.swipe.card" | "omp.swipe.next" | "omp.swipe.gone";

/** Cells of a card's text a pip's preview shows under its question. */
const PREVIEW_CONTEXT = 160;

/**
 * Card `index` (node key `nodeKey`): its pictures, then its question over the rest of its text, the verdict a
 * revisited top card already has and its note, then a stamp per verdict, which Tern shows while the card is
 * dragged that way or leaves with that verdict.
 */
function Card(props: {
	readonly model: SwipeDeckModel;
	readonly index: number;
	readonly role: CardRole;
	readonly nodeKey: string;
	readonly tone?: TspTone;
	readonly media?: ReadonlyMap<string, MediaState>;
	readonly pictureRows: number;
}): JSXNode {
	const { index, nodeKey } = props;
	const card = props.model.cards[index]!;
	const title = cardTitle(card);
	const pictures: JSXNode[] = [];
	const copy: JSXNode[] = [];
	card.blocks.forEach((block, at) => {
		// A leaving card is a copy of the top card it was: keys of its own, pictures of the card's.
		const key = `${nodeKey}.${at}`;
		if (at === title && block.kind === "text") {
			copy.push(<text key={key} role="omp.swipe.title" wrap="word" spans={tspSpans(block.spans)} />);
			return;
		}
		const node = Block({
			nodeKey: key,
			block,
			media: props.media?.get(`k${index}.${at}`),
			maxLines: props.pictureRows,
		});
		if (block.kind === "image" || block.kind === "svg" || block.kind === "mermaid") pictures.push(node);
		else copy.push(node);
	});
	const verdict = props.role === "omp.swipe.card" ? props.model.verdicts()[index] : undefined;
	if (verdict)
		copy.push(
			<text key={`${nodeKey}.verdict`} role="omp.ask.note" spans={verdictSpans(props.model, index, verdict)} />,
		);
	const note = props.model.notes().get(index);
	if (note !== undefined)
		copy.push(<text key={`${nodeKey}.note`} role="omp.ask.note" wrap="word" spans={[{ s: "em", t: `✎ ${note}` }]} />);
	return (
		<col
			key={nodeKey}
			role={props.role}
			tone={props.tone}
			actions={props.role === "omp.swipe.card" ? { swipe: THROW } : undefined}
		>
			{pictures.length > 0 ? (
				<col key="media" role="omp.swipe.media" gap="sm">
					{pictures}
				</col>
			) : null}
			<col key="copy" role="omp.swipe.copy" gap="xs">
				{copy}
			</col>
			<text key="yes" role="omp.swipe.stamp" tone="success" text={card.yes} />
			<text key="no" role="omp.swipe.stamp" tone="error" text={card.no} />
			<text key="skip" role="omp.swipe.stamp" tone="muted" text="Skip" />
		</col>
	);
}

/** `Answered Keep`: the verdict card `index` has, in its tone. */
function verdictSpans(model: SwipeDeckModel, index: number, verdict: Verdict): TspSpan[] {
	return [
		{ s: "muted", t: "Answered " },
		{ s: TONE[verdict], t: model.cardLabel(index, verdict) },
	];
}

/** The tally once every card is decided: `7 Keep · 2 Drop · 1 skipped`. */
function tallySpans(model: SwipeDeckModel): TspSpan[] {
	const tally = model.tally();
	const spans: TspSpan[] = [];
	for (const verdict of ["yes", "no", "skip"] as const) {
		if (tally[verdict] === 0) continue;
		if (spans.length > 0) spans.push({ s: "muted", t: " · " });
		const label = verdict === "skip" ? "skipped" : model.label(verdict);
		spans.push({ s: TONE[verdict], t: `${tally[verdict]} ${label}` });
	}
	return spans;
}

/** The stack: the card under the top one, the top card (or the tally once done), and the card leaving it. */
function Deck(props: {
	readonly model: SwipeDeckModel;
	readonly media?: ReadonlyMap<string, MediaState>;
	readonly pictureRows: number;
}): JSXNode {
	const { model } = props;
	const index = model.current();
	const leaving = model.leaving();
	const card = (at: number, role: CardRole, nodeKey: string, tone?: TspTone): JSXNode =>
		Card({ model, index: at, role, nodeKey, tone, media: props.media, pictureRows: props.pictureRows });
	const children: JSXNode[] = [];
	if (index < model.cards.length) {
		const next = model.next();
		if (next !== undefined) children.push(card(next, "omp.swipe.next", `k${next}`));
		children.push(card(index, "omp.swipe.card", `k${index}`));
	} else {
		const send = keyTitle(actionKeyId("tui.select.confirm", "enter"));
		children.push(
			<col key="done" role="omp.swipe.done" gap="sm" align="center">
				<text role="omp.swipe.done.title" text="That's every card" />
				<text role="omp.swipe.done.tally" spans={tallySpans(model)} />
				<col role="omp.swipe.done.keys" align="center">
					<text role="omp.ask.text" spans={[{ s: "muted", t: `${send} sends your answers` }]} />
					<text role="omp.ask.text" spans={[{ s: "muted", t: "↺ or a dot goes back to a card" }]} />
				</col>
			</col>,
		);
	}
	if (leaving) children.push(card(leaving.card, "omp.swipe.gone", `g${leaving.card}`, TONE[leaving.verdict]));
	return (
		<col key="deck" role="omp.swipe.deck">
			{children}
		</col>
	);
}

/**
 * One pip per card: the top card's accented, the others in their verdict's tone or dim while undecided.
 * Hovering one previews its card ({@link pipPreview}); clicking another brings its card on top.
 */
function Pips(props: { readonly model: SwipeDeckModel }): JSXNode {
	const { model } = props;
	const verdicts = model.verdicts();
	const current = model.current();
	return (
		<col key="pips" align="center">
			<row align="center" gap="sm">
				{model.cards.map((_, index) => {
					const verdict = verdicts[index];
					const s = index === current ? "accent" : verdict ? TONE[verdict] : "dim";
					return (
						<text
							key={`p${index}`}
							role="omp.swipe.pips"
							spans={[{ s, t: "●" }]}
							title={`${index + 1}. ${model.questions[index]}`}
							hovercard={pipPreview(model, index)}
							actions={index === current ? undefined : { click: `${GO_ACT}${index}` }}
						/>
					);
				})}
			</row>
		</col>
	);
}

/** What hovering card `index`'s pip shows: its question over the start of its text, its verdict and note. */
function pipPreview(model: SwipeDeckModel, index: number): TspPropNode {
	const line = (spans: TspSpan[]): TspPropNode => ({ k: "text", p: { wrap: "word", spans } });
	const context = flattenLine(cardContext(model.cards[index]!));
	const verdict = model.verdicts()[index];
	const note = model.notes().get(index);
	return {
		k: "col",
		p: { gap: "xs" },
		c: [
			line([{ s: "strong", t: model.questions[index]! }]),
			...(context ? [line([{ s: "muted", t: truncate(context, PREVIEW_CONTEXT, "…") }])] : []),
			line(verdict ? verdictSpans(model, index, verdict) : [{ s: "dim", t: "Not answered yet" }]),
			...(note === undefined ? [] : [line([{ s: "em", t: `✎ ${note}` }])]),
		],
	};
}

/** The round buttons under the stack (Tern centres them): back, no, note, yes, skip. */
function Buttons(props: { readonly model: SwipeDeckModel }): JSXNode {
	const { model } = props;
	const index = model.current();
	const top = model.cards[index];
	const done = top === undefined ? "Every card is decided" : undefined;
	return (
		<row key="buttons" role="omp.swipe.buttons" align="center" gap="md">
			{/* Tern sizes the back and skip buttons small by their `undo` and `skip` ids. */}
			<ActionButton
				id="undo"
				label="↺"
				tone="warning"
				title={`Back  ${keyTitle("down")}`}
				disabled={index === 0 ? "This is the first card" : undefined}
			/>
			<ActionButton
				id="no"
				label="✕"
				tone="error"
				title={`${top?.no ?? "No"}  ${keyTitle("left")}`}
				disabled={done}
			/>
			<ActionButton id="note" label="✎" tone="accent" title={`Note  ${keyTitle("up")}`} disabled={done} />
			<ActionButton
				id="yes"
				label="♥"
				tone="success"
				title={`${top?.yes ?? "Yes"}  ${keyTitle("right")}`}
				disabled={done}
			/>
			<ActionButton
				id="skip"
				label=""
				icon="frame-next"
				tone="info"
				title={`Skip  ${keyTitle("s")}`}
				disabled={done}
			/>
		</row>
	);
}

/** The editor of the note open on the top card. */
function NoteEditor(props: { readonly model: SwipeDeckModel }): JSXNode {
	const { model } = props;
	const line = model.note();
	if (!line) return null;
	return (
		<col key="note" role="omp.field">
			<editor
				key="input"
				sendable={false}
				maxLines={3}
				placeholder="Note on this card"
				text={line.text}
				cursor={line.cursor}
				onEdit={edit => model.edit(edit)}
			/>
		</col>
	);
}

function Actions(props: { readonly model: SwipeDeckModel; readonly remaining?: number }): JSXNode {
	if (props.model.note())
		return (
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<text role="omp.ask.note" text="blank removes the note" />
				<spacer grow={1} />
				<ActionButton
					id="keep-note"
					label="Keep"
					title={`Keep  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					keys={cancelKbd()}
				/>
				<ActionButton
					id="save-note"
					label="Save"
					tone="accent"
					title={`Save  ${keyTitle(actionKeyId("tui.input.submit", "enter"))}`}
					keys={actionKbd("tui.input.submit", "enter")}
				/>
			</row>
		);
	const finished = props.model.finished();
	return (
		<row key="actions" role="omp.actions" align="center" gap="sm">
			{props.remaining !== undefined ? (
				<text
					role="omp.ask.summary"
					truncate="end"
					spans={[{ s: "muted", t: `Submits these answers in ${Math.ceil(props.remaining / 1000)}s` }]}
				/>
			) : null}
			<spacer grow={1} />
			<ActionButton id="cancel" label="Cancel" title="Cancel" />
			<ActionButton
				id="submit"
				label="Submit"
				tone={finished ? "accent" : undefined}
				title={
					finished ? `Submit  ${keyTitle(actionKeyId("tui.select.confirm", "enter"))}` : "Submit the cards so far"
				}
				keys={finished ? confirmKbd() : undefined}
			/>
		</row>
	);
}

/** The deck dialog; see the module docs. */
export function SwipeDeckDialog(props: SwipeDeckProps): JSXNode {
	const model = props.model;
	const { remaining, restart } = idleCountdown(props.timeout, props.now ?? Date.now, () => model.timeout());
	const pictureRows = (): number => pictureRowLimit(props.terminalRows?.() ?? 40);
	const title = sanitizeAskTitle(props.title);
	const look = (): SwipeDeckLook => ({
		look: "omp.swipe-deck",
		model,
		...(title ? { title } : {}),
		queued: props.queued?.() ?? 0,
		terminalRows: props.terminalRows?.() ?? 40,
		media: props.media?.(),
		skipNotice: props.skipNotice?.(),
		remaining: remaining(),
	});
	return (
		<col
			role="omp.ask.card"
			gap="md"
			reveal="start"
			term={look}
			onKey={key => {
				restart();
				return model.key(key);
			}}
			onPaste={paste => model.paste(paste.text)}
			onAction={(act, event) => {
				restart();
				model.action(act, event.key);
			}}
		>
			<row key="head" role="omp.ask.card.head" align="baseline" gap="sm" justify="between">
				<text role="omp.ask.card.tag" spans={[{ s: "accent", t: title ?? "ask" }]} />
				{() => {
					const right = formatAskHeaderMeta(model.progress(), props.queued?.() ?? 0);
					return <text role="omp.ask.card.progress" spans={[{ s: "muted", t: right }]} />;
				}}
			</row>
			<col key="body" role="omp.ask.card.body" gap="lg" mark={() => (props.skipNotice?.() ? "drop" : undefined)}>
				{() => {
					const media = props.media?.();
					const rows = pictureRows();
					const intro = model.form.sections.flatMap((section, s) => [
						...(section.title.length > 0
							? [<text key={`l${s}`} role="omp.ask.legend" wrap="word" spans={tspSpans(section.title)} />]
							: []),
						...section.blocks.flatMap((block, b) =>
							block.kind === "field"
								? []
								: [Block({ nodeKey: `c${s}.${b}`, block, media: media?.get(`c${s}.${b}`), maxLines: rows })],
						),
					]);
					return [
						intro.length > 0 ? (
							<col key="intro" role="omp.ask.intro" gap="md">
								{intro}
							</col>
						) : null,
						Deck({ model, media, pictureRows: rows }),
						Pips({ model }),
						Buttons({ model }),
					];
				}}
				{() => NoteEditor({ model })}
			</col>
			{() => {
				const notice = props.skipNotice?.();
				return notice ? (
					<text
						key="skip"
						role="omp.ask.skip"
						wrap="word"
						spans={[{ s: "warning", t: `${currentTheme().symbols.symbol("status.warning")} ${notice}` }]}
					/>
				) : null;
			}}
			{() => Actions({ model, remaining: remaining() })}
		</col>
	);
}
