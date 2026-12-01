/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The swipe deck dialog: an ask whose form is a `<booldeck>` deck, drawn as a stack of cards in the ask card's
 * chrome (`omp.ask.card`) with the deck's own roles (`omp.swipe.*`). In Tern the pointer throws the top card
 * (`actions.swipe`: right yes, left no, up skip); keys and the round buttons decide it too, and the card they
 * decide flies off (`omp.swipe.gone`). The ✎ button (or the note key) opens a note on the top card under the
 * deck (`omp.swipe.note`), which shows there once saved. The terminal draws the deck from the model
 * (`../../styles/forms/swipe-deck.ts`).
 */
import { computed, type JSXNode } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatCount } from "@oh-my-pi/pi-utils";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { cardTitle } from "../../../tools/html-form/data";
import { actionKbd, actionKeyId, cancelKbd, confirmKbd } from "../../keys/hints";
import { ActionButton } from "../../overlays/panels/common";
import "../../styles/forms";
import { NOTE_EDIT_HINT, type SwipeDeckLook } from "../../styles/forms/swipe-deck";
import { keyTitle } from "../../styles/panels/common";
import { idleCountdown } from "./countdown";
import { Block, tspSpans } from "./html-form";
import { type MediaState, pictureRowLimit } from "./media";
import { deckNoteKeys, type SwipeDeckModel, type Verdict } from "./swipe-model";

export interface SwipeDeckProps {
	readonly model: SwipeDeckModel;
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
	/** Whether the terminal's cursor marks the caret (`showHardwareCursor`), so the note draws none of its own. */
	readonly terminalCursor?: () => boolean;
}

/** The action each throw of the top card runs. */
const THROW = { left: "no", right: "yes", up: "skip" } as const;

/** Tone of each verdict: its stamp, its pip, a card leaving with it. */
const TONE: Record<Verdict, TspTone> = { yes: "success", no: "error", skip: "muted" };

/** Where a card sits in the deck. */
type CardRole = "omp.swipe.card" | "omp.swipe.next" | "omp.swipe.gone";

/**
 * Card `index` (node key `nodeKey`): its pictures, then its question over the rest of its text, then a stamp
 * per verdict, which Tern shows while the card is dragged that way or leaves with that verdict.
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

/** The tally once every card is decided: `7 Keep · 2 Drop · 1 skipped · ✎ 2 notes`. */
function tallySpans(model: SwipeDeckModel): TspSpan[] {
	const tally = model.tally();
	const spans: TspSpan[] = [];
	for (const verdict of ["yes", "no", "skip"] as const) {
		if (tally[verdict] === 0) continue;
		if (spans.length > 0) spans.push({ s: "muted", t: " · " });
		const label = verdict === "skip" ? "skipped" : model.label(verdict);
		spans.push({ s: TONE[verdict], t: `${tally[verdict]} ${label}` });
	}
	const notes = model.savedNotes().size;
	if (notes > 0) spans.push({ s: "muted", t: ` · ✎ ${formatCount("note", notes)}` });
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
		if (index + 1 < model.cards.length) children.push(card(index + 1, "omp.swipe.next", `k${index + 1}`));
		children.push(card(index, "omp.swipe.card", `k${index}`));
	} else {
		const send = keyTitle(actionKeyId("tui.select.confirm", "enter"));
		children.push(
			<col key="done" role="omp.swipe.done" gap="sm" align="center">
				<text role="omp.swipe.done.title" text="That's every card" />
				<text role="omp.swipe.done.tally" spans={tallySpans(model)} />
				<col role="omp.swipe.done.keys" align="center">
					<text role="omp.ask.text" spans={[{ s: "muted", t: `${send} sends your answers` }]} />
					<text role="omp.ask.text" spans={[{ s: "muted", t: "↺ changes the last one" }]} />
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
 * Under the deck: the note being written on the top card, else the note saved on it. Only opening or closing a
 * note rebuilds it; typing updates the editor in place.
 */
function NoteArea(model: SwipeDeckModel, noteCard: () => number | undefined, restart: () => void): JSXNode {
	return () => {
		const card = noteCard();
		if (card !== undefined)
			return (
				<col key="note" role="omp.swipe.note" gap="xs">
					<text role="omp.ask.note" wrap="word" text={`Note for ${model.questions[card]}`} />
					<col role="omp.field">
						<editor
							key={`note-input-${card}`}
							sendable={false}
							maxLines={3}
							placeholder="What to change, or keep in mind"
							text={() => model.note()?.line.text ?? ""}
							cursor={() => model.note()?.line.cursor ?? 0}
							onEdit={edit => {
								restart();
								model.edit(edit);
							}}
						/>
					</col>
				</col>
			);
		const saved = model.noteOf(model.current());
		return saved === undefined ? null : (
			<col key="note" role="omp.swipe.note" align="center">
				<text
					wrap="word"
					spans={[
						{ s: "dim", t: "✎ " },
						{ s: "em", t: saved },
					]}
				/>
			</col>
		);
	};
}

/** One pip per card: its verdict's tone, the top card accented, the rest dim. */
function pipSpans(model: SwipeDeckModel): TspSpan[] {
	const verdicts = model.verdicts();
	return model.cards.flatMap((_, index): TspSpan[] => {
		const verdict = verdicts[index];
		const s = verdict ? TONE[verdict] : index === verdicts.length ? "accent" : "dim";
		return index === 0 ? [{ s, t: "●" }] : [{ t: " " }, { s, t: "●" }];
	});
}

/** The round buttons under the stack (Tern centres them): undo, no, skip, yes, note. */
function Buttons(model: SwipeDeckModel, writing: boolean): JSXNode {
	const index = model.current();
	const top = model.cards[index];
	const done = top === undefined ? "Every card is decided" : undefined;
	const [noteKey] = deckNoteKeys();
	return (
		<row key="buttons" role="omp.swipe.buttons" align="center" gap="md">
			<ActionButton
				id="undo"
				label="↺"
				tone="warning"
				title={`Undo  ${keyTitle("backspace")}`}
				disabled={index === 0 ? "Nothing to undo yet" : writing ? "Save or keep the note first" : undefined}
			/>
			<ActionButton
				id="no"
				label="✕"
				tone="error"
				title={`${top?.no ?? "No"}  ${keyTitle("left")}`}
				disabled={done}
			/>
			<ActionButton id="skip" label="↑" tone="info" title={`Skip  ${keyTitle("up")}`} disabled={done} />
			<ActionButton
				id="yes"
				label="♥"
				tone="success"
				title={`${top?.yes ?? "Yes"}  ${keyTitle("right")}`}
				disabled={done}
			/>
			<ActionButton
				id="note"
				label="✎"
				title={noteKey ? `Note on this card  ${keyTitle(noteKey)}` : "Note on this card"}
				disabled={done ?? (writing ? "Writing a note" : undefined)}
			/>
		</row>
	);
}

function Actions(props: {
	readonly model: SwipeDeckModel;
	readonly writing: boolean;
	readonly remaining?: number;
}): JSXNode {
	if (props.writing)
		return (
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<text role="omp.ask.note" text={NOTE_EDIT_HINT} />
				<ActionButton
					id="keep-note"
					label="Keep"
					title={`Keep  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					keys={cancelKbd()}
				/>
				<ActionButton
					id="save-note"
					label="Save"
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
	const noteCard = computed(() => model.note()?.card);
	const { remaining, restart } = idleCountdown(props.timeout, props.now ?? Date.now, () => model.timeout());
	const pictureRows = (): number => pictureRowLimit(props.terminalRows?.() ?? 40);
	const look = (): SwipeDeckLook => ({
		look: "omp.swipe-deck",
		model,
		terminalRows: props.terminalRows?.() ?? 40,
		media: props.media?.(),
		skipNotice: props.skipNotice?.(),
		remaining: remaining(),
		terminalCursor: props.terminalCursor?.() ?? false,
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
			onPaste={paste => {
				if (!model.paste(paste.text)) return false;
				restart();
				return true;
			}}
			onAction={(act, event) => {
				restart();
				model.action(act, event.key);
			}}
		>
			<row key="head" role="omp.ask.card.head" align="baseline" gap="sm" justify="between">
				<text role="omp.ask.card.tag" spans={[{ s: "accent", t: "ask" }]} />
				{() => <text role="omp.ask.card.progress" spans={[{ s: "muted", t: model.progress() }]} />}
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
					];
				}}
				{NoteArea(model, noteCard, restart)}
				{() => <text key="pips" role="omp.swipe.pips" spans={pipSpans(model)} />}
				{() => Buttons(model, noteCard() !== undefined)}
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
			{() => Actions({ model, writing: noteCard() !== undefined, remaining: remaining() })}
		</col>
	);
}
