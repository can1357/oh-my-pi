/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The `/btw` side-answer sheet: the question as head (spinner while streaming or branching), the answer, and a
 * footer of status and key hints. Capability checks (`canFollowUp`, …) are asked when the state changes.
 */
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { type Accessor, isUiNode, type JSXNode, type Signal, signal, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { BtwAnswerBody } from "./btw-answer";
import { BtwImages } from "./btw-question";
import { Hints, type KeyHint } from "./common";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { matchesAppInterrupt } from "../../../config/keybindings/matchers";
import { sanitizeErrorLine } from "../../../modes/view-model/chrome/error-block";
import { interruptKbd, kbdOf } from "../../keys/hints";

export type BtwPanelStatus = "streaming" | "complete" | "branching" | "aborted" | "error";

/** The panel's live state, driven by the btw controller; frozen once closed. */
export class BtwPanelState {
	readonly answer = signal("");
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
	setAnswer = (text: string): void => this.#set(this.answer, text);
	markComplete = (): void => this.#set(this.status, "complete");
	markCopied = (): void => this.#set(this.copied, true);
	setInjected = (injected: boolean): void => this.#set(this.injected, injected);
	markBranching = (): void => this.#set(this.status, "branching");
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
	readonly state: BtwPanelState;
	canFollowUp(): boolean;
	/** Absent: branching is always offered. */
	canBranch?(): boolean;
	/** Absent: the panel never shows `<inject>` blocks apart. */
	canInject?(): boolean;
	onCancel?(source?: "key" | "action"): void;
	onClose?(source?: "key" | "action"): void;
	onFocus?(node: UiNode): void;
	onCopy?(source?: "key" | "action"): void;
	onBranch?(source?: "key" | "action"): void;
	onInject?(source?: "key" | "action"): void;
	onFollowUp?(source?: "key" | "action"): void;
}

/** What the footer says beside its hints; `note` replaces both (branching). */
interface Footer {
	readonly status?: TspSpan;
	readonly hints: readonly KeyHint[];
	readonly note?: TspSpan;
}

/** Keys that act on a complete answer (`app.btw.inject` follows the keybindings manager). */
const COMPLETE_KEYS: Readonly<Record<string, "onCopy" | "onBranch" | "onFollowUp">> = {
	c: "onCopy",
	b: "onBranch",
	f: "onFollowUp",
};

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
			case "branching":
				return { hints: [], note: { s: "muted", t: `${symbols.symbol("status.pending")} Branching to chat…` } };
			case "aborted":
				return { status: { s: "warning", t: `${symbols.symbol("status.warning")} Cancelled` }, hints: [close] };
			case "error":
				return { status: { s: "error", t: `${symbols.symbol("status.error")} Error` }, hints: [close] };
		}
		if (!hasText) return { hints: [close] };
		const hints: KeyHint[] = [];
		if (props.canInject?.()) {
			const injectKey = getKeybindings().keysFor("app.btw.inject")[0];
			if (injectKey !== undefined) hints.push({ keys: kbdOf(injectKey), label: "to inject" });
		}
		hints.push({ keys: ["c"], label: copied ? "to copy again" : "to copy" });
		if (props.canBranch?.() ?? true) hints.push({ keys: ["b"], label: "to branch" });
		if (props.canFollowUp()) hints.push({ keys: ["f"], label: "to follow up" });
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
	// The native head keeps the title the panel opened with.
	const head = headSpans(untrack(state.title), props.question);
	const body = (): JSXNode => {
		const status = state.status();
		const answer = state.answer();
		if (status === "error")
			return <text wrap="word" spans={[{ s: "error", t: sanitizeErrorLine(state.error() ?? "") }]} />;
		if (answer.trim() === "") {
			const text =
				status === "streaming"
					? `${currentTheme().symbols.symbol("status.pending")} Waiting for response…`
					: "No text returned.";
			return <text spans={[{ s: "dim", t: text }]} />;
		}
		const inject = props.canInject ? (state.injected() ? "sent" : "pending") : undefined;
		return <BtwAnswerBody answer={answer} inject={inject} stream={status === "streaming"} />;
	};
	let panelNode: UiNode | undefined;
	const view = (
		<col
			role="omp.overlay.btw"
			gap="sm"
			tone={() => (state.status() === "aborted" ? "warning" : state.status() === "error" ? "error" : undefined)}
			term={() => {
				const title = state.title();
				// Only the default title carries the copy badge.
				const copied = title === undefined && state.copied() && state.status() === "complete";
				return { title: title ?? `/btw ${props.question}`, copied };
			}}
			{...(props.onFocus
				? {
						onFocus: () => {
							if (panelNode) props.onFocus?.(panelNode);
						},
					}
				: {})}
			onKey={key => {
				if (key.kind === "release") return false;
				const status = untrack(state.status);
				if (matchesAppInterrupt(key)) {
					if (status === "streaming") props.onCancel?.("key");
					else props.onClose?.("key");
					return true;
				}
				if (status !== "complete") return false;
				if (getKeybindings().matches(key, "app.btw.inject")) {
					props.onInject?.("key");
					return true;
				}
				const hook = COMPLETE_KEYS[key.id];
				if (!hook) return false;
				props[hook]?.("key");
				return true;
			}}
			onAction={act => {
				const status = untrack(state.status);
				if (act === "btw.close") {
					if (status === "streaming") props.onCancel?.("action");
					props.onClose?.("action");
					return;
				}
				if (act === "btw.cancel") {
					if (status === "streaming") props.onCancel?.("action");
					return;
				}
				if (status !== "complete") return;
				if (act === "btw.copy") props.onCopy?.("action");
				else if (act === "btw.branch") props.onBranch?.("action");
				else if (act === "btw.followUp") props.onFollowUp?.("action");
				else if (act === "btw.inject") props.onInject?.("action");
			}}
		>
			<row role="omp.sheet.head" align="center" gap="sm">
				{() => (state.status() === "streaming" || state.status() === "branching") && <spinner />}
				<text lines={1} truncate="end" spans={head} />
			</row>
			<BtwImages images={props.images} showImages={props.showImages} />
			{body}
			{() => {
				const { status, hints, note } = footerOf(props);
				if (note) return <text spans={[note]} />;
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
	if (isUiNode(view)) panelNode = view;
	return view;
}
