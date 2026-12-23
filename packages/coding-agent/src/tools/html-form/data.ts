import type { ImageContent } from "@oh-my-pi/pi-ai";
// A leaf import, not the pi-utils root: RPC hosts bundle this module for Node, and the
// root pulls in `bun:sqlite` and `bun:ffi`.
import { flattenLine } from "@oh-my-pi/pi-utils/format";
import { askContextLayout } from "./ask-context";
import {
	type ChoiceField,
	type FormBlock,
	type FormField,
	type FormSection,
	type HtmlForm,
	type SwipeCard,
	spansText,
	type TextField,
} from "./parse";

/**
 * Submitted value of one control: text, a number for `number`/`range` inputs, a group's checked values, or a
 * swiped card's verdict.
 */
export type HtmlFormValue = string | number | boolean | string[];

/**
 * Submitted form data by control `name`. Radios, single checkboxes and single
 * selects give their value (omitted when nothing is chosen); checkbox groups
 * and multi-selects give an array; text fields always give their text; a
 * `<booldeck>` card gives `true` (swiped right) or `false` (left), omitted when
 * skipped. Disabled options, unnamed controls and buttons never appear; hidden
 * inputs do.
 */
export type HtmlFormData = Record<string, HtmlFormValue>;

/** One field as a question and its answer, both plain text. */
export interface FormAnswer {
	name: string;
	question: string;
	answer: string;
}

/**
 * A note attached to one choice option, checked or not, or to a `<booldeck>` card under its verdict; separate
 * from submitted values.
 */
export interface OptionNote {
	name: string;
	question: string;
	/** The option's shown label; a card's side label, or `Skip`. */
	option: string;
	/** The submitted value, as it appears in the form data; none for a card left out of it (skipped) or an unchosen option. */
	value?: string | boolean;
	/** The note is on an option the user left unchosen: a remark on it, not a pick. */
	unchosen?: boolean;
	/**
	 * In a form-dialog result, `[Image #N, WxH]` markers are numbered 1..K in order of appearance within this
	 * note; `images[N-1]` is marker N's image.
	 */
	text: string;
	/** Pasted images of the note; present only when non-empty. */
	images?: ImageContent[];
}

/**
 * Images pasted into a form's free-text answers, by control `name`. A `[Image #N, WxH]` marker in
 * that control's submitted text is numbered from 1 within the field; `images[N-1]` is marker N's image.
 */
export type FormImages = ReadonlyMap<string, readonly ImageContent[]>;

/** One submitted form: its values, plus the option notes and free-text images that ride beside them. */
export interface HtmlFormResult {
	data: HtmlFormData;
	/** Option notes, on chosen options or not; present only when non-empty. */
	notes?: OptionNote[];
	/** Pasted images of free-text answers, by control name; present only when non-empty. */
	images?: FormImages;
}

/** Label of the free-text answer the UI adds to radio and checkbox groups ({@link ChoiceField.other}). */
export const OTHER_LABEL = "Other";

/** Whether a choice field reports an array (checkbox group, multi-select) rather than one value. */
export function isArrayChoice(field: ChoiceField): boolean {
	return field.multi && field.options.length > 1;
}

/**
 * Value a choice field contributes given its checked option indices and, when
 * the user chose its "Other" answer, that answer's text: the typed text stands
 * in for a radio's value, or joins a checkbox group's array. Undefined when the
 * field contributes nothing; blank Other text counts as no answer.
 */
export function choiceValue(
	field: ChoiceField,
	checked: ReadonlySet<number>,
	other?: string,
): HtmlFormValue | undefined {
	const typed = field.other ? other?.trim() : undefined;
	const values = field.options.flatMap((option, index) =>
		checked.has(index) && !option.disabled ? [option.value] : [],
	);
	if (isArrayChoice(field)) return typed ? [...values, typed] : values;
	return typed || values[0];
}

/** Value a text field contributes: a number for non-empty numeric `number`/`range` inputs, else the text. */
export function textValue(field: TextField, text: string): HtmlFormValue {
	if ((field.type === "number" || field.type === "range") && text.trim() !== "") {
		const number = Number(text);
		if (Number.isFinite(number)) return number;
	}
	return text;
}

/**
 * Why `value` is not an acceptable answer for `field`, or undefined when it is.
 * Enforces `required`, numeric `min`/`max`, `minlength`/`maxlength`, `email`
 * and `url` shapes, and `pattern` (anchored, as HTML does; an invalid pattern
 * is ignored).
 */
export function fieldError(field: FormField, value: HtmlFormValue | undefined): string | undefined {
	if (field.kind === "choice") {
		const empty = value === undefined || (Array.isArray(value) && value.length === 0);
		if (!field.required || !empty) return undefined;
		return isArrayChoice(field) ? "Select at least one" : "Required";
	}
	const text = value === undefined ? "" : String(value);
	if (text.trim() === "") return field.required ? "Required" : undefined;
	if (field.type === "number" || field.type === "range") {
		const number = Number(text);
		if (!Number.isFinite(number)) return "Enter a number";
		if (field.min !== undefined && number < field.min) return `Must be at least ${field.min}`;
		if (field.max !== undefined && number > field.max) return `Must be at most ${field.max}`;
	}
	if (field.minLength !== undefined && text.length < field.minLength)
		return `Needs at least ${field.minLength} characters`;
	if (field.maxLength !== undefined && text.length > field.maxLength) return `At most ${field.maxLength} characters`;
	if (field.type === "email" && !/^[^\s@]+@[^\s@]+$/.test(text)) return "Enter an email address";
	if (field.type === "url" && !URL.canParse(text)) return "Enter a full URL";
	if (field.pattern && compilePattern(field.pattern)?.test(text) === false) {
		return `Must match ${field.pattern.length > 40 ? `${field.pattern.slice(0, 39)}…` : field.pattern}`;
	}
	return undefined;
}

/** `^(?:pattern)$` as HTML matches `pattern`, or undefined when the model wrote an invalid one. */
function compilePattern(pattern: string): RegExp | undefined {
	try {
		return new RegExp(`^(?:${pattern})$`, "v");
	} catch {
		return undefined;
	}
}

/** Data the form submits untouched: hidden inputs, preselected options and prefilled text. */
export function defaultFormData(form: HtmlForm): HtmlFormData {
	// A null prototype keeps a control named `__proto__` an ordinary key instead of hitting the inherited setter.
	const data: HtmlFormData = Object.create(null);
	for (const [name, value] of form.hidden) data[name] = value;
	for (const field of form.fields) {
		if (!field.name) continue;
		const value =
			field.kind === "text"
				? textValue(field, field.value)
				: choiceValue(field, new Set(field.options.flatMap((option, index) => (option.checked ? [index] : []))));
		if (value !== undefined) data[field.name] = value;
	}
	return data;
}

/**
 * The question each field answers: its own label, else the text block right
 * before it (`<p>Which database?</p>` above a radio group), else its section
 * title, else a lone option's label (a single checkbox), else its name.
 */
export function fieldQuestions(form: HtmlForm): Map<FormField, string> {
	const questions = new Map<FormField, string>();
	for (const [field, { question }] of fieldQuestionSources(form)) questions.set(field, question);
	return questions;
}

/** A field's question ({@link fieldQuestions}) and the block or section title it was taken from, if any. */
interface FieldQuestionSource {
	question: string;
	source?: FormBlock | FormSection;
}

function fieldQuestionSources(form: HtmlForm): Map<FormField, FieldQuestionSource> {
	const questions = new Map<FormField, FieldQuestionSource>();
	for (const section of form.sections) {
		const title = spansText(section.title);
		let caption = "";
		let captionBlock: FormBlock | undefined;
		for (const block of section.blocks) {
			if (block.kind === "field") {
				const field = block.field;
				const own = spansText(field.label);
				const lone =
					field.kind === "choice" && field.options.length === 1 ? spansText(field.options[0]!.label) : "";
				const question = flattenLine(own || caption || title || lone || field.name);
				const source = own ? undefined : caption ? captionBlock : title ? section : undefined;
				questions.set(field, { question, source });
				caption = "";
				captionBlock = undefined;
				continue;
			}
			caption = block.kind === "text" ? spansText(block.spans) : "";
			captionBlock = caption ? block : undefined;
		}
	}
	return questions;
}

/**
 * Index in `askContextBlocks` (`ask-context.ts`) of the block `field`'s question was taken from
 * ({@link fieldQuestions}: the caption before it, else its section's title), or of the first text block of the card
 * named `card`, which is the card's question. Undefined when the question has no block of its own: a field's label, a lone option's label, its name,
 * a card's picture caption.
 */
export function askQuestionBlock(form: HtmlForm, target: FormField | { card: string }): number | undefined {
	if (!("card" in target)) {
		const source = fieldQuestionSources(form).get(target)?.source;
		return source === undefined ? undefined : askContextLayout(form).indices.get(source);
	}
	const layout = askContextLayout(form, target.card);
	const block = layout.card?.blocks[layout.card ? cardTitle(layout.card) : -1];
	return block === undefined ? undefined : layout.indices.get(block);
}

/** Index of the block a card asks its question with: its first text block, or -1. */
export function cardTitle(card: SwipeCard): number {
	return card.blocks.findIndex(block => block.kind === "text");
}

/** The question a card asks: its first text block, else its first picture's alt text, else its name. */
export function cardQuestion(card: SwipeCard): string {
	const title = card.blocks[cardTitle(card)];
	if (title?.kind === "text") return flattenLine(spansText(title.spans));
	for (const block of card.blocks) {
		if ((block.kind === "image" || block.kind === "svg") && block.alt) return flattenLine(block.alt);
	}
	return card.name;
}

/** A card's text besides its question ({@link cardQuestion}), blank-line separated, for hosts that cannot draw it. */
export function cardContext(card: SwipeCard): string {
	const title = cardTitle(card);
	return card.blocks
		.flatMap((block, index) => {
			const text = index === title ? undefined : blockText(block);
			return text?.trim() ? [text] : [];
		})
		.join("\n\n");
}

/**
 * Plain text of a context block (paragraph or heading, list, preformatted
 * text, table, a diagram's source) for hosts that cannot draw the form;
 * undefined for fields and pictures.
 */
export function blockText(block: FormBlock): string | undefined {
	switch (block.kind) {
		case "text":
			return spansText(block.spans);
		case "pre":
			return block.text;
		case "mermaid":
			return block.source;
		case "list":
			return block.items
				.map((item, index) => `${block.ordered ? `${index + 1}.` : "-"} ${spansText(item)}`)
				.join("\n");
		case "table":
			return block.rows.map(cells => cells.map(cell => spansText(cell)).join(" | ")).join("\n");
		default:
			return undefined;
	}
}

/**
 * The form's section titles and context blocks as plain text, in order, for a
 * host that shows the whole form with each named field titled by its question
 * ({@link fieldQuestions}): text that already is such a question is left out,
 * so it shows once. Blank parts are dropped.
 */
export function formContext(form: HtmlForm): string[] {
	const questions = new Set<string>();
	for (const [field, question] of fieldQuestions(form)) if (field.name) questions.add(question);
	const parts: string[] = [];
	for (const section of form.sections) {
		for (const text of [spansText(section.title).trim(), ...section.blocks.map(blockText)]) {
			if (text?.trim() && !questions.has(flattenLine(text))) parts.push(text);
		}
	}
	return parts;
}

/**
 * The form text each named field's prompt carries when a host asks the form
 * one field at a time: section titles and context blocks since the previous
 * named field, text between the field's own options (unless another named
 * field sits among them), and, for the last field, the text after it. Text
 * that already is the field's question ({@link fieldQuestions}) is left out.
 * Parts are separated by blank lines; a field without context maps to `""`.
 */
export function fieldContexts(form: HtmlForm): Map<FormField, string> {
	const questions = fieldQuestions(form);
	const parts = new Map<FormField, string[]>();
	let pending: string[] = [];
	let last: string[] | undefined;
	for (const section of form.sections) {
		const title = spansText(section.title).trim();
		if (title) pending.push(title);
		// A radio/checkbox group with text between its options keeps that text until `ownerEnd`, unless a named
		// field sits among those options: the text then stays with the field it precedes.
		let owner: string[] | undefined;
		let ownerEnd = 0;
		for (const [index, block] of section.blocks.entries()) {
			if (block.kind === "field") {
				if (!block.field.name) continue;
				const question = questions.get(block.field);
				const own = pending.filter(part => flattenLine(part) !== question);
				parts.set(block.field, own);
				pending = [];
				last = own;
				owner = own;
				const end = block.optionsEnd ?? 0;
				const intervening = section.blocks.some(
					(later, at) => at > index && at < end && later.kind === "field" && later.field.name,
				);
				ownerEnd = intervening ? 0 : end;
				continue;
			}
			const text = blockText(block);
			if (!text?.trim()) continue;
			if (owner && index < ownerEnd) owner.push(text);
			else pending.push(text);
		}
	}
	last?.push(...pending);
	const contexts = new Map<FormField, string>();
	for (const [field, own] of parts) contexts.set(field, own.join("\n\n"));
	return contexts;
}

/**
 * Answers of every named field, in form order, with option values shown as their labels, then of every named
 * card, its verdict shown as its side's label (`""` when skipped).
 */
export function formAnswers(form: HtmlForm, data: HtmlFormData): FormAnswer[] {
	const questions = fieldQuestions(form);
	const answers: FormAnswer[] = [];
	for (const field of form.fields) {
		if (!field.name) continue;
		const value = data[field.name];
		answers.push({
			name: field.name,
			question: questions.get(field) ?? field.name,
			answer: answerText(field, value),
		});
	}
	for (const card of form.cards) {
		if (!card.name) continue;
		const value = data[card.name];
		answers.push({
			name: card.name,
			question: cardQuestion(card),
			answer: value === true ? card.yes : value === false ? card.no : "",
		});
	}
	return answers;
}

function answerText(field: FormField, value: HtmlFormValue | undefined): string {
	if (value === undefined) return "";
	if (field.kind === "text") return String(value);
	const labelOf = (raw: string): string => {
		const option = field.options.find(candidate => candidate.value === raw);
		if (option) return flattenLine(spansText(option.label)) || raw;
		return field.other ? `${OTHER_LABEL}: ${raw}` : raw;
	};
	return Array.isArray(value) ? value.map(labelOf).join(", ") : labelOf(String(value));
}
