/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `/btw` side-answer sheet: the question as head (spinner while streaming), the answer, and a
 * footer of status and key hints. Capability checks (`canFollowUp`, …) are asked when the state changes.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type Accessor, type JSXNode, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { BtwAnswerBody, type SideAnswerSecrets } from "./btw-answer";
import { type SideFigureOptions, SideFigures } from "./btw-figures";
import { BtwImages } from "./btw-question";
import { SideThinking, type SideThinkingDisplay, SideThinkingView } from "./btw-thinking";
import { Hints, type KeyHint } from "./common";
import type { Keybinding } from "../../../config/keybindings/app-keybindings";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesAppInterrupt } from "../../../config/keybindings/matchers";
import { sanitizeErrorLine } from "../../../modes/view-model/chrome/error-block";
import { interruptKbd, kbdOf } from "../../keys/hints";
import { providerDisplayText } from "../../transcript/provider-text";

export type BtwPanelStatus = "streaming" | "complete" | "aborted" | "error";

/** The panel's live state, driven by the btw controller; frozen once closed. */
export class BtwPanelState {
	readonly answer = signal("");
	readonly thinking = signal("");
	readonly status = signal<BtwPanelStatus>("streaming");
	readonly error = signal<string | undefined>(undefined);
	readonly copied = signal(false);
	readonly injected = signal(false);
	/** The topic heading (`/sitrep …`); defaults to `/btw <question>`. */
	readonly title: Signal<string | undefined>;
	#closed = false;

	constructor(title?: string) {
		this.title = signal(title);
	}

	#set<T>(target: Signal<T>, value: T): void {
		if (!this.#closed) target.set(value);
	}
	appendText(delta: string): void {
		if (this.#closed) return;
		this.answer.set(this.answer() + delta);
		this.copied.set(false);
	}
	appendThinking = (delta: string): void => this.#set(this.thinking, this.thinking.peek() + delta);
	setThinking = (text: string): void => this.#set(this.thinking, text);
	setAnswer = (text: string): void => this.#set(this.answer, text);
	markComplete = (): void => this.#set(this.status, "complete");
	markCopied = (): void => this.#set(this.copied, true);
	setInjected = (injected: boolean): void => this.#set(this.injected, injected);
	markAborted = (): void => this.#set(this.status, "aborted");
	markError(message: string): void {
		if (this.#closed) return;
		this.error.set(message);
		this.status.set("error");
	}
	close(): void {
		this.#closed = true;
	}
}

export interface BtwPanelProps {
	readonly question: string;
	readonly images?: readonly ImageContent[];
	readonly showImages?: Accessor<boolean>;
	/** How the answer's figures draw; absent: they stay Markdown. */
	readonly figures?: SideFigureOptions;
	/** How the thinking shows; absent: in full. */
	readonly thinking?: SideThinkingDisplay;
	readonly state: BtwPanelState;
	readonly obfuscator?: SideAnswerSecrets;
	canFollowUp(): boolean;
	/** Absent: the panel never shows `<inject>` blocks apart. */
	canInject?(): boolean;
	onCancel?(): void;
	onClose?(): void;
	onCopy?(): void;
	onInject?(): void;
	onFollowUp?(): void;
}

/** What the footer says beside its hints. */
interface Footer {
	readonly status?: TspSpan;
	readonly hints: readonly KeyHint[];
}

/** Keys that act on a complete answer. */
const COMPLETE_ACTIONS = [
	["app.btw.followUp", "onFollowUp"],
	["app.btw.copy", "onCopy"],
	["app.btw.inject", "onInject"],
] as const satisfies readonly (readonly [Keybinding, keyof BtwPanelProps])[];

function footerOf(props: BtwPanelProps): Footer {
	const { state } = props;
	const status = state.status();
	const copied = state.copied();
	const hasText = state.answer().trim() !== "";
	const symbols = currentTheme().symbols;
	return untrack(() => {
		const close: KeyHint = { keys: interruptKbd(), label: "to close" };
		switch (status) {
			case "streaming":
				return { hints: [{ keys: interruptKbd(), label: "to cancel" }] };
			case "aborted":
				return { status: { s: "warning", t: `${symbols.symbol("status.warning")} Cancelled` }, hints: [close] };
			case "error":
				return { status: { s: "error", t: `${symbols.symbol("status.error")} Error` }, hints: [close] };
		}
		if (!hasText) return { hints: [close] };
		const hints: KeyHint[] = [];
		const keybindings = getKeybindings();
		// An unbound action has no key to hint.
		const hint = (action: Keybinding, label: string): void => {
			const [key] = keybindings.keysFor(action);
			if (key !== undefined) hints.push({ keys: kbdOf(key), label });
		};
		if (props.canInject?.()) hint("app.btw.inject", "to steer");
		hint("app.btw.copy", copied ? "to copy again" : "to copy");
		if (props.canFollowUp()) hint("app.btw.followUp", "to follow up");
		hints.push(close);
		return copied ? { status: { s: "success", t: "✓ Copied to clipboard" }, hints } : { hints };
	});
}

/** The head's spans: a `/command` title splits into its accented command and the rest. */
function headSpans(title: string | undefined, question: string): TspSpan[] {
	if (title === undefined) return [{ s: "accent", t: "/btw" }, { t: ` ${question}` }];
	const space = title.indexOf(" ");
	if (space === -1) return [{ s: "accent", t: title }];
	return [{ s: "accent", t: title.slice(0, space) }, { t: title.slice(space) }];
}

export function BtwPanel(props: BtwPanelProps): JSXNode {
	const { state } = props;
	const figures = props.figures && new SideFigures(props.figures);
	const thinkingView = new SideThinkingView(props.thinking);
	const shown = (text: string): string => providerDisplayText(text, props.obfuscator?.());
	// The native head keeps the title the panel opened with.
	const opened = untrack(state.title);
	const head = headSpans(opened === undefined ? undefined : shown(opened), shown(props.question));
	const body = (): JSXNode => {
		const status = state.status();
		const answer = state.answer();
		if (status === "error")
			return <text wrap="word" spans={[{ s: "error", t: sanitizeErrorLine(state.error() ?? "") }]} />;
		const answered = answer.trim() !== "";
		thinkingView.track();
		const text = thinkingView.text(state.thinking());
		const thinking = text !== undefined && (
			<SideThinking
				view={thinkingView}
				text={text}
				stream={status === "streaming"}
				answered={answered}
				scope=""
				obfuscator={props.obfuscator}
			/>
		);
		if (!answered) {
			if (thinking && status === "streaming") return thinking;
			const note =
				status === "streaming"
					? `${currentTheme().symbols.symbol("status.pending")} Waiting for response…`
					: "No text returned.";
			return [thinking, <text spans={[{ s: "dim", t: note }]} />];
		}
		const inject = props.canInject ? (state.injected() ? "sent" : "pending") : undefined;
		return [
			thinking,
			<BtwAnswerBody
				answer={answer}
				fallbackInjectText={props.question}
				inject={inject}
				stream={status === "streaming"}
				obfuscator={props.obfuscator}
				figures={figures}
			/>,
		];
	};
	return (
		<col
			role="omp.overlay.btw"
			gap="sm"
			tone={() => (state.status() === "aborted" ? "warning" : state.status() === "error" ? "error" : undefined)}
			term={() => {
				const title = state.title();
				// Only the default title carries the copy badge.
				const copied = title === undefined && state.copied() && state.status() === "complete";
				return { title: shown(title ?? `/btw ${props.question}`), copied };
			}}
			onKey={key => {
				const status = untrack(state.status);
				if (matchesAppInterrupt(key)) {
					if (status === "streaming") props.onCancel?.();
					else props.onClose?.();
					return true;
				}
				if (status !== "complete") return false;
				const keybindings = getKeybindings();
				const bound = COMPLETE_ACTIONS.find(([action]) => keybindings.matches(key, action));
				if (!bound) return false;
				props[bound[1]]?.();
				return true;
			}}
		>
			<row role="omp.sheet.head" align="center" gap="sm">
				{() => state.status() === "streaming" && <spinner />}
				<text lines={1} truncate="end" spans={head} />
			</row>
			<BtwImages images={props.images} showImages={props.showImages} />
			{body}
			{() => {
				const { status, hints } = footerOf(props);
				if (!status) return <Hints hints={hints} />;
				return (
					<row align="center" gap="md" wrap>
						<text spans={[status]} />
						<Hints hints={hints} />
					</row>
				);
			}}
		</col>
	);
}
