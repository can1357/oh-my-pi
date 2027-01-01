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
 * In Tern, clicking a card opens a popover above it (clicking it again closes it) with the whole
 * attachment in its type's viewer: a paste in an editable doc, a picture, a playable audio or video file.
 */
import { computed, effect, For, type JSXNode, onCleanup, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import { chipColor, richTextToSpans } from "../../atoms";
import { FALLBACK_AUDIO_WAVEFORM, formatAudioDuration } from "../../utils/audio";
import type { ChipCardTerm } from "../styles/composer/chips";
import type { OverlayHandle, Overlays } from "../shell/overlays";
import type { PositionedAttachment } from "./atom-doc";
import { type DraftImage, holdDraftImageBlob, type PixelSize, pictureDraftImage } from "./attachments";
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
/** A click on a chip previews it. */
const PREVIEW_ACTIONS = { click: "preview" } as const;
/** A previewed picture's bounds. */
const PREVIEW_IMAGE_MAX = { w: "80ch", h: "24lines" } as const;
/** A previewed paste's width: long code lines scroll sideways in their block instead of widening the popover. */
const PREVIEW_TEXT_MAX = { w: "80ch" } as const;
/**
 * What only Markdown writes: a heading or fence line, a link, bold text. List and quote markers alone are
 * not enough: YAML lists, diffs and shell transcripts start lines with `- `, `> `, `1. ` too.
 */
const MARKDOWN = /^(?:#{1,6} |```)|\[[^\]\n]+\]\([^)\s]+\)|\*\*[^*\n]+\*\*/m;
/** A popover's pen button: opens the paste in an editor. */
const OPEN_EDITOR_ACTIONS = { click: "open-editor" } as const;

/** The file extension a paste is edited under, for the editor's highlighting. */
const PASTE_EXTENSION: Readonly<Record<PasteFormat, string>> = { json: ".json", md: ".md", text: ".txt" };

/** A fenced code block filling a whole doc source: its fence run and body. */
const WHOLE_FENCE = /^(`{3,})[^\n]*\n([\s\S]*?)\n?\1\s*$/;

/** How a paste is viewed and edited: valid JSON, markdown, or plain text. */
type PasteFormat = "json" | "md" | "text";

/** What an image or video chip's card does with its attachment. */
interface CardAttachment {
	/** The attachment's file (reactive), linked from the card's title. */
	readonly link: () => string | undefined;
	/** Whether clicking the picture annotates it (reactive); absent for chips that never do. */
	readonly annotate?: () => boolean;
	/** Make `image` (the annotated picture, `size` pixels) what the chip stands for. */
	readonly replace?: (image: DraftImage, size: PixelSize) => void;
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

/** A card's click (Tern only): while `enabled` (reactive), it opens the card's preview through `open`. */
interface CardPreview {
	readonly enabled: () => boolean;
	readonly open: () => void;
	/** Receives the card's node, which the popover anchors to. */
	readonly ref: (node: UiNode) => void;
}

function pasteFormat(text: string): PasteFormat {
	const trimmed = text.trim();
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			JSON.parse(trimmed);
			return "json";
		} catch {
			// Not JSON: markdown or plain text.
		}
	}
	return MARKDOWN.test(text) ? "md" : "text";
}

/** The text a paste stands for. */
function pasteText(atom: PositionedAttachment): string {
	if (atom.data.type !== "paste") return "";
	return richTextToSpans(atom.data.content)
		.map(span => span.t)
		.join("");
}

/**
 * `text` as a doc's Markdown source: JSON one fenced `json` block, anything else as it is (plain text reads
 * as prose, every line ending a break in omp's dialect, without a code block's empty head bar).
 */
function docSource(text: string, format: PasteFormat): string {
	if (format !== "json") return text;
	let run = 0;
	for (const ticks of text.match(/`+/g) ?? []) run = Math.max(run, ticks.length);
	const fence = "`".repeat(Math.max(3, run + 1));
	return `${fence}json\n${text}\n${fence}`;
}

/** The paste text a doc's edited `source` stands for: a JSON block's body (the source when its fence went). */
function docText(source: string, format: PasteFormat): string {
	if (format !== "json") return source;
	return WHOLE_FENCE.exec(source)?.[2] ?? source;
}

/** What a popover does besides closing: edit a paste's text, annotate a picture. */
interface PreviewActions {
	readonly close: () => void;
	/** The attachment as it is now (reactive): what the popover shows, edits included. */
	readonly current: () => PositionedAttachment | undefined;
	/** Whether the terminal draws `doc` nodes: a paste then shows in one. */
	readonly doc: boolean;
	/** The audio or video file to play in Tern's media viewer (the terminal draws `media`); else its still. */
	readonly media?: string;
	/** Make `text` the paste's content (from its doc). */
	readonly edit: (text: string) => void;
	/** Open the paste's `text` in an editor, as a file with `extension`; absent where no editor opens. */
	readonly openEditor?: (text: string, extension: string) => void;
	/** Whether the paste is open in an editor already (reactive): the pen waits for it to close. */
	readonly editorOpen: () => boolean;
	/** Whether clicking the picture annotates it (reactive), and what takes the annotated one. */
	readonly annotate?: {
		readonly enabled: () => boolean;
		readonly replace: (image: DraftImage, size: PixelSize) => void;
	};
}

/**
 * The popover over `atom`'s card (`chip`, reactive: an edit redraws the card): the whole attachment as it
 * is now (`actions.current`) in its type's viewer, closed by Escape or a
 * press outside. A paste shows in a doc (JSON as one fenced block, anything else as prose) that a
 * double click edits in place, each pause in typing landing in the chip at once; where Tern has no `doc`,
 * as read-only text. Its pen button at the title's end opens it in an editor. An image's picture opens
 * Tern's annotator, as on its chip. It is mounted in the overlay layer, not the composer, so Tern's
 * `outside` press reaches it.
 */
function chipPreview(atom: PositionedAttachment, chip: () => UiNode | undefined, actions: PreviewActions): JSXNode {
	const { data } = atom;
	const shown = computed(() => actions.current() ?? atom);
	// The format holds while the popover is open: an edit that breaks the JSON keeps its fence.
	const format = data.type === "paste" ? pasteFormat(pasteText(atom)) : undefined;
	const text = computed(() => pasteText(shown()));
	const size = computed(() => {
		const now = shown().data;
		return now.type === "image" || now.type === "video" ? now.dims : undefined;
	});
	const { edit } = actions;
	const openEditor = format && actions.openEditor;
	const annotate = data.type === "image" ? actions.annotate : undefined;
	// The doc's source as last typed: echoed back while it still stands for the paste (a JSON block whose
	// fence the user deleted, a body cleared mid-typing), so the terminal never resets what is being typed.
	let typed: string | undefined;
	const source = (now: string, as: PasteFormat): string => {
		if (typed !== undefined) {
			const meant = docText(typed, as);
			if (meant === now || meant === "") return typed;
		}
		return docSource(now, as);
	};
	return (
		<overlay
			key="preview"
			role="omp.composer.chipPreview"
			anchor={() => {
				const node = chip();
				return node && { node, side: "above" };
			}}
			size="md"
			// Its backdrop takes the pointer: beside the card an arrow, not the conversation's text cursor, and
			// a press anywhere outside it closes it.
			modal
			head={atom.label}
			meta={() => {
				if (format) return textCaption(text());
				const dims = size();
				return dims && `${dims.w}x${dims.h}`;
			}}
			actions={{ outside: "close" }}
			onAction={act => {
				if (act === "close") actions.close();
				else if (act === "open-editor" && openEditor) openEditor(untrack(text), PASTE_EXTENSION[format]);
			}}
		>
			{openEditor ? (
				<button
					key="end"
					icon="pen"
					variant="quiet"
					size="sm"
					title="Edit in editor"
					aria="Edit in editor"
					actions={OPEN_EDITOR_ACTIONS}
					disabled={() => (actions.editorOpen() ? "Open in an editor" : undefined)}
				/>
			) : null}
			{format && actions.doc ? (
				<doc
					key="body"
					max={PREVIEW_TEXT_MAX}
					text={() => source(text(), format)}
					edit
					title="Double-click to edit"
					onEvent={event => {
						if (event.type !== "docChange") return;
						typed = event.text;
						edit(docText(event.text, format));
					}}
				/>
			) : format === "json" ? (
				<code key="body" max={PREVIEW_TEXT_MAX} text={text} lang="json" />
			) : format === "md" ? (
				<md key="body" max={PREVIEW_TEXT_MAX} text={text} />
			) : format === "text" ? (
				<code key="body" max={PREVIEW_TEXT_MAX} text={text} />
			) : actions.media ? (
				<media key="body" path={actions.media} max={PREVIEW_IMAGE_MAX} />
			) : data.type === "audio" ? (
				<meter
					key="body"
					style="wave"
					value={null}
					peaks={data.waveform && data.waveform.length > 0 ? data.waveform : FALLBACK_AUDIO_WAVEFORM}
				/>
			) : atom.image ? (
				(() => {
					const blob = computed(() => {
						const image = shown().image;
						return image && holdDraftImageBlob(image);
					});
					return (
						<image
							key="body"
							blob={blob}
							w={() => size()?.w}
							h={() => size()?.h}
							alt={atom.label}
							max={PREVIEW_IMAGE_MAX}
							actions={annotate && (() => (annotate.enabled() ? ANNOTATE_ACTIONS : undefined))}
							title={annotate && (() => (annotate.enabled() ? "Annotate" : undefined))}
							onChange={
								annotate &&
								(event => {
									const picture = pictureDraftImage(event.value);
									if (picture) annotate.replace(picture.image, picture.size);
								})
							}
						/>
					);
				})()
			) : null}
		</overlay>
	);
}

function card(atom: PositionedAttachment, attachment?: CardAttachment, popover?: CardPreview): JSXNode {
	const { data } = atom;
	const link = attachment?.link;
	const annotate = attachment?.annotate;
	const term: ChipCardTerm = { color: chipColor(data.type, data.n), kind: data.type };
	const spans = data.type === "paste" ? richTextToSpans(data.content) : [];
	const size = data.type === "image" || data.type === "video" ? data.dims : undefined;
	const audioCaption =
		data.type === "audio"
			? [
					formatAudioDuration(data.duration),
					atom.audio?.mimeType
						? atom.audio.mimeType
								.split("/")[1]
								?.replace(/^mpeg$/, "mp3")
								.toUpperCase()
						: undefined,
				]
					.filter((part): part is string => Boolean(part))
					.join(" · ") || "Audio"
			: undefined;
	const audioPeaks =
		data.type === "audio"
			? data.waveform && data.waveform.length > 0
				? data.waveform
				: FALLBACK_AUDIO_WAVEFORM
			: undefined;
	// A loading attachment's chip is drawn anew once it lands (a new atom), with its picture.
	const progress = attachment?.progress;
	const loading = progress !== undefined && untrack(progress) !== undefined;
	return (
		<card
			key={String(atom.id)}
			role="omp.composer.chip"
			tone="accent"
			kind={data.type}
			ref={popover?.ref}
			actions={popover && (() => (popover.enabled() ? PREVIEW_ACTIONS : undefined))}
			onAction={
				popover &&
				(act => {
					if (act === "preview") popover.open();
				})
			}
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
			) : data.type === "audio" ? (
				<meter style="wave" value={null} peaks={audioPeaks} />
			) : atom.image ? (
				<image
					blob={holdDraftImageBlob(atom.image)}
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
							if (picture) attachment?.replace?.(picture.image, picture.size);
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
			) : audioCaption ? (
				<text spans={[{ s: "dim", t: audioCaption }]} wrap="none" />
			) : null}
			{loading ? <progress value={() => progress() ?? null} /> : null}
		</card>
	);
}

/**
 * The band of `composer`'s chips. `annotate` (reactive) says whether the terminal annotates
 * images (Tern's `annotate` feature): image chips' pictures then open in its annotator on click.
 * `preview` (reactive) says whether a click on a card opens its preview popover (Tern only), which
 * `overlays` mounts. `supports` says which node kinds the terminal draws: with `doc` a paste shows in one,
 * which with `editPaste` edits it in place, not from its chip; with `media` an audio or video chip's file
 * plays in Tern's media viewer rather than showing its waveform or still. A paste's pen button opens it
 * through `openEditor` (its text and file extension in, each save handed to `onSave` while it is open).
 */
export function ComposerChips(props: {
	composer: Composer;
	annotate?: () => boolean;
	preview?: () => boolean;
	overlays?: Pick<Overlays, "show">;
	supports?: (kind: "doc" | "media") => boolean;
	openEditor?: (text: string, extension: string, onSave: (text: string) => void) => Promise<void>;
}): JSXNode {
	const { composer, overlays } = props;
	const chips = () => composer.chips();
	const enabled = props.preview ?? (() => false);
	// Each chip's card by atom id; an edit redraws a card (a new atom), so the popover's anchor reads it
	// through `cardsRevision` and follows the new one.
	const cards = new Map<number, UiNode>();
	const cardsRevision = signal(0);
	const cardOf = (id: number): UiNode | undefined => {
		cardsRevision();
		return cards.get(id);
	};
	// Pastes open in an editor: the pen stays disabled for them until that editor closes.
	const inEditor = signal<ReadonlySet<number>>(new Set());
	const previewOf = (atom: PositionedAttachment): CardPreview => {
		let card: UiNode | undefined;
		// A redrawn chip (same id, new card) may take the entry over before this one goes.
		onCleanup(() => {
			if (card && cards.get(atom.id) === card) {
				cards.delete(atom.id);
				cardsRevision.set(cardsRevision.peek() + 1);
			}
		});
		return {
			enabled,
			open: () => composer.previewChip(atom),
			ref: node => {
				card = node;
				cards.set(atom.id, node);
				cardsRevision.set(cardsRevision.peek() + 1);
			},
		};
	};
	if (overlays) {
		const previewed = computed(() => (enabled() ? composer.previewedChip()?.id : undefined));
		let popover: OverlayHandle | undefined;
		const dismiss = () => {
			const open = popover;
			popover = undefined;
			open?.close();
		};
		effect(() => {
			const id = previewed();
			untrack(() => {
				dismiss();
				const atom = id === undefined ? undefined : composer.previewedChip();
				if (id === undefined || !atom || !cards.has(id)) return;
				const { annotate, openEditor } = props;
				const current = () => composer.previewedChip();
				const opened: OverlayHandle = overlays.show(
					() =>
						chipPreview(atom, () => cardOf(id), {
							close: () => composer.closeChipPreview(),
							current,
							doc: props.supports?.("doc") === true,
							media:
								props.supports?.("media") === true
									? atom.data.type === "audio"
										? composer.audioLink(atom)
										: atom.data.type === "video"
											? composer.imageLink(atom)
											: undefined
									: undefined,
							// Clearing the text while typing leaves the chip: only its own × or the draft removes it.
							edit: text => {
								if (text !== "") composer.replacePaste(atom, text);
							},
							editorOpen: () => inEditor().has(id),
							openEditor:
								openEditor &&
								((text, extension) => {
									if (inEditor.peek().has(id)) return;
									inEditor.set(new Set(inEditor.peek()).add(id));
									// Every save lands in the chip, not only the one the editor closes on.
									openEditor(text, extension, edited => {
										if (edited !== "") composer.replacePaste(atom, edited);
									})
										.catch(error =>
											logger.warn("Editing a pasted-text chip failed", { error: errorMessage(error) }),
										)
										.finally(() => {
											const open = new Set(inEditor.peek());
											open.delete(id);
											inEditor.set(open);
										});
								}),
							annotate: annotate && {
								enabled: annotate,
								// The picture as it is now: an earlier annotation already replaced the one opened.
								replace: (image, size) => {
									const shown = current();
									if (shown) composer.replaceImage(shown, image, size);
								},
							},
						}),
					{
						focus: false,
						// Closed from outside (the overlay stack was cleared): the composer forgets it too.
						onClose: () => {
							if (popover === opened) composer.closeChipPreview();
						},
					},
				);
				popover = opened;
			});
		});
		onCleanup(dismiss);
	}
	return (
		<row role="omp.composer.chips" gap="sm" wrap={true} hidden={() => chips().length === 0}>
			<For each={chips}>
				{atom =>
					atom.data.type === "paste"
						? card(atom, undefined, previewOf(atom))
						: atom.data.type === "audio"
							? card(
									atom,
									{
										link: () => composer.audioLink(atom),
										progress: () => composer.attachmentProgress(atom),
									},
									previewOf(atom),
								)
							: card(
									atom,
									{
										link: () => composer.imageLink(atom),
										annotate: atom.data.type === "image" ? props.annotate : undefined,
										replace: (image, size) => composer.replaceImage(atom, image, size),
										progress: () => composer.attachmentProgress(atom),
									},
									previewOf(atom),
								)
				}
			</For>
		</row>
	);
}
