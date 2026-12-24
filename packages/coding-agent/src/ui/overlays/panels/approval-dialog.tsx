/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The tool-approval prompt: the call (its first prompt line as title, the
 * rest as scrolling details, command segments tinted by whether a rule
 * allowed them), the choices (remember across sessions, per-grant scopes,
 * once, for the session, deny), and Deny/Approve buttons; `Details` swaps in
 * the full prompt when there is one. Drawn natively, the call is a small
 * terminal (the tool's icon and name as its title, the origin/reason as
 * comments, a `bash` command after a `$` as the transcript draws it, Show all
 * only where the full prompt holds more) and each choice shows once: Approve
 * Once and Deny are only the buttons (the highlighted one filled), the list
 * holds only the other scopes.
 *
 * Enter and the approve keys are ignored for {@link APPROVE_ARM_MS} after the
 * prompt opens, so a key already in flight cannot answer it. With a draft
 * host, typing edits the composer draft; submitting it steers and denies the
 * call. An explicit Deny leaves the draft in place. An approve key that is also
 * a follow-up key queues the draft instead of approving while there is one.
 */
import {
	type Accessor,
	computed,
	effect,
	type JSXNode,
	type KeyEvent,
	nativeSupports,
	type PasteEvent,
	onCleanup,
	type ScrollRequest,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import { APPROVE_ARM_MS, QUEUE_REST_MS } from "../../../modes/view-model/overlays/approval-dialog";
import "../../styles/panels/approval-dialog";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import {
	appApproveKeys,
	approveKeysFor,
	appToolsExpandKeys,
	matchesAnyKey,
	matchesSelectCancel,
	selectKeyId,
} from "../../../config/keybindings/matchers";
import { actionKeyId, cancelKbd, kbdOf } from "../../keys/hints";
import { keyTitle } from "../../styles/panels/common";
import { defaultShellVizPreferences } from "../../../tools/shell-viz";
import { presentShellScript } from "../../tools/shell-viz";
import { ActionButton, type ActionButtonProps } from "./common";

/** A scope a grant choice approves (this session, or always once remembered). */
export interface ApprovalGrant {
	readonly label: string;
	readonly alwaysLabel: string;
}

/** What the user chose to approve. */
export type ApprovalChoice =
	| { readonly kind: "once" }
	| { readonly kind: "session" }
	| { readonly kind: "grant"; readonly index: number; readonly remember: boolean };

export interface ApprovalDialogOptions {
	/** The whole call, shown by Details. */
	readonly fullPrompt?: string;
	/** A `bash` call's command, untruncated: natively drawn as the transcript draws it, in place of its details. */
	readonly shellCommand?: string;
	readonly grants?: readonly ApprovalGrant[];
	/** Approve every call of this kind for the session. */
	readonly session?: { readonly label: string };
	/** The composer draft typing goes to (deny and steer). */
	readonly draft?: {
		readonly hasDraft: Accessor<boolean>;
		/** Queue the draft as a follow-up, as the composer does; the call stays pending. */
		queue(): void;
		/** Call `listener` on every click in the terminal; returns its removal. */
		onClick(listener: () => void): () => void;
		handleInput(key: KeyEvent): void;
		handlePaste(paste: PasteEvent): void;
	};
	/**
	 * Only a click, the approve keys and cancel answer (`tools.approvalKeys: strict`):
	 * Enter does nothing, not even send a draft, and the arrows stay the draft's.
	 */
	readonly strictKeys?: boolean;
	/** Deny after this many ms without input (every key restarts the countdown). */
	readonly timeout?: number;
	/** The countdown ran out; the dialog denies right after. */
	onTimeout?(): void;
	/** The countdown started (the dialog opened with a timeout). */
	onTimeoutStart?(): void;
	/** Input restarted the countdown. */
	onTimeoutReset?(): void;
	/** Clock (ms), for the arming delay. */
	readonly now?: () => number;
}

export interface ApprovalDialogProps {
	readonly prompt: string;
	readonly options?: ApprovalDialogOptions;
	onApprove(choice: ApprovalChoice): void;
	/** Deny without sending or clearing the draft. */
	onDeny(): void;
}

/** Prompt lines as shown: escapes stripped, tabs expanded, trailing blank lines dropped. */
function promptLines(text: string): string[] {
	const lines = replaceTabs(stripEscapes(text)).split("\n");
	while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
	return lines;
}

/** A command segment line (`  ✓ cmd (allowed: …)`, `  ? cmd (requires approval)`) as spans. */
function segmentSpans(line: string): TspSpan[] | undefined {
	const match = /^(\s*)([✓?])\s(.*)$/.exec(line);
	if (!match) return undefined;
	const [, indent, mark, rest] = match;
	const spans: TspSpan[] = [];
	if (indent) spans.push({ t: indent });
	if (mark === "✓") {
		spans.push({ s: "success", t: "✓" }, { t: " " }, { s: "dim", t: rest! });
		return spans;
	}
	const why = rest!.lastIndexOf(" (");
	spans.push({ s: "warning", t: "?" }, { t: " " });
	if (why > 0) spans.push({ s: "accent strong", t: rest!.slice(0, why) }, { s: "warning", t: rest!.slice(why) });
	else spans.push({ s: "accent strong", t: rest! });
	return spans;
}

/** A details line as spans for the native code surface: segments tinted, a leading `Label:` dim. */
function codeSpans(line: string): TspSpan[] {
	const segment = segmentSpans(line);
	if (segment) return segment;
	const match = /^([A-Za-z][\w -]{0,30}:)(\s.*)?$/.exec(line);
	if (!match) return [{ t: line }];
	return match[2] ? [{ s: "dim", t: match[1]! }, { t: match[2] }] : [{ s: "dim", t: match[1]! }];
}

/** A prompt's header lines after the title (`Origin: …`, `Reason: …`): notes, not the call itself. */
const HEADER_NOTE = /^(Origin|Reason): /;

/** A compound command's segment line (`  ✓ cmd (allowed: …)`, `  ? cmd (requires approval)`). */
const SEGMENT = /^\s*[✓?]\s/;

/** The prompt title's lead before the tool's name. */
const TOOL_TITLE = "Allow tool: ";

/** Details rows shown before they scroll. */
const DETAIL_ROWS = 8;

export function ApprovalDialog(props: ApprovalDialogProps): JSXNode {
	const options = props.options ?? {};
	const now = options.now ?? Date.now;
	const openedAt = now();
	const summary = promptLines(props.prompt);
	const title = summary[0] ?? "";
	const full = options.fullPrompt === undefined ? undefined : promptLines(options.fullPrompt).slice(1);
	const grants = options.grants ?? [];
	const expanded = signal(false);
	const remember = signal(false);
	const scroll = signal<ScrollRequest>({ by: "start", n: 0 });
	const ids = [
		...(grants.length > 0 ? ["remember"] : []),
		...grants.map((_, i) => `grant${i}`),
		"once",
		...(options.session ? ["session"] : []),
		"deny",
	];
	const selected = signal("once");
	// Memoized so edits to an existing draft do not re-run the reset below; only its start does.
	const drafting = computed(() => options.draft?.hasDraft() ?? false);
	const strict = options.strictKeys === true;
	// Enter sends a draft, denying: the highlight shows it, unless Enter cannot send.
	// Navigating while drafting lifts that: the highlight follows the selection and
	// Enter confirms it, so arrows reach the choices instead of a forced deny.
	const navigated = signal(false);
	// The key that queued the draft. Held down or pressed twice, it meets an empty composer next and must
	// not approve: it rests until QUEUE_REST_MS without a press, or until the user does anything else.
	const resting = signal<string | undefined>(undefined);
	/** The key that queued a draft still in the composer, waiting for its attachments. */
	let leaving: string | undefined;
	let restTimer: Timer | undefined;
	const rest = (key: string) => {
		clearTimeout(restTimer);
		restTimer = setTimeout(() => resting.set(undefined), QUEUE_REST_MS);
		resting.set(key);
	};
	const endRest = () => {
		clearTimeout(restTimer);
		resting.set(undefined);
	};
	onCleanup(() => clearTimeout(restTimer));
	const stopClicks = options.draft?.onClick(endRest);
	if (stopClicks) onCleanup(stopClicks);
	// A fresh draft starts unnavigated: an arrow pressed before the draft existed
	// must not turn this draft's Enter into an approval instead of a steer.
	effect(() => {
		if (drafting()) {
			navigated.set(false);
			endRest();
		} else if (leaving !== undefined) {
			// The keys held while the attachments loaded come right behind the draft.
			rest(leaving);
			leaving = undefined;
		}
	});
	const current = () => (drafting() && !navigated() && !strict ? "deny" : selected());
	// Drawn natively (Tern), Approve Once and Deny are the buttons and only the other scopes are
	// rows: the highlight runs down the rows, then Approve, then Deny.
	const native = () => nativeSupports("button");
	const extras = ids.filter(id => id !== "once" && id !== "deny");
	const nativeOrder = [...extras, "once", "deny"];
	const onceLabel = grants.length > 0 ? "Approve Once" : "Approve";
	const expandKey = actionKeyId("app.tools.expand", "ctrl+o");
	const labelOf = (id: string): string => {
		if (id === "remember") {
			const glyph = currentTheme().symbols.symbol(remember() ? "checkbox.checked" : "checkbox.unchecked");
			return `${glyph} Remember across sessions`;
		}
		if (id.startsWith("grant")) {
			const grant = grants[Number(id.slice(5))]!;
			return remember() ? grant.alwaysLabel : grant.label;
		}
		if (id === "once") return onceLabel;
		if (id === "session") return options.session!.label;
		return "Deny";
	};
	const armed = () => now() - openedAt >= APPROVE_ARM_MS;
	const choose = (id: string) => {
		if (!ids.includes(id)) return;
		endRest();
		if (id === "remember") remember.set(!untrack(remember));
		else if (id === "deny") props.onDeny();
		else if (!armed()) return;
		else if (id === "once") props.onApprove({ kind: "once" });
		else if (id === "session") props.onApprove({ kind: "session" });
		else props.onApprove({ kind: "grant", index: Number(id.slice(5)), remember: untrack(remember) });
	};
	const move = (delta: number) => {
		const order = untrack(native) ? nativeOrder : ids;
		const at = order.indexOf(untrack(selected));
		selected.set(order[(at + delta + order.length) % order.length]!);
		navigated.set(true);
	};
	/** First details row the terminal shows (it clamps to the details). */
	const offset = signal(0);
	const scrollBy = (by: ScrollRequest["by"]) => {
		scroll.set({ by, n: untrack(scroll).n + 1 });
		const page = DETAIL_ROWS - 1;
		offset.set(
			Math.max(0, Math.min(untrack(offset) + (by === "page-down" ? page : -page), details().length - DETAIL_ROWS)),
		);
	};
	const toggle = () => {
		if (!full) return;
		expanded.set(!untrack(expanded));
		offset.set(0);
	};
	const details = (): string[] => (expanded() && full ? full : summary.slice(1));
	/** The header notes natively shown under the title (the same in the summary and the full prompt). */
	const notes: string[] = [];
	for (const line of summary.slice(1)) {
		if (!HEADER_NOTE.test(line)) break;
		notes.push(line);
	}
	// Natively the call reads as a small terminal: the tool's icon and name in its title strip, a
	// shell call's command as the transcript draws it, after a `$`.
	const tool = title.startsWith(TOOL_TITLE) ? title.slice(TOOL_TITLE.length) : undefined;
	const shellCommand = options.shellCommand;
	// What the shell command stands in for of the prompt: the rule each compound segment met.
	const segments = shellCommand === undefined ? [] : (full ?? summary).filter(line => SEGMENT.test(line));
	// Show all only where it shows more: the shell command is already whole.
	const nativeExpandable =
		shellCommand === undefined && full !== undefined && full.join("\n") !== summary.slice(1).join("\n");
	const rowLabel = (id: string): TspSpan[] => {
		if (id !== "remember") return [{ t: labelOf(id) }];
		const on = remember();
		const glyph = currentTheme().symbols.symbol(on ? "checkbox.checked" : "checkbox.unchecked");
		return [{ s: on ? "accent" : "dim", t: `${glyph} ` }, { t: "Remember across sessions" }];
	};
	// The countdown: restarted by every key, it denies when it runs out.
	const timeout = options.timeout !== undefined && options.timeout > 0 ? options.timeout : undefined;
	let timer: Timer | undefined;
	const startCountdown = (): void => {
		if (timeout === undefined) return;
		clearTimeout(timer);
		timer = setTimeout(() => {
			options.onTimeout?.();
			props.onDeny();
		}, timeout);
	};
	const resetCountdown = () => {
		if (timeout === undefined) return;
		startCountdown();
		options.onTimeoutReset?.();
	};
	if (timeout !== undefined) {
		options.onTimeoutStart?.();
		startCountdown();
		onCleanup(() => clearTimeout(timer));
	}
	return (
		<col
			role="omp.approval"
			gap="md"
			term={() => ({
				title: `${title}${options.timeout !== undefined ? ` (${Math.round(options.timeout / 1000)}s)` : ""}`,
				drafting: drafting(),
				resting: resting(),
				draftHost: options.draft !== undefined,
				strict,
				expandable: full !== undefined,
				expanded: expanded(),
				offset: offset(),
			})}
			onKey={key => {
				if (key.kind === "release") return false;
				resetCountdown();
				if (key.id !== untrack(resting)) endRest();
				leaving = undefined;
				if (matchesAnyKey(key, appApproveKeys())) {
					const queues = !matchesAnyKey(key, approveKeysFor(true).approve);
					if (queues && options.draft?.hasDraft()) {
						options.draft.queue();
						if (options.draft.hasDraft()) leaving = key.id;
						rest(key.id);
					} else if (untrack(resting) !== undefined || (queues && key.kind === "repeat")) rest(key.id);
					else if (armed()) props.onApprove({ kind: "once" });
					return true;
				}
				if (matchesAnyKey(key, appToolsExpandKeys())) {
					if (!full) return false;
					toggle();
					return true;
				}
				const draft = options.draft;
				const editing = draft?.hasDraft();
				const bindings = getKeybindings();
				if (matchesSelectCancel(key) && !(editing && bindings.matches(key, "app.clear"))) {
					props.onDeny();
					return true;
				}
				if (draft && editing) {
					// Select up/down still reach the choices while editing: an in-flight
					// draft must not trap the highlight on deny (custom bindings honored).
					// Strict keeps the arrows as the draft's, like every other key.
					if (!strict) {
						const step = bindings.matches(key, "tui.select.up")
							? -1
							: bindings.matches(key, "tui.select.down")
								? 1
								: 0;
						if (step !== 0) {
							move(step);
							return true;
						}
					}
					const submit = bindings.matches(key, "tui.input.submit");
					// A navigated highlight off Deny confirms that choice; on Deny, Enter steers with the draft.
					const highlighted = untrack(current);
					if (submit && !strict && highlighted !== "deny") {
						choose(highlighted);
						return true;
					}
					// Strict: Enter never sends the draft, which would deny this call.
					if (!(strict && submit)) draft.handleInput(key);
					return true;
				}
				const id = selectKeyId(key);
				switch (id) {
					case "pageUp":
						scrollBy("page-up");
						return true;
					case "pageDown":
						scrollBy("page-down");
						return true;
				}
				if (strict) {
					if (id === "enter" || bindings.matches(key, "tui.input.submit")) return true;
				} else
					switch (id) {
						case "up":
							move(-1);
							return true;
						case "down":
							move(1);
							return true;
						case "enter":
							if (armed()) choose(untrack(selected));
							return true;
						// Natively, ←/→ move between the Deny and Approve buttons (Approve rightmost).
						case "left":
						case "right": {
							const at = untrack(selected);
							if (!untrack(native) || (at !== "once" && at !== "deny")) break;
							selected.set(id === "left" ? "deny" : "once");
							navigated.set(true);
							return true;
						}
					}
				if (draft && !bindings.matches(key, "tui.input.submit")) {
					draft.handleInput(key);
					return true;
				}
				return false;
			}}
			onPaste={paste => {
				if (!options.draft) return false;
				resetCountdown();
				endRest();
				leaving = undefined;
				options.draft.handlePaste(paste);
				return true;
			}}
			onAction={act => {
				endRest();
				if (act === "approve") {
					if (armed()) props.onApprove({ kind: "once" });
				} else if (act === "deny") props.onDeny();
				else if (act === "expand") toggle();
			}}
		>
			{() =>
				native() ? (
					<col key="term" role="omp.approval.term">
						<row key="bar" role="omp.approval.bar" align="center" gap="sm">
							{tool !== undefined && (
								<icon
									key="icon"
									role="omp.approval.icon"
									name={`tool.${tool.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())}`}
								/>
							)}
							<text key="title" role="omp.approval.title" grow={1} truncate="end" text={tool ?? title} />
							{options.timeout !== undefined && (
								<row key="timer" role="omp.approval.timer">
									<elapsed format="short" age={-options.timeout} />
								</row>
							)}
							{nativeExpandable && (
								<ActionButton
									id="expand"
									label={() => (expanded() ? "Show less" : "Show all")}
									title={() =>
										`${expanded() ? "Summarize" : "Show every detail of"} this call  ${keyTitle(expandKey)}`
									}
									keys={kbdOf(expandKey)}
								/>
							)}
						</row>
						{notes.length > 0 && (
							<text
								key="notes"
								role="omp.approval.notes"
								text={notes.map(note => `# ${note}`).join("\n")}
								wrap="word"
							/>
						)}
						{nativeBody()}
					</col>
				) : (
					<text key="title" role="omp.approval.title" tone="accent" text={title} />
				)
			}
			{() =>
				!native() &&
				details().length > 0 && (
					<list key="details-scroll" max={{ lines: DETAIL_ROWS }}>
						<col key="details" role="omp.approval.details" scroll={scroll}>
							{() => {
								const cut = !(expanded() && full);
								return details().map((line, i) => {
									const spans = segmentSpans(line);
									return spans ? (
										<text key={String(i)} spans={spans} truncate={cut ? "end" : undefined} />
									) : (
										<text key={String(i)} text={line} truncate={cut ? "end" : undefined} />
									);
								});
							}}
						</col>
					</list>
				)
			}
			{() =>
				native() ? (
					extras.length > 0 && (
						<list
							key="choices"
							role="omp.approval.choices"
							selected={() => (extras.includes(current()) ? current() : null)}
							onSelect={choose}
							onActivate={choose}
						>
							{extras.map(id => (
								<item key={id} role="omp.approval.choice" label={() => rowLabel(id)} />
							))}
						</list>
					)
				) : (
					<list key="choices" role="omp.approval.choices" selected={current} onSelect={choose} onActivate={choose}>
						{ids.map(id => (
							<item
								key={id}
								role="omp.approval.choice"
								tone={id === "deny" ? "error" : "accent"}
								label={() => labelOf(id)}
							/>
						))}
					</list>
				)
			}
			{() => (native() ? nativeActions() : termActions())}
		</col>
	);

	/** The native action bar: Details aside, then Deny and Approve, the highlighted one emphasized. */
	function nativeActions(): JSXNode {
		return (
			<row key="actions" role="omp.actions" align="center" gap="sm">
				<text
					key="hint"
					role="omp.approval.hint"
					truncate="end"
					text={() => (drafting() && !navigated() && !strict ? "Enter denies and sends your message" : "")}
				/>
				<spacer grow={1} />
				<ActionButton
					id="deny"
					label="Deny"
					title={`Deny this call  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					tone={() => (current() === "deny" ? "error" : undefined)}
					keys={cancelKbd()}
				/>
				{() => approveButton(() => (current() === "once" ? "accent" : undefined))}
			</row>
		);
	}

	/** The terminal panel's body: a shell call's command after a `$` (its segments' rules under it), else the details. */
	function nativeBody(): JSXNode {
		if (shellCommand !== undefined) {
			const presentation = nativeSupports("shell")
				? presentShellScript(shellCommand, defaultShellVizPreferences(), false)
				: undefined;
			return (
				<list key="details-scroll" role="omp.approval.code" max={{ lines: DETAIL_ROWS }}>
					<col key="details" role="omp.approval.details" scroll={scroll}>
						<row key="cmd" role="omp.approval.cmd" align="start" gap="sm">
							<text key="ps1" role="omp.approval.ps1" text="$" />
							{presentation ? (
								<shell key="shell" role="omp.approval.shell" presentation={presentation} lang="bash" grow={1} />
							) : (
								<text key="shell" role="omp.approval.shell" text={shellCommand} wrap="word" grow={1} />
							)}
						</row>
						{segments.map((line, i) => (
							<text key={`segment${i}`} role="omp.approval.segment" spans={segmentSpans(line)} wrap="word" />
						))}
					</col>
				</list>
			);
		}
		return () => {
			const body = details().slice(notes.length);
			return (
				body.length > 0 && (
					<list key="details-scroll" role="omp.approval.code" max={{ lines: DETAIL_ROWS }}>
						<col key="details" role="omp.approval.details" scroll={scroll}>
							{body.map((line, i) => (
								<text key={String(i)} spans={codeSpans(line)} wrap="word" />
							))}
						</col>
					</list>
				)
			);
		};
	}

	function termActions(): JSXNode {
		return (
			<row key="actions" role="omp.actions" align="center" gap="sm">
				{options.timeout !== undefined && <elapsed format="short" age={-options.timeout} />}
				<spacer grow={1} />
				{full && (
					<ActionButton
						id="expand"
						label={() => (expanded() ? "Less" : "Details")}
						title={() => `${expanded() ? "Summarize" : "Show every detail of"} this call  ${keyTitle(expandKey)}`}
						keys={kbdOf(expandKey)}
					/>
				)}
				<ActionButton
					id="deny"
					label="Deny"
					title={`Deny this call  ${keyTitle(actionKeyId("tui.select.cancel", "escape"))}`}
					tone="error"
					keys={cancelKbd()}
				/>
				{() => approveButton("accent")}
			</row>
		);
	}

	/** Approve, with the key that approves now: none while every approve key queues the draft or rests. */
	function approveButton(tone: ActionButtonProps["tone"]): JSXNode {
		const key = approveKeysFor(drafting(), resting()).approve[0];
		return (
			<ActionButton
				id="approve"
				label={onceLabel}
				title={key === undefined ? "Approve this call" : `Approve this call  ${keyTitle(key)}`}
				tone={tone}
				keys={key === undefined ? undefined : kbdOf(key)}
			/>
		);
	}
}
