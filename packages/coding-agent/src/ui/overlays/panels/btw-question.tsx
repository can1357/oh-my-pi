/** @jsxImportSource @oh-my-pi/pi-tui */
import type { Accessor, JSXNode } from "@oh-my-pi/pi-tui";
import { legacyVisionRanges, richTextFromRanges, richTextToMarkdownView } from "../../../atoms";
import type { BtwHistoryTurn } from "../../../session/btw-history-model";
import { ImageNode } from "../../transcript/messages/image";

/** Show the composer's attachment labels without exposing the model's tags or opening paths from question text. */
export function btwQuestionText(turn: Pick<BtwHistoryTurn, "question" | "images">): string {
	if (!turn.images?.length) return turn.question;
	// A /btw turn stores only images; other media markers have no preview to pair with.
	const ranges = legacyVisionRanges(turn.question, turn.images.length).filter(range => range.atom.type === "image");
	return richTextToMarkdownView(richTextFromRanges(turn.question, ranges)).text;
}

/** A question's pictures, in attachment order, above its answer. */
export function BtwImages(
	props: Pick<BtwHistoryTurn, "images"> & { readonly showImages?: Accessor<boolean> },
): JSXNode {
	const { images } = props;
	if (!images?.length) return null;
	return () => {
		if (props.showImages?.() === false) return null;
		return (
			<row gap="sm" wrap align="start" role="omp.user.images">
				{images.map((image, i) => {
					if (!image.mimeType.startsWith("image/")) return null;
					const label = `#${i + 1}`;
					return <ImageNode image={image} nodeKey={label} alt={label} title={label} />;
				})}
			</row>
		);
	};
}
