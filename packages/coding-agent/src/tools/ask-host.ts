/**
 * Shared form-dialog host and user-steering signal linking for `AskTool`,
 * `/tree` re-answering, MCP elicitation, and bridged subagents.
 */

import type {
	ExtensionFormDialogResult,
	ExtensionUIContext,
	ExtensionUIDialogOptions,
	ExtensionUISelectItem,
} from "../extensibility/extensions";
import { notifyTerminal } from "@oh-my-pi/pi-tui/driver/session";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgAskNotify } from "../modes/settings";
import { actionKey, formatKeyHint } from "../ui/keys/hints";
import { disambiguateDisplayLabels } from "../utils/render-utils";
import { formatAskHeading, sanitizeAskTitle } from "../ui/forms/html-form/header";
import {
	cardContext,
	cardQuestion,
	choiceValue,
	defaultFormData,
	fieldContexts,
	fieldError,
	fieldQuestions,
	formContext,
	type HtmlFormData,
	OTHER_LABEL,
	textValue,
} from "./html-form/data";
import {
	type ChoiceField,
	type HtmlForm,
	parseHtmlForm,
	spansText,
	type SwipeCard,
	type TextField,
} from "./html-form/parse";

export type AskDialogHostOptions = Pick<
	ExtensionUIDialogOptions,
	"signal" | "timeout" | "acceptImages" | "onAbandon" | "title" | "nonBlocking" | "sourceAgentId" | "cwd"
>;

/** Narrow form-presentation surface shared by live `AskTool`, `/tree` `#reanswerAsk`, and bridged subagents. */
export interface AskDialogHost {
	presentForm(html: string, options?: AskDialogHostOptions): Promise<ExtensionFormDialogResult | undefined>;
	notifyAsk(): void;
	isAvailable(): boolean;
}

export const kAskDialogHost = Symbol.for("oh-my-pi.askDialogHost");

/** Brand an {@link AskDialogHost} instance so thread RPC codecs can recognize it. */
export function brandAskDialogHost<T extends AskDialogHost>(host: T): T {
	Object.defineProperty(host, kAskDialogHost, { value: true, enumerable: false, configurable: true });
	return host;
}

/** Type guard for branded {@link AskDialogHost} instances. */
export function isAskDialogHost(value: unknown): value is AskDialogHost {
	return (
		typeof value === "object" &&
		value !== null &&
		kAskDialogHost in value &&
		(value as Record<symbol, unknown>)[kAskDialogHost] === true
	);
}

export interface LinkedUserSteeringSignal {
	signal: AbortSignal;
	userSteered: () => boolean;
	dispose: () => void;
}

/**
 * Links an optional caller `signal` with `steeringSignal` so only a user-originated
 * steering abort (`steeringSignal.reason === "user"`) closes the dialog.
 */
export function linkUserSteeringSignal(
	signal: AbortSignal | undefined,
	steeringSignal: AbortSignal | undefined,
): LinkedUserSteeringSignal {
	const userSteering = new AbortController();
	const onSteer = () => {
		if (steeringSignal?.reason === "user") userSteering.abort();
	};
	if (steeringSignal?.aborted) onSteer();
	else steeringSignal?.addEventListener("abort", onSteer, { once: true });
	const combined = signal ? AbortSignal.any([signal, userSteering.signal]) : userSteering.signal;
	return {
		signal: combined,
		userSteered: () => userSteering.signal.aborted,
		dispose: () => {
			steeringSignal?.removeEventListener("abort", onSteer);
		},
	};
}

// =============================================================================
// Field-by-field fallback
// =============================================================================

/** The dialog primitives the fallback walks a form with. */
type FallbackUI = Pick<ExtensionUIContext, "select" | "input" | "editor" | "timeoutStartsOnPresentation">;

/** One prompt's outcome: the answer, or undefined with `timedOut` telling a deadline from a cancel. */
interface PromptOutcome<T> {
	value: T | undefined;
	timedOut: boolean;
}

/** A choice field's answer: its checked option indices and, when the user chose "Other", that text. */
interface ChoiceAnswer {
	checked: Set<number>;
	other?: string;
}

/** One field's prompt text: its question and the form text around it ({@link fieldContexts}). */
interface FieldText {
	question: string;
	context: string;
}

// Window after the timeout deadline within which an `undefined` answer is
// attributed to a UI-enforced timeout (for surfaces that close the dialog at
// the deadline but never invoke `onTimeout`). Cancels beyond it are user Esc.
const TIMEOUT_DETECTION_TOLERANCE_MS = 1_000;

/** Title of a field's prompt: the form context, then `line` (the question, maybe annotated). */
function promptTitle(text: FieldText, line: string, heading?: string): string {
	const cleanHeading = heading ? sanitizeAskTitle(heading) : undefined;
	return [cleanHeading, text.context, line].filter(Boolean).join("\n\n");
}

/** Row a radio or checkbox group's free-text "Other" answer takes in the fallback select. */
const OTHER_ROW = `${OTHER_LABEL} (type your own)`;

/** Row of the fallback select that leaves a card unanswered. */
const SKIP_ROW = "Skip";

/** Key hints of a fallback select. */
function selectHelpText(): string {
	return `${actionKey("tui.select.up")}/${actionKey("tui.select.down")} navigate  ${formatKeyHint("enter")} select  ${actionKey("tui.select.cancel")} cancel`;
}

/**
 * Show one deadline-bound prompt. Surfaces that run the countdown report it via
 * `onTimeout`/`onTimeoutStart`/`onTimeoutReset`; for the rest a local timer
 * aborts the prompt at the deadline.
 */
async function promptWithTimeout<T>(
	ui: FallbackUI,
	baseOptions: AskDialogHostOptions | undefined,
	show: (dialogOptions: ExtensionUIDialogOptions) => Promise<T | undefined>,
): Promise<PromptOutcome<T>> {
	const timeout = baseOptions?.timeout;
	const signal = baseOptions?.signal;
	let timedOut = false;
	const timeoutController = timeout === undefined ? undefined : new AbortController();
	const dialogSignal =
		timeoutController && signal
			? AbortSignal.any([signal, timeoutController.signal])
			: (timeoutController?.signal ?? signal);
	let timeoutId: NodeJS.Timeout | undefined;
	let timeoutStartedMs = Date.now();
	const armFallbackTimeout = (durationMs: number) => {
		clearTimeout(timeoutId);
		timeoutStartedMs = Date.now();
		timeoutId = setTimeout(() => {
			timedOut = true;
			timeoutController?.abort();
		}, durationMs);
	};
	const dialogOptions: ExtensionUIDialogOptions = {
		title: baseOptions?.title,
		nonBlocking: baseOptions?.nonBlocking,
		sourceAgentId: baseOptions?.sourceAgentId,
		timeout,
		signal: dialogSignal,
		onTimeout: () => {
			timedOut = true;
		},
		onTimeoutStart: timeout === undefined ? undefined : () => armFallbackTimeout(timeout),
		onTimeoutReset: timeout === undefined ? undefined : () => armFallbackTimeout(timeout),
	};
	try {
		const value = await untilAborted(dialogSignal, () => {
			const shown = show(dialogOptions);
			if (timeout !== undefined && !ui.timeoutStartsOnPresentation) armFallbackTimeout(timeout);
			return shown;
		});
		if (!timedOut && value === undefined && timeout !== undefined) {
			// Fallback for surfaces that enforce `timeout` without invoking
			// `onTimeout`: their auto-cancel resolves right at the deadline. A
			// cancel arriving well past it is a deliberate user Esc.
			const elapsed = Date.now() - timeoutStartedMs;
			timedOut = elapsed >= timeout && elapsed <= timeout + TIMEOUT_DETECTION_TOLERANCE_MS;
		}
		return { value, timedOut };
	} catch (error) {
		if (timedOut && error instanceof Error && error.name === "AbortError")
			return { value: undefined, timedOut: true };
		throw error;
	} finally {
		clearTimeout(timeoutId);
	}
}

/**
 * Checked option indices for a choice field. Radios and single selects take
 * one pick, opening on the preselected option; checkbox groups, lone
 * checkboxes and multi-selects toggle rows until a Done row. Radio and
 * checkbox groups end with an "Other" row that asks for free text; a blank
 * or cancelled answer returns to the options.
 */
async function askChoice(
	ui: FallbackUI,
	field: ChoiceField,
	text: FieldText,
	baseOptions: AskDialogHostOptions | undefined,
): Promise<PromptOutcome<ChoiceAnswer>> {
	const { question } = text;
	const heading = baseOptions?.title;
	// The options the user can pick, by index, with one-line labels.
	const options = field.options.flatMap((option, index) =>
		option.disabled ? [] : [{ index, label: spansText(option.label).replace(/\s+/g, " ").trim() || option.value }],
	);
	const labels = disambiguateDisplayLabels(
		options.map(option => option.label),
		[],
	);
	const preselected = new Set(field.options.flatMap((option, index) => (option.checked ? [index] : [])));
	const helpText = selectHelpText();
	const otherRow = field.other ? disambiguateDisplayLabels([OTHER_ROW], labels)[0] : undefined;
	const choiceRows = otherRow === undefined ? labels : [...labels, otherRow];

	if (!field.multi) {
		let initialIndex = Math.max(
			0,
			options.findIndex(option => preselected.has(option.index)),
		);
		while (true) {
			const outcome = await promptWithTimeout(ui, baseOptions, dialogOptions =>
				ui.select(promptTitle(text, question, heading), choiceRows, {
					...dialogOptions,
					initialIndex,
					outline: true,
					helpText,
					selectionMarker: "radio",
				}),
			);
			if (otherRow !== undefined && outcome.value === otherRow) {
				const typed = await promptWithTimeout(ui, baseOptions, dialogOptions =>
					ui.input(promptTitle(text, question, heading), undefined, dialogOptions),
				);
				if (typed.timedOut) return { value: undefined, timedOut: true };
				initialIndex = labels.length;
				if (!typed.value?.trim()) continue;
				return { value: { checked: new Set(), other: typed.value }, timedOut: false };
			}
			const picked = outcome.value === undefined ? -1 : labels.indexOf(outcome.value);
			const option = options[picked];
			return { value: option ? { checked: new Set([option.index]) } : undefined, timedOut: outcome.timedOut };
		}
	}

	const doneLabel = disambiguateDisplayLabels(
		[`${currentTheme().symbols.symbol("status.success")} Done selecting`],
		choiceRows,
	)[0]!;
	const checked = new Set(preselected);
	let other: string | undefined;
	let cursor = Math.max(
		0,
		options.findIndex(option => checked.has(option.index)),
	);
	while (true) {
		const answered = checked.size + (other === undefined ? 0 : 1);
		const canFinish = !field.required || answered > 0;
		const rows: ExtensionUISelectItem[] = canFinish ? [...choiceRows, doneLabel] : [...choiceRows];
		const checkedIndices = options.flatMap((option, row) => (checked.has(option.index) ? [row] : []));
		if (other !== undefined) checkedIndices.push(labels.length);
		const prefix = answered > 0 ? `(${answered} selected) ` : "";
		const outcome = await promptWithTimeout(ui, baseOptions, dialogOptions =>
			ui.select(promptTitle(text, `${prefix}${question}`, heading), rows, {
				...dialogOptions,
				initialIndex: cursor,
				outline: true,
				helpText,
				selectionMarker: "checkbox",
				checkedIndices,
				markableCount: choiceRows.length,
			}),
		);
		// A deadline keeps whatever the user had checked so far.
		if (outcome.timedOut) return { value: { checked, other }, timedOut: true };
		if (outcome.value === undefined) return { value: undefined, timedOut: false };
		if (outcome.value === doneLabel) return { value: { checked, other }, timedOut: false };
		if (otherRow !== undefined && outcome.value === otherRow) {
			cursor = labels.length;
			if (other !== undefined) {
				other = undefined;
				continue;
			}
			const typed = await promptWithTimeout(ui, baseOptions, dialogOptions =>
				ui.input(promptTitle(text, question, heading), undefined, dialogOptions),
			);
			if (typed.timedOut) return { value: { checked }, timedOut: true };
			// A blank or cancelled answer leaves Other unchecked.
			if (typed.value?.trim()) other = typed.value;
			continue;
		}
		const row = labels.indexOf(outcome.value);
		const option = options[row];
		if (!option) continue;
		cursor = row;
		if (checked.has(option.index)) checked.delete(option.index);
		else checked.add(option.index);
	}
}

/**
 * Text for a text field, re-asking with the validation error until it is
 * valid. Textareas and prefilled inputs open the editor on their current
 * value (a re-ask keeps the rejected text); empty inputs prompt with their
 * placeholder.
 */
async function askText(
	ui: FallbackUI,
	field: TextField,
	text: FieldText,
	baseOptions: AskDialogHostOptions | undefined,
): Promise<PromptOutcome<string>> {
	const useEditor = field.multiline || field.value !== "";
	const signal = baseOptions?.signal;
	const heading = baseOptions?.title;
	let error: string | undefined;
	let current = field.value;
	while (true) {
		const title = promptTitle(text, error ? `${text.question} (${error})` : text.question, heading);
		let outcome: PromptOutcome<string>;
		if (useEditor) {
			// The editor has no countdown: typing a long answer must not race a deadline.
			const prefill = current;
			const value = await untilAborted(signal, () =>
				ui.editor(
					title,
					prefill,
					{
						signal,
						title: baseOptions?.title,
						nonBlocking: baseOptions?.nonBlocking,
						sourceAgentId: baseOptions?.sourceAgentId,
					},
					field.multiline ? undefined : { promptStyle: true },
				),
			);
			outcome = { value, timedOut: false };
		} else {
			outcome = await promptWithTimeout(ui, baseOptions, dialogOptions =>
				ui.input(title, field.placeholder || undefined, dialogOptions),
			);
		}
		if (outcome.value === undefined) return outcome;
		error = fieldError(field, outcome.value);
		if (!error) return outcome;
		current = outcome.value;
	}
}

/** A card's verdict through one select of its two sides and Skip: `true`/`false`, or `null` when skipped. */
async function askCard(
	ui: FallbackUI,
	card: SwipeCard,
	text: FieldText,
	baseOptions: AskDialogHostOptions | undefined,
): Promise<PromptOutcome<boolean | null>> {
	const rows = disambiguateDisplayLabels([card.yes, card.no, SKIP_ROW], []);
	const outcome = await promptWithTimeout(ui, baseOptions, dialogOptions =>
		ui.select(promptTitle(text, text.question, baseOptions?.title), rows, {
			...dialogOptions,
			outline: true,
			helpText: selectHelpText(),
		}),
	);
	const picked = outcome.value === undefined ? -1 : rows.indexOf(outcome.value);
	const value = picked === 0 ? true : picked === 1 ? false : picked === 2 ? null : undefined;
	return { value, timedOut: outcome.timedOut };
}

/**
 * Walk the form's named fields in order, then its named cards (the first one titled with the form's text).
 * Returns `undefined` when the user cancels; a deadline returns `{ data, timedOut: true }` leaving remaining
 * fields at defaults and remaining cards unanswered. When aborted via `signal` after answering at least one
 * field or card, invokes `onAbandon({ data })` with the partial answers collected so far before throwing.
 */
async function askFieldByField(
	ui: FallbackUI,
	form: HtmlForm,
	dialogOptions: AskDialogHostOptions | undefined,
): Promise<{ data: HtmlFormData; timedOut: boolean } | undefined> {
	const effectiveOptions = dialogOptions ? { ...dialogOptions, title: formatAskHeading(dialogOptions) } : undefined;
	const data = defaultFormData(form);
	const partialData: HtmlFormData = {};
	const questions = fieldQuestions(form);
	const contexts = fieldContexts(form);
	let answeredAny = false;
	const emitAbandon = () => {
		if (effectiveOptions?.signal?.aborted && answeredAny) {
			effectiveOptions.onAbandon?.({ data: partialData });
		}
	};
	try {
		for (const field of form.fields) {
			if (!field.name) continue;
			const text = { question: questions.get(field) ?? field.name, context: contexts.get(field) ?? "" };
			if (field.kind === "choice") {
				const outcome = await askChoice(ui, field, text, effectiveOptions);
				if (outcome.value !== undefined) {
					answeredAny = true;
					const value = choiceValue(field, outcome.value.checked, outcome.value.other);
					if (value === undefined) {
						delete data[field.name];
						delete partialData[field.name];
					} else {
						data[field.name] = value;
						partialData[field.name] = value;
					}
				}
				if (outcome.timedOut) return { data, timedOut: true };
				if (outcome.value === undefined) {
					emitAbandon();
					return undefined;
				}
				continue;
			}
			const outcome = await askText(ui, field, text, effectiveOptions);
			if (outcome.value !== undefined) {
				answeredAny = true;
				const value = textValue(field, outcome.value);
				data[field.name] = value;
				partialData[field.name] = value;
			}
			if (outcome.timedOut) return { data, timedOut: true };
			if (outcome.value === undefined) {
				emitAbandon();
				return undefined;
			}
		}
		let intro = formContext(form).join("\n\n");
		for (const card of form.cards) {
			if (!card.name) continue;
			const context = [intro, cardContext(card)].filter(Boolean).join("\n\n");
			intro = "";
			const outcome = await askCard(ui, card, { question: cardQuestion(card), context }, effectiveOptions);
			if (typeof outcome.value === "boolean") {
				answeredAny = true;
				data[card.name] = outcome.value;
				partialData[card.name] = outcome.value;
			} else if (outcome.value === null) {
				answeredAny = true;
			}
			if (outcome.timedOut) return { data, timedOut: true };
			if (outcome.value === undefined) {
				emitAbandon();
				return undefined;
			}
		}
		return { data, timedOut: false };
	} catch (error) {
		emitAbandon();
		throw error;
	}
}

/**
 * Create an {@link AskDialogHost} backed by a live {@link ExtensionUIContext} getter.
 * `allowNotify` suppresses terminal notifications when the surface is non-terminal (e.g. ACP/RPC).
 */
export function createUiAskDialogHost(
	getUi: () => ExtensionUIContext | undefined,
	settings: Settings,
	options?: { allowNotify?: boolean },
): AskDialogHost {
	return brandAskDialogHost({
		isAvailable(): boolean {
			return getUi() !== undefined;
		},
		notifyAsk(): void {
			if (options?.allowNotify === false) return;
			if (!getUi()) return;
			if (cfgAskNotify.get(settings) === "off") return;
			notifyTerminal({
				title: "omp",
				body: "Waiting for input",
				type: "ask",
				urgency: "normal",
				actions: "focus",
			});
		},
		async presentForm(
			html: string,
			dialogOptions?: AskDialogHostOptions,
		): Promise<ExtensionFormDialogResult | undefined> {
			const ui = getUi();
			if (!ui) return undefined;
			const signal = dialogOptions?.signal;
			if (ui.formDialog) {
				const formDialog = ui.formDialog.bind(ui);
				return await untilAborted(signal, () => formDialog(html, dialogOptions));
			}
			const form = parseHtmlForm(html);
			return await askFieldByField(ui, form, dialogOptions);
		},
	});
}
