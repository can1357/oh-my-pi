/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Running tangents at the transcript's end (`tangents` slot, Tern only): one card each
 * ({@link TanNote}), oldest first, under Main's newest message and above the composer, so a
 * tangent stays in view while the user keeps talking to Main. `modes/tangents` feeds the cards
 * and runs their acts.
 */
import { actionRef, type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { type TanCard, TanNote } from "../fleet/tangent";

/** What the slot shows; the controller feeds it. */
export class TangentsModel {
	readonly cards = signal<readonly TanCard[]>([]);
	/** A card's act (`tan.<verb>`) on tangent `id`. */
	onAction: ((act: string, id: string) => void) | undefined;
}

/** See the module docs. */
export function Tangents(props: { readonly model: TangentsModel }): JSXNode {
	const model = props.model;
	return () => {
		const cards = model.cards();
		if (cards.length === 0) return undefined;
		return (
			<col
				role="omp.tan.notes"
				gap="sm"
				onAction={(act, event) => {
					const { name, ref } = actionRef(act, event.value);
					model.onAction?.(name, ref);
				}}
			>
				{cards.map(card => (
					<TanNote card={card} />
				))}
			</col>
		);
	};
}
