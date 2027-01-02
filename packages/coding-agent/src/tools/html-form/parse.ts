import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { Comment, type Document, Element, type Node, parseHTML, Text } from "@oh-my-pi/pi-utils/dom";

/** Inline emphasis a span keeps from `<code>`, `<strong>`/`<b>`, `<em>`/`<i>` and `<mark>`. */
export type FormSpanStyle = "code" | "strong" | "em" | "mark";

/** A run of inline text; `"\n"` inside `text` is a hard line break (`<br>`). */
export interface FormSpan {
	text: string;
	style?: FormSpanStyle;
}

/** One answer of a {@link ChoiceField}. */
export interface ChoiceOption {
	value: string;
	label: FormSpan[];
	checked: boolean;
	disabled: boolean;
}

/** A radio group (`multi: false`), checkbox group (`multi: true`) or `<select>` (`select: true`). */
export interface ChoiceField {
	kind: "choice";
	name: string;
	multi: boolean;
	/** From a `<select>`: a single select draws as a one-row dropdown instead of option rows. */
	select: boolean;
	/**
	 * The UI adds a free-text "Other" answer: set for radio and checkbox groups of
	 * two or more options that don't already offer one of their own.
	 */
	other: boolean;
	/** The control's own label; empty for radio/checkbox groups, whose question is the surrounding text. */
	label: FormSpan[];
	options: ChoiceOption[];
	required: boolean;
}

/** A single-line `<input>` (`multiline: false`) or a `<textarea>`. */
export interface TextField {
	kind: "text";
	name: string;
	/** The `<input type>` (`text`, `number`, `url`, …); `textarea` for textareas. */
	type: string;
	multiline: boolean;
	label: FormSpan[];
	value: string;
	placeholder: string;
	required: boolean;
	min?: number;
	max?: number;
	pattern?: string;
	minLength?: number;
	maxLength?: number;
	/** Visible rows a textarea asked for (`rows`), 1 for inputs. */
	rows: number;
}

/** Any control the user answers. */
export type FormField = ChoiceField | TextField;

/**
 * One yes/no question of a `<booldeck>` deck ({@link HtmlForm.cards}): the user swipes it right (`true`), left
 * (`false`) or skips it (no answer).
 */
export interface SwipeCard {
	/** The `name` its answer is submitted under; empty when the card has none. */
	name: string;
	/** Its content in document order: pictures, diagrams, text, lists, code and tables, never fields. */
	blocks: FormBlock[];
	/** What swiping right and left mean: the card's `yes`/`no`, else its deck's, else `Yes`/`No`. */
	yes: string;
	no: string;
	/** Optional button text from the card's owning deck. */
	yesIcon?: string;
	noIcon?: string;
}

/** A renderable unit of a section, in document order. */
export type FormBlock =
	| { kind: "text"; spans: FormSpan[]; heading: boolean }
	| { kind: "list"; items: FormSpan[][]; ordered: boolean }
	| { kind: "pre"; text: string }
	| { kind: "table"; rows: FormSpan[][][]; headerRows: number }
	/** An `<img>`: `src` is an http(s) or `data:` URL, a `file:` URL or a local path (see `media.ts`). */
	| { kind: "image"; src: string; alt: string }
	/**
	 * An inline `<svg>`, serialized whole; `last` when nothing follows it in the input, so a streamed prefix may
	 * still be writing it.
	 */
	| { kind: "svg"; markup: string; alt: string; last: boolean }
	/** A Mermaid diagram: `<pre class="mermaid">` or `<pre><code class="language-mermaid">`. */
	| { kind: "mermaid"; source: string }
	/**
	 * A field. A radio/checkbox group whose later options come after other blocks of its section
	 * (text between options) has `optionsEnd`: the index just past the last of those blocks.
	 */
	| { kind: "field"; field: FormField; optionsEnd?: number };

/** A `<fieldset>` (titled by its `<legend>`) or loose content between fieldsets (untitled). */
export interface FormSection {
	title: FormSpan[];
	blocks: FormBlock[];
	/** A top-level `<fieldset>`, legend or not; `false` for loose content between fieldsets. */
	fieldset: boolean;
}

/**
 * A parsed form: what to draw, the fields in document order, `<input type="hidden">` pairs, and the cards of
 * its `<booldeck>` decks (merged into one deck, in order; the sections hold the text around them).
 */
export interface HtmlForm {
	sections: FormSection[];
	fields: FormField[];
	hidden: [name: string, value: string][];
	cards: SwipeCard[];
}

const SKIPPED: Record<string, true> = {
	button: true,
	head: true,
	iframe: true,
	link: true,
	meta: true,
	noscript: true,
	script: true,
	style: true,
	template: true,
	title: true,
};

const BLOCK: Record<string, true> = {
	address: true,
	article: true,
	aside: true,
	blockquote: true,
	dd: true,
	details: true,
	div: true,
	dl: true,
	dt: true,
	figure: true,
	figcaption: true,
	footer: true,
	header: true,
	li: true,
	main: true,
	nav: true,
	p: true,
	section: true,
};

const HEADING: Record<string, true> = { h1: true, h2: true, h3: true, h4: true, h5: true, h6: true, summary: true };

const STYLE_OF: Record<string, FormSpanStyle> = {
	b: "strong",
	code: "code",
	em: "em",
	i: "em",
	kbd: "code",
	mark: "mark",
	samp: "code",
	strong: "strong",
	tt: "code",
};

const IGNORED_INPUTS: Record<string, true> = { button: true, file: true, image: true, reset: true, submit: true };

const CONTROL_SELECTOR = "input, select, textarea";

/** Parse agent-written form HTML; content outside the first `<form>` is ignored when one exists. */
export function parseHtmlForm(html: string): HtmlForm {
	const document = parseHTML(html).document;
	return new FormBuilder(document.querySelector("form") ?? document).build();
}

/** Append `text` to `spans`, merging into the previous span when the style matches. */
function appendSpan(spans: FormSpan[], text: string, style: FormSpanStyle | undefined): void {
	if (!text) return;
	const last = spans[spans.length - 1];
	if (last && last.style === style) last.text += text;
	else spans.push(style ? { text, style } : { text });
}

/** Joins the non-empty parts into one line, separated by " · ". */
function joinSpans(parts: FormSpan[][]): FormSpan[] {
	const joined: FormSpan[] = [];
	for (const part of parts) {
		if (part.length === 0) continue;
		if (joined.length > 0) appendSpan(joined, " · ", undefined);
		for (const span of part) appendSpan(joined, span.text, span.style);
	}
	return joined;
}

/**
 * Collapse whitespace like HTML layout does: runs become one space, spaces
 * next to a hard break vanish, and the ends are trimmed. Empty spans drop.
 */
function normalizeSpans(spans: FormSpan[]): FormSpan[] {
	const out: FormSpan[] = [];
	for (const span of spans) {
		const text = span.text.replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n");
		appendSpan(out, text, span.style);
	}
	const first = out[0];
	if (first) first.text = first.text.replace(/^\s+/, "");
	const last = out[out.length - 1];
	if (last) last.text = last.text.replace(/\s+$/, "");
	return out.filter(span => span.text !== "");
}

/** Plain text of spans, for labels that fall back to a single string. */
export function spansText(spans: readonly FormSpan[]): string {
	return spans.map(span => span.text).join("");
}

/** The `#groups` key of a radio or checkbox: one field per type and name. Undefined for other controls. */
function choiceGroupKey(control: Element): string | undefined {
	const type = (control.getAttribute("type") ?? "").toLowerCase();
	if (control.localName !== "input" || (type !== "radio" && type !== "checkbox")) return undefined;
	return `${type}\0${control.getAttribute("name") ?? ""}`;
}

/** Whether {@link FormBuilder} makes a field of `control`: hidden inputs, buttons and file pickers ask nothing. */
function isField(control: Element): boolean {
	const type = (control.getAttribute("type") ?? "").toLowerCase();
	return control.localName !== "input" || (type !== "hidden" && !IGNORED_INPUTS[type]);
}

/** An inline svg's accessible name: its `aria-label`, else its `<title>`. */
function svgTitle(svg: Element): string {
	const label = svg.getAttribute("aria-label");
	if (label) return label.trim();
	const title = svg.children.find(child => child.localName === "title");
	return (title?.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** Whether nothing follows `node` in its document: the input ends inside or right after it. */
function endsInput(node: Node): boolean {
	for (let at: Node | null = node; at; at = at.parentNode) if (at.nextSibling) return false;
	return true;
}

/** The diagram source of a Mermaid `<pre class="mermaid">` or `<pre><code class="language-mermaid">`. */
function mermaidSource(pre: Element): string | undefined {
	const code = pre.children.length === 1 && pre.children[0]!.localName === "code" ? pre.children[0] : undefined;
	const classes = `${pre.getAttribute("class") ?? ""} ${code?.getAttribute("class") ?? ""}`;
	return /(?:^|\s)(?:language-)?mermaid(?:\s|$)/i.test(classes) ? (pre.textContent ?? "").trim() : undefined;
}

/** A `yes`/`no` label attribute, whitespace collapsed; undefined when absent or blank. */
function sideLabel(element: Element, name: "yes" | "no"): string | undefined {
	return element.getAttribute(name)?.replace(/\s+/g, " ").trim() || undefined;
}

/** A round button takes short, single-line display text. Cap combining sequences as well as visible width. */
function deckIcon(deck: Element, name: "yes-icon" | "no-icon"): string | undefined {
	const text = deck.getAttribute(name)?.trim();
	if (!text || text.length > 32 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(text)) return undefined;
	// A blank cell still has width. Require a visible base without stripping joiners or marks from the icon.
	if (!/[^\s\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text)) return undefined;
	const width = visibleWidth(text);
	return width > 0 && width <= 4 ? text : undefined;
}

/** A placeholder paints as one hint row: its line breaks collapse to single spaces. */
function placeholderAttr(control: Element): string {
	return (control.getAttribute("placeholder") ?? "").replace(/[^\S\n]*\r?\n\s*/g, " ");
}

function numberAttr(element: Element, name: string): number | undefined {
	const raw = element.getAttribute(name);
	if (raw === null || raw.trim() === "") return undefined;
	const value = Number(raw);
	return Number.isFinite(value) ? value : undefined;
}

class FormBuilder {
	readonly #root: Document | Element;
	readonly #sections: FormSection[] = [];
	readonly #fields: FormField[] = [];
	readonly #hidden: [string, string][] = [];
	readonly #cards: SwipeCard[] = [];
	/** Inside a `<card>`: content only, no controls and no sections. */
	#inCard = false;
	/** Radio/checkbox groups by `type\0name`, with the section and block of their first option. */
	readonly #groups = new Map<
		string,
		{ field: ChoiceField; section: FormSection; block: Extract<FormBlock, { kind: "field" }> }
	>();
	/** `<label for>` elements by the id of the control they name. */
	readonly #labelFor = new Map<string, Element>();
	#section: FormSection = { title: [], blocks: [], fieldset: false };
	#inline: FormSpan[] = [];
	#fieldsetDepth = 0;

	constructor(root: Document | Element) {
		this.#root = root;
		this.#sections.push(this.#section);
	}

	build(): HtmlForm {
		const ids = new Set<string>();
		for (const control of this.#root.querySelectorAll(CONTROL_SELECTOR)) {
			if (control.id) ids.add(control.id);
		}
		for (const label of this.#root.querySelectorAll("label")) {
			const target = label.getAttribute("for");
			if (target && ids.has(target) && !this.#labelFor.has(target)) this.#labelFor.set(target, label);
		}
		this.#children(this.#root, undefined);
		this.#flush(false);
		for (const field of this.#fields) {
			if (field.kind !== "choice" || field.select || field.options.length < 2) continue;
			field.other = !field.options.some(option => /^\s*other\b/i.test(spansText(option.label)));
		}
		return {
			sections: this.#sections.filter(section => section.blocks.length > 0 || section.title.length > 0),
			fields: this.#fields,
			hidden: this.#hidden,
			cards: this.#cards,
		};
	}

	#children(node: Node, style: FormSpanStyle | undefined): void {
		for (const child of node.childNodes) this.#walk(child, style);
	}

	#walk(node: Node, style: FormSpanStyle | undefined): void {
		if (node instanceof Comment) return;
		if (node instanceof Text) {
			appendSpan(this.#inline, node.data, style);
			return;
		}
		if (!(node instanceof Element)) return;
		const tag = node.localName;
		if (SKIPPED[tag]) return;
		switch (tag) {
			case "br":
				appendSpan(this.#inline, "\n", undefined);
				return;
			case "hr":
				this.#flush(false);
				return;
			case "input":
			case "select":
			case "textarea":
				this.#control(node, undefined);
				return;
			case "label":
				this.#label(node, style);
				return;
			case "fieldset":
				// A card has no sections: its fieldset is a plain block.
				if (this.#inCard) break;
				this.#fieldset(node);
				return;
			case "booldeck":
				if (!this.#inCard) this.#deck(node);
				return;
			case "card":
				// A card inside a card is a card of its deck on its own, not part of this one.
				if (this.#inCard) return;
				break;
			case "legend":
				this.#flush(false);
				this.#children(node, style);
				this.#flush(true);
				return;
			case "ul":
			case "ol":
				this.#list(node, tag === "ol");
				return;
			case "pre": {
				this.#flush(false);
				const source = mermaidSource(node);
				this.#section.blocks.push(
					source === undefined
						? { kind: "pre", text: (node.textContent ?? "").replace(/^\n/, "").trimEnd() }
						: { kind: "mermaid", source },
				);
				return;
			}
			case "table":
				this.#table(node);
				return;
			case "img": {
				const src = node.getAttribute("src")?.trim();
				if (!src) return;
				this.#flush(false);
				this.#section.blocks.push({ kind: "image", src, alt: (node.getAttribute("alt") ?? "").trim() });
				return;
			}
			case "svg":
				this.#flush(false);
				this.#section.blocks.push({
					kind: "svg",
					markup: node.outerHTML,
					alt: svgTitle(node),
					last: endsInput(node),
				});
				return;
		}
		if (HEADING[tag]) {
			this.#flush(false);
			this.#children(node, style);
			this.#flush(true);
			return;
		}
		if (BLOCK[tag] || tag === "fieldset") {
			this.#flush(false);
			this.#children(node, style);
			this.#flush(false);
			return;
		}
		this.#children(node, STYLE_OF[tag] ?? style);
	}

	/** A `<booldeck>` deck: each `<card>` in it becomes a {@link SwipeCard}; anything else inside is dropped. */
	#deck(deck: Element): void {
		this.#flush(false);
		const outer = this.#section;
		this.#inCard = true;
		for (const card of deck.querySelectorAll("card")) {
			this.#section = { title: [], blocks: [], fieldset: false };
			this.#children(card, undefined);
			this.#flush(false);
			const owner = card.closest("booldeck")!;
			this.#cards.push({
				name: card.getAttribute("name") ?? "",
				blocks: this.#section.blocks,
				yes: sideLabel(card, "yes") ?? sideLabel(owner, "yes") ?? "Yes",
				no: sideLabel(card, "no") ?? sideLabel(owner, "no") ?? "No",
				yesIcon: deckIcon(owner, "yes-icon"),
				noIcon: deckIcon(owner, "no-icon"),
			});
		}
		this.#inCard = false;
		this.#section = outer;
	}

	/** Emit buffered inline content as a text block. */
	#flush(heading: boolean): void {
		const spans = normalizeSpans(this.#inline);
		this.#inline = [];
		if (spans.length > 0) this.#section.blocks.push({ kind: "text", spans, heading });
	}

	/** Inline spans of `element`, skipping controls (their label is the text around them). */
	#spansOf(element: Element): FormSpan[] {
		const spans: FormSpan[] = [];
		const visit = (node: Node, style: FormSpanStyle | undefined): void => {
			if (node instanceof Comment) return;
			if (node instanceof Text) {
				appendSpan(spans, node.data, style);
				return;
			}
			if (!(node instanceof Element)) return;
			const tag = node.localName;
			if (SKIPPED[tag] || tag === "input" || tag === "select" || tag === "textarea" || tag === "svg") return;
			if (tag === "br") {
				appendSpan(spans, "\n", undefined);
				return;
			}
			// Labels stay text: a picture inside one reads as its alt text.
			if (tag === "img") {
				appendSpan(spans, node.getAttribute("alt") ?? "", style);
				return;
			}
			if (BLOCK[tag] || HEADING[tag]) appendSpan(spans, " ", undefined);
			for (const child of node.childNodes) visit(child, STYLE_OF[tag] ?? style);
		};
		for (const child of element.childNodes) visit(child, undefined);
		return normalizeSpans(spans);
	}

	#label(label: Element, style: FormSpanStyle | undefined): void {
		const controls = label.querySelectorAll(CONTROL_SELECTOR);
		if (controls.length === 0) {
			const target = label.getAttribute("for");
			if (target && this.#labelFor.get(target) === label) return;
			this.#children(label, style);
			return;
		}
		this.#flush(false);
		const spans = this.#spansOf(label);
		for (const control of controls) this.#control(control, spans);
	}

	#fieldset(fieldset: Element): void {
		this.#flush(false);
		const legend = fieldset.children.find(child => child.localName === "legend");
		if (this.#fieldsetDepth > 0) {
			// Nested fieldsets stay in the outer section; their legend becomes a heading.
			if (legend) this.#walk(legend, undefined);
		} else {
			this.#startSection(legend ? this.#spansOf(legend) : [], true);
		}
		this.#fieldsetDepth++;
		for (const child of fieldset.childNodes) {
			if (child !== legend) this.#walk(child, undefined);
		}
		this.#flush(false);
		this.#fieldsetDepth--;
		if (this.#fieldsetDepth === 0) this.#startSection([], false);
	}

	#startSection(title: FormSpan[], fieldset: boolean): void {
		if (this.#section.blocks.length === 0 && this.#section.title.length === 0) {
			this.#section.title = title;
			this.#section.fieldset = fieldset;
			return;
		}
		this.#section = { title, blocks: [], fieldset };
		this.#sections.push(this.#section);
	}

	#list(list: Element, ordered: boolean): void {
		this.#flush(false);
		if (list.querySelector(CONTROL_SELECTOR)) {
			// A list of controls is layout, not content: walk it as flow.
			this.#children(list, undefined);
			this.#flush(false);
			return;
		}
		const items = list.children
			.filter(child => child.localName === "li")
			.map(item => this.#spansOf(item))
			.filter(spans => spans.length > 0);
		if (items.length > 0) this.#section.blocks.push({ kind: "list", items, ordered });
	}

	#table(table: Element): void {
		this.#flush(false);
		const rows = table.querySelectorAll("tr").filter(row => row.closest("table") === table);
		const cellsOf = (row: Element) => row.children.filter(cell => cell.localName === "td" || cell.localName === "th");
		if (!table.querySelector(CONTROL_SELECTOR)) {
			const cells = rows.map(row => cellsOf(row).map(cell => this.#spansOf(cell)));
			let headerRows = 0;
			while (
				headerRows < rows.length &&
				(rows[headerRows]!.closest("thead") !== null ||
					cellsOf(rows[headerRows]!).every(cell => cell.localName === "th"))
			) {
				headerRows++;
			}
			if (cells.some(row => row.length > 0)) this.#section.blocks.push({ kind: "table", rows: cells, headerRows });
			return;
		}
		// A table of controls. In a decision matrix (a group's options side by side in one row)
		// each row's text becomes a line and each unlabeled control borrows its column header as
		// its label. A group spread down a column, one option per row, is a list of options
		// instead: a shared header cannot tell them apart, so each is labeled by its row's text.
		const rowKeys = rows.map(row =>
			cellsOf(row).flatMap(cell => cell.querySelectorAll(CONTROL_SELECTOR).filter(isField).map(choiceGroupKey)),
		);
		// A merged cell moves the cells after it out of their rows and columns, so neither a row's
		// text nor a column header can be trusted to label one option. A table with a rowspan or
		// colspan other than 1 (a rowspan of 0 spans to the end of its section) keeps the matrix rules.
		const merged = rows.some(row =>
			cellsOf(row).some(cell =>
				["rowspan", "colspan"].some(name => {
					const span = Number.parseInt(cell.getAttribute(name) ?? "1", 10);
					return !Number.isNaN(span) && span !== 1;
				}),
			),
		);
		const hasText = rows.map(row =>
			cellsOf(row).some(cell => !cell.querySelector(CONTROL_SELECTOR) && this.#spansOf(cell).length > 0),
		);
		// A row without text cannot label its option. Its group still lists its options by row when
		// at least two of its rows have text; with fewer, a lone text cell is more likely a question
		// spanning the rows, so the group keeps the matrix rules.
		const isRowOption = (key: string | undefined): key is string =>
			!merged &&
			key !== undefined &&
			rowKeys.every(keys => keys.indexOf(key) === keys.lastIndexOf(key)) &&
			rowKeys.filter((keys, at) => hasText[at] && keys.includes(key)).length > 1;
		let header: FormSpan[][] = [];
		for (const [index, row] of rows.entries()) {
			const cells = cellsOf(row);
			if (cells.every(cell => cell.localName === "th") && !row.querySelector(CONTROL_SELECTOR)) {
				header = cells.map(cell => this.#spansOf(cell));
				continue;
			}
			const plain = cells.filter(cell => !cell.querySelector(CONTROL_SELECTOR)).map(cell => this.#spansOf(cell));
			const text = joinSpans(plain);
			const cellTexts = plain.map(spansText);
			const keys = rowKeys[index]!;
			// A row that holds only row options adds no line of its own: its text joins their labels.
			// A card drops its controls, so its rows stay text.
			const optionRow = !this.#inCard && hasText[index]! && keys.length > 0 && keys.every(isRowOption);
			if (text.length > 0 && !optionRow) this.#section.blocks.push({ kind: "text", spans: text, heading: false });
			// A column header captions a row option group where its first option shows, when several
			// groups share that row, or when no text or legend before the table asks the question.
			const asked = this.#section.blocks.at(-1)?.kind === "text" || this.#section.title.length > 0;
			const captioned = !this.#inCard && (new Set(keys.filter(isRowOption)).size > 1 || !asked);
			cells.forEach((cell, column) => {
				for (const control of cell.querySelectorAll(CONTROL_SELECTOR)) {
					const key = choiceGroupKey(control);
					const own = control.closest("label");
					const spans = own && cell.contains(own) ? this.#spansOf(own) : this.#spansOf(cell);
					let label = spans.length > 0 ? spans : (header[column] ?? []);
					if (optionRow) {
						// The option's own label comes first, unless one of the row's cells already reads the same.
						const named = spans.length > 0 ? spans : this.#detachedLabel(control);
						label = joinSpans([cellTexts.includes(spansText(named)) ? [] : named, text]);
					} else if (spans.length === 0 && isRowOption(key)) {
						// A row option beside other controls takes its own label, else its row's text,
						// which also shows above it. A row without text, such as "Other: <input>", lends
						// it the text beside its other controls, else it keeps the column header.
						const named = this.#detachedLabel(control);
						const rowLabel =
							named.length > 0
								? named
								: text.length > 0
									? text
									: joinSpans(cells.map(other => (other === cell ? [] : this.#spansOf(other))));
						if (rowLabel.length > 0) label = rowLabel;
					}
					const caption = header[column];
					if (captioned && isRowOption(key) && !this.#groups.has(key) && caption && caption.length > 0) {
						this.#section.blocks.push({ kind: "text", spans: caption, heading: false });
					}
					this.#control(control, label);
				}
			});
		}
	}

	/** Label of a control outside any wrapping `<label>`: `<label for>`, then `aria-label`, `title`. */
	#detachedLabel(control: Element): FormSpan[] {
		const label = control.id ? this.#labelFor.get(control.id) : undefined;
		if (label) return this.#spansOf(label);
		const text = control.getAttribute("aria-label") ?? control.getAttribute("title");
		return text ? normalizeSpans([{ text }]) : [];
	}

	#control(control: Element, wrapping: FormSpan[] | undefined): void {
		this.#flush(false);
		if (this.#inCard) return;
		const label = wrapping && wrapping.length > 0 ? wrapping : this.#detachedLabel(control);
		const name = control.getAttribute("name") ?? "";
		const required = control.hasAttribute("required");
		const tag = control.localName;
		if (tag === "select") {
			const multi = control.hasAttribute("multiple");
			const options: ChoiceOption[] = control.querySelectorAll("option").map(option => {
				const text = (option.textContent ?? "").replace(/\s+/g, " ").trim();
				return {
					value: option.getAttribute("value") ?? text,
					label: [{ text }],
					checked: option.hasAttribute("selected"),
					disabled: option.hasAttribute("disabled"),
				};
			});
			// A single select always has a selection: the first enabled option unless one is marked.
			if (!multi && !options.some(option => option.checked)) {
				const first = options.find(option => !option.disabled);
				if (first) first.checked = true;
			}
			this.#addField({ kind: "choice", name, multi, select: true, other: false, label, options, required });
			return;
		}
		if (tag === "textarea") {
			this.#addField({
				kind: "text",
				name,
				type: "textarea",
				multiline: true,
				label: label.length > 0 ? label : this.#nameLabel(name),
				value: (control.textContent ?? "").replace(/^\r?\n/, ""),
				placeholder: placeholderAttr(control),
				required,
				minLength: numberAttr(control, "minlength"),
				maxLength: numberAttr(control, "maxlength"),
				rows: numberAttr(control, "rows") ?? 4,
			});
			return;
		}
		const type = (control.getAttribute("type") ?? "text").toLowerCase();
		const value = control.getAttribute("value");
		if (!isField(control)) {
			if (type === "hidden" && name) this.#hidden.push([name, value ?? ""]);
			return;
		}
		if (type === "radio" || type === "checkbox") {
			const option: ChoiceOption = {
				value: value ?? "on",
				label: label.length > 0 ? label : [{ text: value ?? name }],
				checked: control.hasAttribute("checked"),
				disabled: control.hasAttribute("disabled"),
			};
			const key = choiceGroupKey(control)!;
			const group = this.#groups.get(key);
			if (group) {
				group.field.options.push(option);
				group.field.required ||= required;
				if (group.section === this.#section && this.#section.blocks.at(-1) !== group.block) {
					group.block.optionsEnd = this.#section.blocks.length;
				}
				return;
			}
			const field: ChoiceField = {
				kind: "choice",
				name,
				multi: type === "checkbox",
				select: false,
				other: false,
				label: [],
				options: [option],
				required,
			};
			this.#groups.set(key, { field, section: this.#section, block: this.#addField(field) });
			return;
		}
		this.#addField({
			kind: "text",
			name,
			type,
			multiline: false,
			label: label.length > 0 ? label : this.#nameLabel(name),
			value: value ?? "",
			placeholder: placeholderAttr(control),
			required,
			min: numberAttr(control, "min"),
			max: numberAttr(control, "max"),
			pattern: control.getAttribute("pattern") ?? undefined,
			minLength: numberAttr(control, "minlength"),
			maxLength: numberAttr(control, "maxlength"),
			rows: 1,
		});
	}

	/** Last-resort label from the control name: `sentry_dsn` → `sentry dsn`. */
	#nameLabel(name: string): FormSpan[] {
		return name ? [{ text: name.replace(/[_-]+/g, " ") }] : [];
	}

	#addField(field: FormField): Extract<FormBlock, { kind: "field" }> {
		const block: Extract<FormBlock, { kind: "field" }> = { kind: "field", field };
		this.#fields.push(field);
		this.#section.blocks.push(block);
		return block;
	}
}
