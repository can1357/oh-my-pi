/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The attachment band: one card per chip in the draft (`row` with role
 * `omp.composer.chips`, hidden while there is none). A card is titled with
 * the chip's token (`📄 #1`); a text attachment shows its first lines and a
 * `+N lines` / `N chars` caption, an image or video its picture (a video's
 * preview frame) and the pixel size its marker states; while its image still
 * loads, a spinner, `Loading…` and a progress bar. The terminal draws each
 * card as a small rounded box in the chip's color, above the composer.
 * Where the terminal annotates images (Tern's `annotate` feature), clicking an
 * image chip's picture opens it in Tern's annotator; Done replaces the chip's
 * image with the annotated one.
 */
import { For, type JSXNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { chipColor, richTextToSpans } from "../../atoms";
import type { ChipCardTerm } from "../styles/composer/chips";
import type { PositionedAttachment } from "./atom-doc";
import { type DraftImage, draftImageBlob, type PixelSize, pictureDraftImage } from "./attachments";
import type { Composer } from "./composer";

/** Lines of a text chip's preview. */
const PREVIEW_LINES = 4;

/** Caption of an image or video chip whose image still loads. */
const LOADING_CAPTION = "Loading…";

/** Caption of a text attachment: its line count, or its length when it is one line. */
export function textCaption(content: string): string {
	const lines = content.split("\n").length;
	return lines > 1 ? `+${lines} lines` : `${content.length} chars`;
}

/** A click on an annotatable image opens Tern's annotator. */
const ANNOTATE_ACTIONS = { click: "annotate" } as const;

/** What an image or video chip's card does with its attachment. */
interface CardAttachment {
	/** The attachment's file (reactive), linked from the card's title. */
	readonly link: () => string | undefined;
	/** Whether clicking the picture annotates it (reactive); absent for chips that never do. */
	readonly annotate?: () => boolean;
	/** Make `image` (the annotated picture, `size` pixels) what the chip stands for. */
	readonly replace: (image: DraftImage, size: PixelSize) => void;
	/** How far along the attachment is while it loads (0–1, `null` while unknown; reactive); undefined once in. */
	readonly progress: () => number | null | undefined;
}

function preview(spans: readonly TspSpan[]): TspSpan[] {
	const out: TspSpan[] = [];
	let lines = PREVIEW_LINES;
	for (const span of spans) {
		let end = span.t.indexOf("\n");
		while (end !== -1 && --lines > 0) end = span.t.indexOf("\n", end + 1);
		if (end === -1) out.push(span);
		else {
			if (end > 0) out.push({ ...span, t: span.t.slice(0, end) });
			break;
		}
	}
	return out;
}

function card(atom: PositionedAttachment, attachment?: CardAttachment): JSXNode {
	const { data } = atom;
	const link = attachment?.link;
	const annotate = attachment?.annotate;
	const term: ChipCardTerm = { color: chipColor(data.type, data.n), kind: data.type };
	const spans = data.type === "paste" ? richTextToSpans(data.content) : [];
	const size = data.type === "paste" ? undefined : data.dims;
	// A loading attachment's chip is drawn anew once it lands (a new atom), with its picture.
	const progress = attachment?.progress;
	const loading = progress !== undefined && untrack(progress) !== undefined;
	return (
		<card
			key={String(atom.id)}
			role="omp.composer.chip"
			tone="accent"
			kind={data.type}
			head={() => {
				// An image's title links to its file (the terminal draws it as an OSC 8 link).
				const href = link?.();
				return [href ? { s: "strong", t: atom.label, href } : { s: "strong", t: atom.label }];
			}}
			term={term}
		>
			{data.type === "paste" ? (
				<text
					spans={preview(spans).map(span => (span.s ? span : { ...span, s: "muted" }))}
					wrap="none"
					lines={PREVIEW_LINES}
				/>
			) : loading ? (
				<spinner />
			) : atom.image ? (
				<image
					blob={draftImageBlob(atom.image)}
					w={size?.w}
					h={size?.h}
					alt={atom.label}
					max={{ w: "12ch", h: "4lines" }}
					actions={annotate && (() => (annotate() ? ANNOTATE_ACTIONS : undefined))}
					title={annotate && (() => (annotate() ? "Annotate" : undefined))}
					onChange={
						annotate &&
						(event => {
							const picture = pictureDraftImage(event.value);
							if (picture) attachment?.replace(picture.image, picture.size);
						})
					}
				/>
			) : null}
			{data.type === "paste" ? (
				<text spans={[{ s: "dim", t: textCaption(spans.map(span => span.t).join("")) }]} wrap="none" />
			) : loading ? (
				<text spans={[{ s: "dim", t: LOADING_CAPTION }]} wrap="none" />
			) : size ? (
				<text spans={[{ s: "dim", t: `${size.w}x${size.h}` }]} wrap="none" />
			) : null}
			{loading ? <progress value={() => progress() ?? null} /> : null}
		</card>
	);
}

/**
 * The band of `composer`'s chips. `annotate` (reactive) says whether the terminal annotates
 * images (Tern's `annotate` feature): image chips' pictures then open in its annotator on click.
 */
export function ComposerChips(props: { composer: Composer; annotate?: () => boolean }): JSXNode {
	const chips = () => props.composer.chips();
	return (
		<row role="omp.composer.chips" gap="sm" wrap={true} hidden={() => chips().length === 0}>
			<For each={chips}>
				{atom =>
					atom.data.type === "paste"
						? card(atom)
						: card(atom, {
								link: () => props.composer.imageLink(atom),
								annotate: atom.data.type === "image" ? props.annotate : undefined,
								replace: (image, size) => props.composer.replaceImage(atom, image, size),
								progress: () => props.composer.attachmentProgress(atom),
							})
				}
			</For>
		</row>
	);
}
