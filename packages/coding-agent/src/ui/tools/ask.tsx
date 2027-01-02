/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `ask`: an HTML form the model asks the user with. While the model writes it,
 * the call shows the form as it streams in, unanswerable; once it runs, the ask
 * panel over the composer owns the questions (the transcript shows nothing);
 * the result lists each question over its answer (passwords masked), the
 * notes on options and cards, and a notice when the deadline answered.
 *
 * Terminal look: `ask` (`src/ui/styles/tools/ask.ts`), fed by {@link AskTerm}.
 */
import { flattenLine, formatCount, isRecord, sanitizeText } from "@oh-my-pi/pi-utils";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import {
	cardQuestion,
	type FormAnswer,
	fieldQuestions,
	formContext,
	type OptionNote,
} from "../../tools/html-form/data";
import {
	type FormBlock,
	type FormField,
	type HtmlForm,
	parseHtmlForm,
	type SwipeCard,
	type TextField,
} from "../../tools/html-form/parse";
import { Block, tspSpans } from "../forms/html-form/html-form";
import { fenced } from "../transcript/figures/svg-figure";
import type { ToolHead, ToolPresenter, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";
import { NoteText } from "./run";

/** Ask result details. */
export interface AskDetails {
	readonly answers?: unknown;
	readonly notes?: unknown;
	/** The deadline submitted the form's current values instead of the user. */
	readonly timedOut?: boolean;
	/** An active goal submitted the form's preselected values; the user was not asked. */
	readonly goalActive?: boolean;
}

interface AskArgs {
	readonly html?: string;
}

/** One answered question as the terminal shows it. */
export interface AskTermAnswer {
	readonly question: string;
	/** The shown answer ("" when left empty; masked for passwords). */
	readonly shown: string;
	/** `✎ option: note` lines. */
	readonly notes: readonly string[];
}

/** Terminal-only facts of an ask call (`term`). */
export interface AskTerm {
	readonly look: "ask";
	/** No answers in the details (cancelled, an error): a warning head over this text. */
	readonly fallback?: string;
	readonly answers?: readonly AskTermAnswer[];
	/** Why the answers are not the user's own; absent when they are. */
	readonly autoNote?: string;
	/** The form as streamed so far, drawn until the call runs. */
	readonly draft?: HtmlForm;
	/** The args still stream in. */
	readonly spinning?: boolean;
}

const TIMED_OUT_NOTE = "auto-selected after timeout — not a user choice";
const GOAL_ACTIVE_NOTE = "auto-selected while a goal is active — not a user choice";
const NO_ANSWER = "(no answer)";

/** Model-authored text made safe for a row: no controls, tabs expanded. */
function clean(value: string): string {
	return replaceTabs(sanitizeText(value));
}

function oneLine(value: string): string {
	return clean(value).replace(/\s+/g, " ").trim();
}

/** `html` up to its last whole tag: a tag or entity still streaming in would read as text. */
function streamedHtml(html: string): string {
	const open = html.lastIndexOf("<");
	const whole = open > html.lastIndexOf(">") ? html.slice(0, open) : html;
	return whole.replace(/&#?\w*$/, "");
}

/** The form of `args`; before the args complete, only its whole tags. */
function argsForm(args: AskArgs | undefined, state?: ToolViewState): HtmlForm | undefined {
	const html = args?.html;
	if (typeof html !== "string" || html.trim() === "") return undefined;
	return parseHtmlForm(state && !state.argsComplete ? streamedHtml(html) : html);
}

function passwordNames(form: HtmlForm | undefined): Set<string> {
	const names = new Set<string>();
	for (const field of form?.fields ?? []) {
		if (field.kind === "text" && field.type === "password" && field.name) names.add(field.name);
	}
	return names;
}

function detailsAnswers(details: AskDetails | undefined): FormAnswer[] | undefined {
	const raw = details?.answers;
	if (!Array.isArray(raw)) return undefined;
	const answers: FormAnswer[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const { name, question, answer } = entry;
		if (typeof question !== "string" || typeof answer !== "string") continue;
		answers.push({ name: typeof name === "string" ? name : "", question, answer });
	}
	return answers;
}

function detailsNotes(details: AskDetails | undefined): OptionNote[] {
	const raw = details?.notes;
	if (!Array.isArray(raw)) return [];
	const notes: OptionNote[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		// The transcript shows a note under its answer by label; the submitted value plays no part.
		const { name, question, option, text } = entry;
		if (
			typeof name === "string" &&
			typeof question === "string" &&
			typeof option === "string" &&
			typeof text === "string"
		)
			notes.push({ name, question, option, text });
	}
	return notes;
}

function answerShown(answer: FormAnswer, passwords: ReadonlySet<string>): string {
	if (passwords.has(answer.name)) return "•".repeat(Math.min(answer.answer.length, 12));
	return clean(answer.answer);
}

function askHead(question: string | undefined, meta?: string): ToolHead {
	const first = question ? oneLine(question) : "";
	return { title: "Ask", ...(first ? { target: first } : {}), targetKind: "text", ...(meta ? { meta: [meta] } : {}) };
}

/** A `<booldeck>` deck's head: the form's text above the deck (else its first card's question), `N cards`. */
function deckHead(form: HtmlForm | undefined): ToolHead | undefined {
	const first = form?.cards[0];
	if (!form || !first) return undefined;
	return askHead(formContext(form)[0] ?? cardQuestion(first), formatCount("card", form.cards.length));
}

function namedQuestions(form: HtmlForm | undefined): string[] {
	if (!form) return [];
	const questions = fieldQuestions(form);
	return [
		...form.fields.flatMap(field => (field.name ? [questions.get(field) ?? field.name] : [])),
		...form.cards.flatMap(card => (card.name ? [cardQuestion(card)] : [])),
	];
}

/** A draft text field's answer well: its preset value (passwords masked), else its placeholder. */
function DraftWell(props: { readonly field: TextField }): JSXNode {
	const { field } = props;
	const spans = field.value
		? [{ s: "muted", t: field.type === "password" ? "•".repeat([...field.value].length) : flattenLine(field.value) }]
		: [{ s: "dim", t: field.placeholder || "type your answer" }];
	return <text key="well" role="omp.ask.fold.well" lines={1} truncate="end" spans={spans} />;
}

/** A draft field: its label over its options (preselected ones marked) or its answer well. */
function DraftField(props: { readonly field: FormField; readonly nodeKey: string }): JSXNode {
	const { field } = props;
	const label = tspSpans(field.label);
	if (label.length > 0 && field.required) label.push({ s: "error", t: " *" });
	const role = field.kind === "choice" && field.multi ? "omp.ask.check" : "omp.ask.option";
	return (
		<col key={props.nodeKey} role="omp.ask.field" gap="xs">
			{label.length > 0 ? <text key="label" role="omp.ask.label" wrap="word" spans={label} /> : null}
			{field.kind === "text" ? (
				<DraftWell field={field} />
			) : (
				<list key="options" role="omp.ask.options">
					{field.options.map((option, i) => (
						<item
							key={`o${i}`}
							role={role}
							label={tspSpans(option.label)}
							{...(option.disabled ? { disabled: true } : {})}
							{...(option.checked && field.multi ? { icon: "check" } : {})}
							{...(option.checked ? { tone: "accent" } : {})}
						/>
					))}
					{field.other ? <item key="other" role={role} label={[{ t: "Other…" }]} /> : null}
				</list>
			)}
		</col>
	);
}

/**
 * A draft content block. An `<svg>` is a fence Tern draws as it grows: the one the streaming args may still be
 * writing is an open fence of its markup short of the end tags the parser closed it with, so each update extends
 * the last; the rest draw as the panel draws them, an `<img>` as its stand-in.
 */
function DraftBlock(props: {
	readonly block: FormBlock;
	readonly nodeKey: string;
	readonly streaming: boolean;
}): JSXNode {
	const { block, nodeKey } = props;
	if (block.kind === "svg") {
		const open = props.streaming && block.last;
		const text = open
			? `\`\`\`svg\n${block.markup.replace(/(?:\s*<\/[^<>]+>)+\s*$/, "")}`
			: fenced("svg", block.markup);
		return <md key={nodeKey} role="omp.ask.figure" text={text} stream={open} />;
	}
	return Block({ nodeKey, block, maxLines: 0 });
}

/** A draft deck card: its content over its swipe directions. */
function DraftCard(props: {
	readonly card: SwipeCard;
	readonly nodeKey: string;
	readonly streaming: boolean;
}): JSXNode {
	const { card, nodeKey, streaming } = props;
	return (
		<col key={nodeKey} role="omp.ask.field" gap="xs">
			{card.blocks.map((block, at) => DraftBlock({ block, nodeKey: `${nodeKey}.${at}`, streaming }))}
			<text
				key="swipe"
				role="omp.ask.text"
				spans={[
					{ s: "error", t: `← ${card.no}` },
					{ s: "muted", t: "   " },
					{ s: "success", t: `${card.yes} →` },
				]}
			/>
		</col>
	);
}

/**
 * The form as it streams in (`streaming` until its args complete): its sections in order (legends, content,
 * fields) and its deck's cards. Nothing is answerable; the ask panel takes over once the call runs.
 */
function DraftForm(props: { readonly form: HtmlForm; readonly streaming: boolean }): JSXNode {
	const { form, streaming } = props;
	return (
		<col gap="md">
			{form.sections.map((section, s) => (
				<col key={`s${s}`} gap="sm">
					{section.title.length > 0 ? (
						<text key="legend" role="omp.ask.legend" wrap="word" spans={tspSpans(section.title)} />
					) : null}
					{section.blocks.map((block, at) =>
						block.kind === "field"
							? DraftField({ field: block.field, nodeKey: `q${form.fields.indexOf(block.field)}` })
							: DraftBlock({ block, nodeKey: `c${s}.${at}`, streaming }),
					)}
				</col>
			))}
			{form.cards.map((card, k) => DraftCard({ card, nodeKey: `k${k}`, streaming }))}
		</col>
	);
}

function AnswerSection(props: {
	readonly question: string;
	readonly shown: string;
	readonly notes: readonly OptionNote[];
	readonly nodeKey: string;
}): JSXNode {
	return (
		<section key={props.nodeKey}>
			<text spans={[{ t: oneLine(props.question) }]} wrap="word" />
			{props.shown ? (
				<row gap="sm" align="baseline" role="omp.tool.answer">
					<icon name="check" tone="success" />
					<text spans={[{ t: props.shown, s: "toolOutput" }]} wrap="word" />
				</row>
			) : (
				<text spans={[{ t: NO_ANSWER, s: "dim" }]} role="omp.tool.answer.off" />
			)}
			{props.notes.map(note => (
				<text
					spans={[
						{ t: "✎ ", s: "dim" },
						{ t: `${oneLine(note.option)}: ${clean(note.text)}`, s: "em" },
					]}
					wrap="word"
					role="omp.tool.answer.note"
				/>
			))}
		</section>
	);
}

export const askPresenter: ToolPresenter<AskArgs, AskDetails> = {
	merge: true,
	streamsBody: true,
	call(args, state): ToolView {
		const form = argsForm(args, state);
		const questions = namedQuestions(form);
		const head =
			deckHead(form) ??
			askHead(questions[0], questions.length > 1 ? formatCount("field", questions.length) : undefined);
		if (state.executionStarted)
			return {
				head,
				inline: true,
				body: <text spans={[{ t: "Waiting for your answer…", s: "muted" }]} />,
				term: { look: "ask" } satisfies AskTerm,
			};
		const drawn = form && (form.sections.length > 0 || form.cards.length > 0) ? form : undefined;
		return {
			head,
			inline: true,
			...(drawn ? { body: <DraftForm form={drawn} streaming={!state.argsComplete && !state.cancelled} /> } : {}),
			term: { look: "ask", ...(drawn ? { draft: drawn } : {}), spinning: !state.argsComplete } satisfies AskTerm,
		};
	},
	result(result, _state, args): ToolView {
		const answers = detailsAnswers(result.details);
		const form = argsForm(args);
		if (!answers) {
			const fallback = clean(resultText(result));
			const first = result.content[0];
			return {
				head: askHead(namedQuestions(form)[0]),
				tone: "warning",
				...(fallback ? { body: <NoteText text={fallback} /> } : {}),
				term: {
					look: "ask",
					fallback: first?.type === "text" && first.text ? clean(first.text) : "",
				} satisfies AskTerm,
			};
		}
		const notes = detailsNotes(result.details);
		const passwords = passwordNames(form);
		const autoNote = result.details?.timedOut
			? TIMED_OUT_NOTE
			: result.details?.goalActive
				? GOAL_ACTIVE_NOTE
				: undefined;
		const notesOf = (answer: FormAnswer): OptionNote[] =>
			notes.filter(note => note.name === answer.name && note.question === answer.question);
		return {
			head:
				deckHead(form) ??
				askHead(answers[0]?.question, answers.length > 1 ? formatCount("question", answers.length) : undefined),
			...(autoNote ? { tone: "warning" as const } : {}),
			body: [
				answers.map((answer, index) => (
					<AnswerSection
						nodeKey={String(index)}
						question={answer.question}
						shown={answerShown(answer, passwords)}
						notes={notesOf(answer)}
					/>
				)),
				autoNote && <text spans={[{ t: autoNote, s: "muted" }]} wrap="word" role="omp.tool.notice" />,
			],
			term: {
				look: "ask",
				...(autoNote ? { autoNote } : {}),
				answers: answers.map(answer => ({
					question: oneLine(answer.question),
					shown: answerShown(answer, passwords),
					notes: notesOf(answer).map(note => `✎ ${oneLine(note.option)}: ${oneLine(note.text)}`),
				})),
			} satisfies AskTerm,
		};
	},
};

registerToolPresenter("ask", askPresenter);
