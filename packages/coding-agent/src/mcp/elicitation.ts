/**
 * Puts an MCP server's form-mode elicitation to the user through the session's
 * form surface (`ui.declinableFormDialog`, else `ui.formDialog`).
 *
 * The requested schema becomes an HTML form; the submitted data is typed back
 * to the schema and checked against it, the one authority on what the server
 * accepts. Answers that break it reopen the form as the user left it, with the
 * problem stated in it. Choice fields are selects, so the user picks among the
 * server's values and never types an answer the schema does not allow. A choice
 * wears the label the schema gives it — a `oneOf` entry's title, or the
 * `enumNames` entry at its index in the spec's legacy enums — and the server's
 * `message` is drawn as the Markdown it was written as.
 */
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { fromJsonSchema, type } from "@oh-my-pi/omptype";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { Lexer, type Token } from "@oh-my-pi/pi-utils/marked";
import { decodeEntities } from "@oh-my-pi/pi-tui/text/markdown/inline";
import type {
	ExtensionFormDialogResult,
	ExtensionFormDismissal,
	ExtensionUIDialogOptions,
} from "../extensibility/extensions/types";
import type { HtmlFormData, HtmlFormValue } from "../tools/html-form/data";
import type { MCPElicitFieldSchema, MCPElicitRequest, MCPElicitResult, MCPElicitValue } from "./protocol";
import type { MCPElicitHandler } from "./types";

/** Label of a select's empty choice: no answer yet, or none for an optional field. */
const NO_ANSWER_LABEL = "—";

/** `format` checks: JSON Schema only asserts a format it is given a check for. */
const FORMATS = {
	email: (value: string) => /^[^\s@]+@[^\s@]+$/.test(value),
	uri: (value: string) => URL.canParse(value),
	date: isCalendarDate,
	"date-time": isDateTime,
};

/** The part of a tool call's or command's context an elicitation needs. */
type ElicitContext = Pick<AgentToolContext, "ui" | "hasUI" | "toolCall">;

/** Shows a form; a string or `undefined` means it was not submitted. */
type AskForm = (
	html: string,
	dialogOptions: ExtensionUIDialogOptions,
) => Promise<ExtensionFormDialogResult | ExtensionFormDismissal | undefined>;

/**
 * The elicitation handler of a request made for `ctx`, or undefined when it
 * cannot show the user a form (print and JSON modes, tool calls in plain RPC, ACP clients
 * without forms): the request then declares no elicitation, and a server must
 * not ask.
 *
 * A message the user sends while the form is open closes it as `cancel`
 * without cancelling the tool call; aborting the request itself rejects.
 */
export function elicitHandler(ctx: ElicitContext | undefined): MCPElicitHandler | undefined {
	const ui = ctx?.hasUI ? ctx.ui : undefined;
	const ask: AskForm | undefined = ui?.declinableFormDialog?.bind(ui) ?? ui?.formDialog?.bind(ui);
	if (!ask) return undefined;
	const steering = ctx?.toolCall?.steeringSignal;
	return (serverName, request, signal) => elicitFromUser(ask, serverName, request, signal, steering);
}

async function elicitFromUser(
	ask: AskForm,
	serverName: string,
	request: MCPElicitRequest,
	signal: AbortSignal | undefined,
	steering: AbortSignal | undefined,
): Promise<MCPElicitResult> {
	signal?.throwIfAborted();
	const schema = fromJsonSchema(request.requestedSchema, { formats: FORMATS });
	// Only the user's own message closes the form; other steering (peer messages, finished jobs) is not an answer.
	const dismissed = new AbortController();
	const onSteer = () => {
		if (steering?.reason === "user") dismissed.abort();
	};
	if (steering?.aborted) onSteer();
	else steering?.addEventListener("abort", onSteer, { once: true });
	const dialogSignal = signal ? AbortSignal.any([signal, dismissed.signal]) : dismissed.signal;
	try {
		// The form as the user last submitted it, and what was wrong with it: a reopened form shows both.
		let draft: HtmlFormData | undefined;
		let problem: string | undefined;
		for (;;) {
			const html = elicitationFormHtml(serverName, request, draft, problem);
			const answer = await untilAborted(dialogSignal, () => ask(html, { signal: dialogSignal }));
			if (answer === "decline") return { action: "decline" };
			// Closed without a choice, or timed out with nobody answering: no answer.
			if (answer === undefined || answer === "cancel" || answer.timedOut) return { action: "cancel" };
			draft = answer.data;
			const content = elicitationContent(request, draft);
			const errors = schema(content);
			if (!(errors instanceof type.errors)) return { action: "accept", content };
			const [issue] = errors;
			const name = String(issue.path[0] ?? "");
			const field = Object.hasOwn(request.requestedSchema.properties, name)
				? request.requestedSchema.properties[name]
				: undefined;
			problem = field
				? `${field.title ?? name}: ${Object.hasOwn(content, name) ? issue.problem : "Required"}`
				: issue.message;
		}
	} catch (error) {
		if (signal?.aborted) throw error;
		if (dismissed.signal.aborted) return { action: "cancel" };
		throw error;
	} finally {
		steering?.removeEventListener("abort", onSteer);
	}
}

/**
 * The form an elicitation is shown as: who asks, the server's message, what
 * was wrong with the last submit, then one control per schema property,
 * showing the user's draft where given and the schema's defaults otherwise.
 */
function elicitationFormHtml(
	serverName: string,
	request: MCPElicitRequest,
	draft: HtmlFormData | undefined,
	problem: string | undefined,
): string {
	const { properties, required = [] } = request.requestedSchema;
	const parts = ["<form>", `<p><strong>${esc(serverName)}</strong> asks:</p>`, markdownParagraph(request.message)];
	if (problem) parts.push(`<p><strong>Please fix:</strong> ${esc(problem)}</p>`);
	for (const name of Object.keys(properties)) {
		// Once the user submitted, a field missing from the draft was left empty (hosts may omit empty fields):
		// it stays empty instead of falling back to the schema default.
		const shown = draft ? (Object.hasOwn(draft, name) ? draft[name] : "") : undefined;
		parts.push(fieldHtml(name, properties[name], required.includes(name), shown));
	}
	parts.push("</form>");
	return parts.join("\n");
}

/**
 * The content for submitted form data: each value typed as its schema
 * declares. Fields left empty are omitted, except a required list, whose
 * empty selection is an answer.
 */
function elicitationContent(request: MCPElicitRequest, data: HtmlFormData): Record<string, MCPElicitValue> {
	const { properties, required = [] } = request.requestedSchema;
	// No prototype: a property may be named `__proto__`.
	const content: Record<string, MCPElicitValue> = Object.create(null);
	for (const name of Object.keys(properties)) {
		const value = typedValue(properties[name], Object.hasOwn(data, name) ? data[name] : undefined);
		if (value === undefined) continue;
		if (Array.isArray(value) && value.length === 0 && !required.includes(name)) continue;
		content[name] = value;
	}
	return content;
}

/** `value` typed as `schema` declares; text that is not a number stays text, for the schema check to reject. */
function typedValue(schema: MCPElicitFieldSchema, value: HtmlFormValue | undefined): MCPElicitValue | undefined {
	if (schema.type === "array") {
		// An untouched multi-select may submit nothing at all: that is an empty selection.
		const values = value === undefined ? [] : Array.isArray(value) ? value : [String(value)];
		return values.filter(item => item !== "");
	}
	if (value === undefined) return undefined;
	const text = Array.isArray(value) ? value.join(",") : String(value);
	if (text === "") return undefined;
	switch (schema.type) {
		case "boolean":
			return text === "true" ? true : text === "false" ? false : text;
		case "number":
		case "integer": {
			if (typeof value === "number") return value;
			// Blank text is no answer, though `Number` reads it as 0.
			if (text.trim() === "") return undefined;
			const number = Number(text);
			return Number.isFinite(number) ? number : text;
		}
		default:
			return text;
	}
}

/** Whether `value` is an RFC 3339 `full-date` naming a day that exists. */
function isCalendarDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;
	const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const date = new Date(Date.UTC(year, month - 1, day));
	return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Whether `value` is an RFC 3339 `date-time`: a real date, a time and an offset. */
function isDateTime(value: string): boolean {
	const match = /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-](\d{2}):(\d{2}))$/.exec(value);
	if (!match || !isCalendarDate(match[1])) return false;
	const [hours, minutes, seconds] = [Number(match[2]), Number(match[3]), Number(match[4])];
	const offsetOk = match[7] === undefined || (Number(match[7]) < 24 && Number(match[8]) < 60);
	return hours < 24 && minutes < 60 && seconds <= 60 && offsetOk;
}

function fieldHtml(name: string, schema: MCPElicitFieldSchema, required: boolean, shown: HtmlFormValue | undefined) {
	const title = esc(schema.title ?? name);
	const description = schema.description ? `${paragraph(schema.description)}\n` : "";
	return `${description}<label>${title} ${controlHtml(name, schema, required, shown)}</label>`;
}

/** One field's control, showing `shown` (the user's draft) when given and the schema's default otherwise. */
function controlHtml(
	name: string,
	schema: MCPElicitFieldSchema,
	required: boolean,
	shown: HtmlFormValue | undefined,
): string {
	const nameAttr = `name="${esc(name)}"`;
	const requiredAttr = required ? " required" : "";
	switch (schema.type) {
		case "boolean": {
			const chosen = shown === undefined ? schema.default?.toString() : String(shown);
			const options: Choice[] = [
				{ value: "true", label: "Yes" },
				{ value: "false", label: "No" },
			];
			return selectHtml(nameAttr, requiredAttr, options, chosen, !required);
		}
		case "array": {
			const chosen = shown === undefined ? (schema.default ?? []) : Array.isArray(shown) ? shown : [String(shown)];
			const opts = choices(schema.items.anyOf, schema.items.enum, schema.items.enumNames).map(option =>
				optionHtml(option, chosen.includes(option.value)),
			);
			// HTML `required` demands a pick; a required list may still allow an empty one.
			const mustPick = (schema.minItems ?? 0) >= 1 ? " required" : "";
			return `<select ${nameAttr} multiple${mustPick}>${opts.join("")}</select>`;
		}
		case "number":
		case "integer": {
			const attrs = [nameAttr, 'type="number"'];
			if (schema.minimum !== undefined) attrs.push(`min="${schema.minimum}"`);
			if (schema.maximum !== undefined) attrs.push(`max="${schema.maximum}"`);
			const value = shown === undefined ? schema.default : shown;
			if (value !== undefined) attrs.push(`value="${esc(String(value))}"`);
			return `<input ${attrs.join(" ")}${requiredAttr}>`;
		}
		case "string": {
			const value = shown === undefined ? schema.default : String(shown);
			const options = choices(schema.oneOf, schema.enum, schema.enumNames);
			if (options.length > 0) return selectHtml(nameAttr, requiredAttr, options, value, !required);
			const attrs = [nameAttr, ...TEXT_FORMAT_ATTRS[schema.format ?? "text"]];
			if (schema.minLength !== undefined) attrs.push(`minlength="${schema.minLength}"`);
			if (schema.maxLength !== undefined) attrs.push(`maxlength="${schema.maxLength}"`);
			if (value !== undefined) attrs.push(`value="${esc(value)}"`);
			return `<input ${attrs.join(" ")}${requiredAttr}>`;
		}
	}
}

/** Input attributes for each string `format`; `text` for none. */
const TEXT_FORMAT_ATTRS: Record<keyof typeof FORMATS | "text", string[]> = {
	text: ['type="text"'],
	email: ['type="email"'],
	uri: ['type="url"'],
	date: ['type="text"', 'placeholder="YYYY-MM-DD"'],
	"date-time": ['type="text"', 'placeholder="YYYY-MM-DDTHH:MM:SSZ"'],
};

interface Choice {
	value: string;
	label: string;
}

/**
 * Choices from titled `oneOf`/`anyOf` entries, else from `enum` values, each
 * shown as the `enumNames` entry at its index when the server pairs one with it.
 *
 * `enumNames` is the spec's legacy titled enum (SEP-1330 keeps it working
 * through the migration), and Google's Workspace servers still send the pair:
 * `ALLOW_ONCE` should read "Allow once". Names that do not line up with the
 * values are not labels, so the value shows instead.
 */
function choices(
	titled: { const: string; title?: string }[] | undefined,
	values: string[] | undefined,
	names: string[] | undefined,
): Choice[] {
	if (titled) return titled.map(entry => ({ value: entry.const, label: entry.title ?? entry.const }));
	const labels = names?.length === values?.length ? names : undefined;
	return (values ?? []).map((value, index) => ({ value, label: labels?.[index] || value }));
}

/**
 * A single select. It starts on an empty choice unless one of its options is
 * chosen: a select without a marked option falls on its first, and submitting
 * untouched must never pick a server's choice (an approval) for the user.
 * An optional select keeps the empty choice so its answer can be withdrawn.
 */
function selectHtml(
	nameAttr: string,
	requiredAttr: string,
	options: Choice[],
	chosen: string | undefined,
	optional: boolean,
): string {
	const rows = options.map(option => optionHtml(option, option.value === chosen));
	const picked = options.some(option => option.value === chosen);
	if (optional || !picked) rows.unshift(optionHtml({ value: "", label: NO_ANSWER_LABEL }, !picked));
	return `<select ${nameAttr}${requiredAttr}>${rows.join("")}</select>`;
}

function optionHtml(option: Choice, selected: boolean): string {
	return `<option value="${esc(option.value)}"${selected ? " selected" : ""}>${esc(option.label)}</option>`;
}

/** Text as a paragraph, its line breaks kept. */
function paragraph(text: string): string {
	return `<p>${esc(text).replaceAll("\n", "<br>")}</p>`;
}

/**
 * Markdown as a paragraph: the server's `message`, drawn as the emphasis and
 * code spans the form dialect has rather than the symbols it was written with.
 *
 * Google's Workspace servers write the elicitation `message` as Markdown and
 * ask clients to "render `message` directly with a safe Markdown renderer
 * rather than displaying raw Markdown symbols"
 * (developers.google.com/workspace/guides/mcp-elicitation, recommendation 2).
 *
 * Markdown beyond a paragraph's inline spans — lists, quotes, headings — is
 * not drawn: a form's prose is a run of lines.
 */
function markdownParagraph(markdown: string): string {
	return `<p>${inlineMarkdown(markdown).replaceAll("\n", "<br>")}</p>`;
}

/** A container token's children as markup; leaf tokens (`br`, `text`, …) simply have none. */
function childrenMarkupOf(token: Token): string {
	return ("tokens" in token ? (token.tokens ?? []) : []).map(formMarkupOf).join("");
}

/** One inline token of the shared engine's output as the markup the form dialect draws it with. */
function formMarkupOf(token: Token): string {
	switch (token.type) {
		case "strong":
			return `<strong>${childrenMarkupOf(token)}</strong>`;
		case "em":
			return `<em>${childrenMarkupOf(token)}</em>`;
		case "codespan":
			return `<code>${esc(decodeEntities(token.text))}</code>`;
		case "del":
			// The dialect has no strike style, so the struck text is all that can be drawn.
			return childrenMarkupOf(token);
		case "link": {
			// The dialect has no anchor style, so a target survives as text — unless the
			// label already is the target, as in a GFM autolink: `bob@corp.com` links to
			// `mailto:bob@corp.com`, and spelling that out reads like a second address.
			const label = childrenMarkupOf(token);
			const bare = token.text === token.href || token.href === `mailto:${token.text}`;
			return bare ? label : `${label} (${esc(token.href)})`;
		}
		case "br":
			return "\n";
		case "escape":
		case "text":
			// Character references arrive encoded, as they do in the transcript's tokens.
			return esc(decodeEntities(token.text));
		default:
			// `html`, `image` and anything else: literal source text, escaped.
			return esc(token.raw);
	}
}

/**
 * Inline Markdown as the markup the form dialect draws: the shared
 * `@oh-my-pi/pi-utils/marked` engine the transcript renders through, so
 * emphasis, code spans, escapes and entities read the same in a form as in the
 * conversation. Only the omp-dialect extensions a form cannot draw (math,
 * box-ruled breaks, bounded autolinks, strict strike) are left out, and no
 * server HTML is passed through.
 */
function inlineMarkdown(text: string): string {
	return Lexer.lexInline(text).map(formMarkupOf).join("");
}

function esc(text: string): string {
	return Bun.escapeHTML(text);
}
