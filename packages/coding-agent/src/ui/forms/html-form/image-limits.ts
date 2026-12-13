/**
 * What Tern can show of a form's `<img>` pictures. Tern, a closed-source terminal, drops an image with a side
 * over 4096 px, or one that pushes a form's pictures past about 6 MB, and says nothing: the form opens with a blank
 * where the picture should be. `ask` refuses such a form up front so the model learns of it and can split the picture.
 */
import { readImageHeaderDimensions } from "../../../utils/image-resize";
import type { FormBlock, HtmlForm } from "../../../tools/html-form/parse";
import { loadImage } from "./media";

/** Longest side, in pixels, of a picture Tern draws. */
export const TERN_MAX_IMAGE_SIDE = 4096;

/** Most bytes the pictures of one form may weigh together for Tern to draw them all. */
export const TERN_MAX_FORM_IMAGE_BYTES = 6_000_000;

const SPLIT_HINT = `Split the picture into parts of at most ${TERN_MAX_IMAGE_SIDE} px per side at native resolution (crop it; do not downscale it) and show each part as its own <img>`;

/** Every `<img>` source of `form`, in document order: its sections' pictures, then its cards'. */
function imageSources(form: HtmlForm): string[] {
	const sources: string[] = [];
	const collect = (blocks: readonly FormBlock[]): void => {
		for (const block of blocks) if (block.kind === "image") sources.push(block.src);
	};
	for (const section of form.sections) collect(section.blocks);
	for (const card of form.cards) collect(card.blocks);
	return sources;
}

/** A source as the model wrote it, short enough for a message (a `data:` URI keeps its head only). */
function describeSource(src: string): string {
	return src.length > 80 ? `${src.slice(0, 77)}...` : src;
}

function megabytes(bytes: number): string {
	return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/**
 * What keeps Tern from drawing the pictures of `form`: one message per picture with a side over
 * {@link TERN_MAX_IMAGE_SIDE} px, then one when the pictures together weigh over {@link TERN_MAX_FORM_IMAGE_BYTES}.
 * Empty when Tern draws them all. A picture that does not load or whose header does not say its size is not
 * judged here: the form shows its own failure for the first, and only its weight counts for the second.
 */
export async function ternImageProblems(form: HtmlForm, cwd: string, signal?: AbortSignal): Promise<string[]> {
	const sources = imageSources(form);
	if (sources.length === 0) return [];
	const loaded = new Map<string, Promise<{ bytes: Uint8Array } | undefined>>();
	for (const src of new Set(sources))
		loaded.set(
			src,
			loadImage(src, cwd, signal).catch(() => undefined),
		);

	const problems: string[] = [];
	const weights: { src: string; bytes: number }[] = [];
	const oversized = new Set<string>();
	for (const src of sources) {
		const image = await loaded.get(src);
		if (!image) continue;
		weights.push({ src, bytes: image.bytes.length });
		const size = readImageHeaderDimensions(image.bytes);
		if (!size || oversized.has(src) || Math.max(size.width, size.height) <= TERN_MAX_IMAGE_SIDE) continue;
		oversized.add(src);
		problems.push(
			`\`${describeSource(src)}\` is ${size.width}x${size.height} px, over Tern's ${TERN_MAX_IMAGE_SIDE} px limit per side. ${SPLIT_HINT}.`,
		);
	}
	const total = weights.reduce((sum, { bytes }) => sum + bytes, 0);
	if (total > TERN_MAX_FORM_IMAGE_BYTES) {
		const parts = weights.map(({ src, bytes }) => `\`${describeSource(src)}\` ${megabytes(bytes)}`).join(", ");
		problems.push(
			`The form's pictures weigh ${megabytes(total)} together (${parts}), over Tern's ${megabytes(TERN_MAX_FORM_IMAGE_BYTES)} limit. Show fewer or smaller pictures per ask, spreading them over several asks.`,
		);
	}
	return problems;
}

/** The refusal `ask` returns the model for `problems`, naming each picture and the limit it breaks. */
export function ternImageRefusal(problems: readonly string[]): string {
	return `Error: Tern would not draw this form's pictures (it shows nothing, without an error), so it was not asked.\n${problems.map(problem => `- ${problem}`).join("\n")}`;
}
