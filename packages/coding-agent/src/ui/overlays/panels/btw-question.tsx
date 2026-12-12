/** @jsxImportSource @oh-my-pi/pi-tui */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatAtomChip, legacyVisionRanges, richTextFromRanges } from "../../../atoms";
import type { BtwHistoryTurn } from "../../../session/btw-history-model";
import { ImageNode } from "../../transcript/messages/image";

/** Show the composer's attachment labels without exposing the model's tags or opening paths from question text. */
export function btwQuestionText(turn: Pick<BtwHistoryTurn, "question" | "images">): string {
	if (!turn.images?.length) return turn.question;
	const ranges = legacyVisionRanges(turn.question);
	return richTextFromRanges(turn.question, ranges)
		.map(part => (typeof part === "string" ? part : part.type === "md" ? part.data : formatAtomChip(part).label))
		.join("");
}

/** A question's pictures, in attachment order, above its answer. */
export function BtwImages(props: Pick<BtwHistoryTurn, "images">): JSXNode {
	if (!props.images?.length) return null;
	return (
		<row gap="sm" wrap align="start" role="omp.user.images">
			{props.images.map((image, i) => {
				if (!image.mimeType.startsWith("image/")) return null;
				const label = `#${i + 1}`;
				return <ImageNode image={image} nodeKey={label} alt={label} title={label} />;
			})}
		</row>
	);
}
