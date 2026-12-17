/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * omp Wrapped: the once-a-year offer sheet and the fullscreen card presentation. Tern draws the presentation
 * from `el` nodes and a program stylesheet (`deck-view.tsx`); terminals paint it from the deck model
 * (`../../../styles/panels/wrapped.ts`), on the alternate screen.
 */
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { type JSXNode, type KeyEvent, nativeFeature, nativeSupports } from "@oh-my-pi/pi-tui";
import {
	buildWrappedCards,
	WrappedDeck,
	type WrappedShareFormat,
	wrappedTeaser,
} from "../../../../modes/view-model/overlays/wrapped";
import { sanitizeErrorLine } from "../../../../modes/view-model/chrome/error-block";
import { shortenPath } from "../../../../utils/render-utils";
import type { MusicHandle } from "../../../../wrapped/music";
import { saveWrappedShare, shareableReport } from "../../../../wrapped/share";
import type { OverlayHandle } from "../../../shell/overlays";
import type { Shell } from "../../../shell/shell";
import "../../../styles/panels/wrapped";
import { rowsRole, type SheetAttributes, showSheet } from "../../sheet";
import { ActionButton } from "../common";
import { installWrappedStylesheet, WrappedDeckView } from "./deck-view";

/** The shell Wrapped mounts on (what {@link showSheet} takes). */
export type WrappedShell = Pick<Shell, "native" | "overlays">;

/** Tern's sheet for the offer: glass at the pane's top edge. */
export const WRAPPED_OFFER_SHEET: SheetAttributes = { role: "omp.overlay.wrapped", anchor: "top", size: "md" };

/** Options of {@link showWrapped}. */
export interface ShowWrappedOptions {
	/** The playing chiptune: `m` mutes it. The caller stops it (in `onClose`). */
	music?: MusicHandle;
	/** Runs once when the presentation closes, however it closes. */
	onClose?(): void;
}

/** Tern draws the deck from `el` nodes when it takes them and program stylesheets. */
function elDeck(): boolean {
	return nativeSupports("el") && nativeFeature("styles");
}

/** The deck where Tern has no `el`: its text in plain nodes. */
function PlainDeck(props: { deck: WrappedDeck }): JSXNode {
	const deck = props.deck;
	return (
		<col gap="sm" align="center">
			{() => {
				const card = deck.card();
				return [
					<text key="k" tone="accent" text={card.kicker} />,
					<text key="h" role="omp.title" text={card.hero} />,
					<text key="u" text={card.unit} />,
					<text key="c" wrap="word" tone="muted" text={card.copy} />,
					<text
						key="n"
						tone="muted"
						text={
							deck.notice() ??
							`${deck.starred().has(card.id) ? "★ " : ""}${deck.index() + 1} / ${deck.cards.length} · ← → step · s star · g save gif · v save video · esc close`
						}
					/>,
				];
			}}
		</col>
	);
}

/** Open `report`'s presentation fullscreen: intro, the year's cards, outro; esc or q closes it. */
export function showWrapped(
	shell: WrappedShell,
	report: WrappedReport,
	options: ShowWrappedOptions = {},
): OverlayHandle {
	// Each format has its own queue. Keep both outcomes together while their notices overlap.
	type Save = { status: string; pending: boolean; error?: string };
	const saves: Partial<Record<WrappedShareFormat, Save>> = {};
	const deck = new WrappedDeck(buildWrappedCards(report), {
		music: options.music,
		onClose: () => handle.close(),
		shareable: new Set(buildWrappedCards(shareableReport(report)).map(card => card.id)),
		onShare: (ids, format) => {
			const other = format === "gif" ? "mp4" : "gif";
			if (!deck.notice() && !saves[other]?.pending) delete saves[other];
			const label = format.toUpperCase();
			const save: Save = { status: `Saving ${label}…`, pending: true };
			saves[format] = save;
			const announce = (detail?: string) => {
				const message = [saves.gif?.status, saves.mp4?.status, saves.mp4?.error ?? saves.gif?.error ?? detail];
				deck.say(message.filter(Boolean).join(" · "), save.pending || saves[other]?.pending);
			};
			announce(ids.length === 1 ? "1 card" : `${ids.length} cards`);
			saveWrappedShare(report, ids, format).then(
				file => {
					if (saves[format] !== save) return;
					save.pending = false;
					save.status = `${label} saved`;
					announce(`${shortenPath(file)} · prompts and project names hidden`);
				},
				(error: unknown) => {
					if (saves[format] !== save) return;
					save.pending = false;
					save.status = `${label} failed`;
					save.error = sanitizeErrorLine(error, 100);
					announce();
				},
			);
		},
	});
	const onKey = (key: KeyEvent) => key.kind !== "release" && deck.key(key.id);
	const view = (): JSXNode => (
		<overlay key="wrapped" size="full" role="omp.app.screen" page={{}} onKey={onKey}>
			{() =>
				!shell.native() ? (
					<col
						key="deck"
						role={rowsRole("omp.wrapped")}
						term={{ deck }}
						onAction={act => {
							if (act === "prev") deck.prev();
							else if (act === "next") deck.next();
						}}
					/>
				) : elDeck() ? (
					<WrappedDeckView key="deck" deck={deck} />
				) : (
					<PlainDeck key="deck" deck={deck} />
				)
			}
		</overlay>
	);
	const handle = shell.overlays.show(view, {
		mouse: "any",
		blockUnderlyingFocus: !shell.native(),
		onClose: () => {
			deck.dispose();
			options.onClose?.();
		},
	});
	return handle;
}

/** The offer's screen: title, teaser and the two buttons (the terminal paints its own frame and keys). */
function WrappedOffer(props: { year: number; teaser: string; settle(accept: boolean): void }): JSXNode {
	const title = `✦ Your omp Wrapped ${props.year} is ready`;
	if (elDeck()) installWrappedStylesheet();
	return (
		<col
			role={rowsRole("omp.wrapped.offer")}
			gap="sm"
			term={{ year: props.year, teaser: props.teaser }}
			onKey={key => {
				if (key.kind === "release") return false;
				if (key.id === "enter") props.settle(true);
				else if (key.id === "escape") props.settle(false);
				else return false;
				return true;
			}}
			onAction={act => {
				if (act === "play") props.settle(true);
				else if (act === "later") props.settle(false);
			}}
		>
			{() =>
				elDeck() ? (
					<el key="copy" tag="div" class="wr-offer">
						<el key="t" tag="div" class="t" text={title} />
						<el key="s" tag="div" class="s" text={props.teaser} />
					</el>
				) : (
					<col key="copy" gap="xs">
						<shimmer text={title} palette={{ low: "thinkingXhigh", mid: "warning", high: "text" }} />
						<text tone="muted" text={props.teaser} />
					</col>
				)
			}
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<spacer grow={1} />
				<ActionButton id="later" label="Not now" title="Not now  esc" keys={["escape"]} />
				<ActionButton id="play" label="Play" title="Play  enter" keys={["enter"]} tone="accent" />
			</row>
		</col>
	);
}

/** Ask whether to play `report`'s Wrapped; exactly one of `onAccept` / `onDecline` runs, once, after the sheet closes. */
export function showWrappedOffer(
	shell: WrappedShell,
	report: WrappedReport,
	handlers: { onAccept(): void; onDecline(): void },
): OverlayHandle {
	let settled = false;
	const settle = (accept: boolean) => {
		if (settled) return;
		settled = true;
		handle.close();
		if (accept) handlers.onAccept();
		else handlers.onDecline();
	};
	const teaser = wrappedTeaser(report);
	const handle = showSheet(
		shell,
		WRAPPED_OFFER_SHEET,
		() => <WrappedOffer year={report.year} teaser={teaser} settle={settle} />,
		{ onClose: () => settle(false) },
	);
	return handle;
}
