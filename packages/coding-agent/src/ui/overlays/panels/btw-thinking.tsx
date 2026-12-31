/** @jsxImportSource @oh-my-pi/pi-tui */
/** A side answer's thinking: the transcript's thinking section, following its display settings. */
import { type Accessor, type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { formatThinkingForDisplay, hasDisplayableThinking } from "../../../session/transcript/thinking-display";
import { type SideAnswerSecrets, sideMarkdown } from "./btw-answer";
import "../../styles/messages/thinking";

/** How the view shows thinking (reactive). */
export interface SideThinkingDisplay {
	readonly hidden: Accessor<boolean>;
	/** Fenced code is elided. */
	readonly proseOnly: Accessor<boolean>;
	/** Finished thinking stays open in Tern. */
	readonly expanded: Accessor<boolean>;
}

/** One view's thinking sections: what each shows, and which the user folded or opened in Tern. */
export class SideThinkingView {
	readonly #folds = signal<ReadonlyMap<string, boolean>>(new Map());

	constructor(private readonly display?: SideThinkingDisplay) {}

	/** Subscribe an otherwise untracked render to the settings and folds. */
	track(): void {
		this.display?.hidden();
		this.display?.proseOnly();
		this.display?.expanded();
		this.#folds();
	}

	/** The thinking as shown; undefined when hidden or only filler. */
	text(thinking: string | undefined): string | undefined {
		if (!thinking || this.display?.hidden()) return undefined;
		const text = formatThinkingForDisplay(thinking, this.display?.proseOnly() ?? false);
		return hasDisplayableThinking(thinking, text) ? text : undefined;
	}

	collapsed(scope: string, live: boolean): boolean {
		return this.#folds().get(scope) ?? (!live && !this.display?.expanded());
	}

	fold(scope: string, collapsed: boolean): void {
		this.#folds.set(new Map(this.#folds.peek()).set(scope, collapsed));
	}
}

export function SideThinking(props: {
	readonly view: SideThinkingView;
	/** From {@link SideThinkingView.text}. */
	readonly text: string;
	/** The turn still runs: more thinking may follow. */
	readonly stream: boolean;
	/** Answer text has arrived: the section folds in Tern. */
	readonly answered: boolean;
	/** Names this thinking among the view's. */
	readonly scope: string;
	readonly obfuscator?: SideAnswerSecrets;
}): JSXNode {
	const { view, scope, stream } = props;
	const live = stream && !props.answered;
	return (
		<section
			key="thinking"
			role={live ? "omp.thinking.live" : "omp.thinking"}
			collapsible
			collapsed={view.collapsed(scope, live)}
			onToggle={collapsed => view.fold(scope, collapsed)}
		>
			<text key="head" spans={[{ s: "muted", t: live ? "Thinking…" : "Thought" }]} />
			<md key="body" links={[]} {...sideMarkdown(props.text, props.obfuscator)} stream={live || undefined} />
		</section>
	);
}
