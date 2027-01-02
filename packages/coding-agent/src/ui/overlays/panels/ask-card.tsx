/** @jsxImportSource @oh-my-pi/pi-tui */
/** The part every ask card shares ({@link AskCardBody}): the ask dialog, the HTML form and the swipe deck. */
import type { JSXNode, Reactive, ScrollRequest } from "@oh-my-pi/pi-tui";
import { installNativeStylesheet } from "@oh-my-pi/pi-tui/native/stylesheets";
import css from "./ask-card.css" with { type: "text" };

installNativeStylesheet("omp-ask-card", css);

export interface AskCardBodyProps {
	/** Copy shown while sending the draft skips the ask: Tern marks the questions as dropped. */
	readonly skipNotice?: () => string | undefined;
	/** Keyboard scrolling forwarded to Tern, which scrolls the body. */
	readonly scroll?: Reactive<ScrollRequest | undefined>;
	readonly children?: JSXNode;
}

/** An ask card's questions (`omp.ask.card.body`), which scroll above its action bar in Tern. */
export function AskCardBody(props: AskCardBodyProps): JSXNode {
	return (
		<col
			key="body"
			role="omp.ask.card.body"
			gap="lg"
			mark={() => (props.skipNotice?.() ? "drop" : undefined)}
			scroll={props.scroll}
		>
			{props.children}
		</col>
	);
}
