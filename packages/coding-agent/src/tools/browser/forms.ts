import { untilAborted } from "@oh-my-pi/pi-utils";
import type { Protocol } from "devtools-protocol";
import type { ElementHandle, Page } from "puppeteer-core";
import { ToolError } from "../tool-errors";
import type { FormattedField } from "./field-format";

/** One control `tab.form()` lists; radios sharing a name are one field with their choices in `options`. */
export interface FormField {
	/** CSS selector of the control (of a radio group's first radio). */
	selector: string;
	name: string | null;
	/** Input type, `select-one`/`select-multiple`, `textarea`, or a custom element's tag. */
	type: string;
	/** Accessible name: aria-labelledby, aria-label, `<label>`, then placeholder or title. */
	label: string | null;
	/** Current value; a password reads `********`, a multiple select lists its values, a file input its file names. */
	value: string | string[] | null;
	checked?: boolean;
	required: boolean;
	disabled?: true;
	/** Not rendered (display/visibility/hidden attribute). */
	hidden?: true;
	options?: { value: string; label: string }[];
	/** Options left out of `options`, which lists at most 100. */
	moreOptions?: number;
}

/** What `tab.form()` reports for one form, or for the controls of an element or outside any form (`selector` null). */
export interface FormSummary {
	selector: string | null;
	/** Absolute submission URL; null outside a `<form>`. */
	action: string | null;
	/** `get`, `post` or `dialog`; null outside a `<form>`. */
	method: string | null;
	fields: FormField[];
	hidden: { name: string; value: string }[];
	submit: { selector: string; text: string }[];
}

/**
 * Page script `(target) => summary`: `target` a form (or an element inside one) gives that form's {@link FormSummary};
 * any other element, its controls; null, every form on the page plus the controls outside them. Plain page script with
 * no closure, so every backend can run it (Chromium by CDP, Tern and cmux through their evaluate).
 */
export const FORM_SUMMARY_SOURCE = `function (target) {
	const doc = document;
	const NOT_TEXT = new Set(["script", "style", "svg", "template", "noscript", "select", "textarea", "datalist", "option"]);
	const collapse = text => String(text).replace(/\\s+/g, " ").trim();
	const clip = (text, max = 160) => (text.length > max ? text.slice(0, max - 1) + "…" : text);
	const textOf = (node, skip) => {
		let out = "";
		const walk = current => {
			for (const child of current.childNodes) {
				if (child.nodeType === 3) out += child.data;
				else if (child.nodeType === 1 && child !== skip && !NOT_TEXT.has(child.localName)) {
					if (child.localName === "img" && child.alt) out += " " + child.alt + " ";
					else walk(child);
				}
			}
		};
		walk(node);
		return clip(collapse(out));
	};
	const unique = selector => {
		try {
			return doc.querySelectorAll(selector).length === 1;
		} catch {
			return false;
		}
	};
	const selectorOf = el => {
		if (el.id && unique("#" + CSS.escape(el.id))) return "#" + CSS.escape(el.id);
		const name = el.getAttribute("name");
		if (name) {
			const byName = el.localName + '[name="' + CSS.escape(name) + '"]';
			if (unique(byName)) return byName;
		}
		const parts = [];
		for (let node = el; node && node.nodeType === 1 && node !== doc.documentElement; node = node.parentElement) {
			if (node !== el && node.id && unique("#" + CSS.escape(node.id))) {
				parts.unshift("#" + CSS.escape(node.id));
				break;
			}
			let index = 1;
			for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
				if (sibling.localName === node.localName) index++;
			}
			parts.unshift(node.localName + ":nth-of-type(" + index + ")");
		}
		return parts.join(" > ");
	};
	const attributeText = (el, name) => collapse(el.getAttribute(name) || "");
	const labelOf = el => {
		const ids = el.getAttribute("aria-labelledby");
		if (ids) {
			const named = collapse(ids.split(/\\s+/).map(id => {
				const node = doc.getElementById(id);
				return node ? textOf(node, el) : "";
			}).join(" "));
			if (named) return clip(named);
		}
		const aria = attributeText(el, "aria-label");
		if (aria) return clip(aria);
		const labels = el.labels ? Array.from(el.labels) : [];
		if (labels.length === 0 && el.id) labels.push(...doc.querySelectorAll('label[for="' + CSS.escape(el.id) + '"]'));
		if (labels.length === 0) {
			const wrapping = el.closest("label");
			if (wrapping) labels.push(wrapping);
		}
		const labelled = collapse(labels.map(label => textOf(label, el)).join(" "));
		if (labelled) return clip(labelled);
		for (const name of ["placeholder", "title"]) {
			const text = attributeText(el, name);
			if (text) return clip(text);
		}
		return null;
	};
	const isHidden = el =>
		typeof el.checkVisibility === "function" ? !el.checkVisibility({ visibilityProperty: true }) : el.getClientRects().length === 0;
	const valueText = value => {
		if (value === null || value === undefined) return null;
		if (typeof value === "string") return clip(value, 500);
		if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
		try {
			return clip(typeof value === "object" ? JSON.stringify(value) : String(value), 500);
		} catch {
			return clip(String(value), 500);
		}
	};
	const isCustomField = el =>
		el.localName.includes("-") && ((el.constructor && el.constructor.formAssociated === true) || "value" in el);
	const isSubmit = (el, explicitOnly) => {
		if (el.localName === "input") return el.type === "submit" || el.type === "image";
		if (el.localName !== "button") return false;
		return explicitOnly ? (el.getAttribute("type") || "").toLowerCase() === "submit" : el.type === "submit";
	};
	const summarize = (scope, kind) => {
		const isForm = kind === "form";
		let controls;
		if (isForm) {
			// Read through the prototype: a control named "elements" shadows the property.
			const listed = Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "elements").get.call(scope));
			const custom = Array.from(scope.querySelectorAll("*")).filter(el => isCustomField(el) && !listed.includes(el));
			controls = listed.concat(custom);
		} else {
			controls = Array.from(scope.querySelectorAll("input, select, textarea, button, *")).filter(el =>
				(["input", "select", "textarea", "button"].includes(el.localName) || isCustomField(el)) &&
				(kind === "element" || (!el.form && !el.closest("form"))),
			);
		}
		const fields = [];
		const hidden = [];
		const submit = [];
		const radios = new Map();
		for (const el of controls) {
			const tag = el.localName;
			if (tag === "fieldset" || tag === "object" || tag === "output") continue;
			if (tag === "button" || (tag === "input" && ["submit", "image", "reset", "button"].includes(el.type))) {
				if (kind === "element" ? el.type !== "reset" : isSubmit(el, kind === "loose")) {
					const text = tag === "button" ? textOf(el) : collapse(el.value || el.getAttribute("alt") || "");
					submit.push({ selector: selectorOf(el), text: text || labelOf(el) || "" });
				}
				continue;
			}
			if (tag === "input" && el.type === "hidden") {
				if (el.name) hidden.push({ name: el.name, value: clip(el.value, 200) });
				continue;
			}
			const custom = tag.includes("-");
			const name = (custom ? el.getAttribute("name") : el.name) || null;
			const field = {
				selector: selectorOf(el),
				name,
				type: custom ? tag : tag === "textarea" ? "textarea" : el.type,
				label: labelOf(el),
				value: null,
				required: !!el.required || el.getAttribute("aria-required") === "true",
			};
			if (tag === "input" && el.type === "radio") {
				const key = name ?? field.selector;
				let group = radios.get(key);
				if (!group) {
					const legend = el.closest("fieldset")?.querySelector("legend");
					group = { ...field, label: legend ? textOf(legend) || null : field.label, options: [] };
					radios.set(key, group);
					fields.push(group);
				}
				group.options.push({ value: el.value, label: labelOf(el) || el.value });
				if (el.checked) group.value = el.value;
				if (el.required) group.required = true;
				continue;
			}
			if (custom) field.value = "value" in el ? valueText(el.value) : null;
			else if (tag === "select") {
				const options = Array.from(el.options);
				field.value = el.multiple ? options.filter(option => option.selected).map(option => option.value) : el.value;
				field.options = options.slice(0, 100).map(option => ({ value: option.value, label: option.label }));
				if (options.length > 100) field.moreOptions = options.length - 100;
			} else if (el.type === "checkbox") {
				field.value = el.value;
				field.checked = el.checked;
			} else if (el.type === "password") field.value = el.value ? "********" : "";
			else if (el.type === "file") field.value = Array.from(el.files || []).map(file => file.name).join(", ");
			else field.value = clip(el.value, 500);
			if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") field.disabled = true;
			if (isHidden(el)) field.hidden = true;
			fields.push(field);
		}
		let action = null;
		let method = null;
		if (isForm) {
			// Attributes, not properties: a control named "action" or "method" shadows those.
			try {
				action = new URL(scope.getAttribute("action") || "", doc.baseURI).href;
			} catch {
				action = scope.getAttribute("action");
			}
			const declared = (scope.getAttribute("method") || "").toLowerCase();
			method = declared === "post" || declared === "dialog" ? declared : "get";
		}
		return { selector: kind === "loose" ? null : selectorOf(scope), action, method, fields, hidden, submit };
	};
	if (target) {
		const owner = "form" in target && target.form && target.form.localName === "form" ? target.form : null;
		const form = target.localName === "form" ? target : owner || target.closest("form");
		return form ? summarize(form, "form") : summarize(target, "element");
	}
	const summaries = Array.from(doc.querySelectorAll("form"), form => summarize(form, "form"));
	const loose = summarize(doc.body || doc.documentElement, "loose");
	if (loose.fields.length > 0 || loose.hidden.length > 0 || loose.submit.length > 0) summaries.push(loose);
	return summaries;
}`;

/**
 * Run a page-script function declaration on `handle`, the element passed as its first argument, in the page's own
 * world: a custom element's `value` accessor and `formAssociated` flag live on its class, which Puppeteer's isolated
 * world (where selector lookups land) does not see.
 */
async function callOnElement<T>(
	handle: ElementHandle,
	declaration: string,
	args: Protocol.Runtime.CallArgument[],
	label: string,
	signal?: AbortSignal,
): Promise<T> {
	const element = await untilAborted(signal, () => handle.frame.mainRealm().adoptHandle(handle));
	try {
		const objectId = element.remoteObject().objectId;
		// A passive CDP call: Puppeteer's evaluate requests user activation, which the page may have spent.
		const { result, exceptionDetails } = await untilAborted(signal, () =>
			handle.frame.client.send("Runtime.callFunctionOn", {
				objectId,
				functionDeclaration: declaration,
				arguments: [{ objectId }, ...args],
				returnByValue: true,
				awaitPromise: true,
			}),
		);
		if (exceptionDetails) {
			throw new ToolError(`${label}: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
		}
		return result.value as T;
	} finally {
		await element.dispose().catch(() => undefined);
	}
}

/** `tab.form()` on a Chromium page: see {@link FORM_SUMMARY_SOURCE}; null when `selector` matches nothing. */
export async function summarizeForms(
	page: Page,
	selector: string | undefined,
	label: string,
	signal: AbortSignal,
): Promise<FormSummary | FormSummary[] | null> {
	if (selector === undefined) {
		return (await untilAborted(signal, () => page.evaluate(`(${FORM_SUMMARY_SOURCE})(null)`))) as FormSummary[];
	}
	const handle = (await untilAborted(signal, () => page.$(selector))) as ElementHandle | null;
	if (!handle) return null;
	try {
		return await callOnElement<FormSummary>(handle, FORM_SUMMARY_SOURCE, [], label, signal);
	} finally {
		await handle.dispose().catch(() => undefined);
	}
}

/**
 * Page-script helpers for the submitted-value check around a fill: `hostOf` finds the custom element (tag with a
 * hyphen) the control sits in, across shadow roots; `snapshot` reads what the control's form submits (its `FormData`,
 * form-associated custom elements included), the hidden inputs inside the host, and the host's `value`.
 */
const FORM_STATE_HELPERS = `
	const up = node => node.parentElement || (node.parentNode && node.parentNode.host) || null;
	const hostOf = control => {
		for (let node = control; node; node = up(node)) if (node.localName && node.localName.includes("-")) return node;
		return null;
	};
	const formOf = (control, host) => {
		if (control.form && control.form.localName === "form") return control.form;
		for (let node = host || control; node; node = up(node)) if (node.localName === "form") return node;
		return null;
	};
	const asText = value => {
		if (value === null || value === undefined) return "";
		if (typeof value === "string") return value;
		if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
		try {
			return typeof value === "object" ? JSON.stringify(value) : String(value);
		} catch {
			return String(value);
		}
	};
	const hiddenIn = host => {
		const found = Array.from(host.querySelectorAll("input[type=hidden]"));
		if (host.shadowRoot) found.push(...host.shadowRoot.querySelectorAll("input[type=hidden]"));
		return found;
	};
	const snapshot = (control, host) => {
		const form = formOf(control, host);
		const entries = [];
		if (form) {
			try {
				for (const [name, value] of new FormData(form)) entries.push([name, typeof value === "string" ? value : value.name]);
			} catch {}
		}
		const hidden = host ? hiddenIn(host) : [];
		for (const input of hidden) {
			if (!form || input.form !== form) entries.push(["hidden " + (input.name || input.id), input.value]);
		}
		const hasValue = !!host && host !== control && "value" in host;
		if (hasValue) entries.push([host.localName + ".value", asText(host.value)]);
		const watched = hidden.map(input => input.name || input.id || "input[type=hidden]");
		if (hasValue) watched.push(host.localName + ".value");
		if (host && host.constructor && host.constructor.formAssociated === true) watched.push("<" + host.localName + ">'s form value");
		const visible = "value" in control ? asText(control.value) : control.textContent || "";
		return { host: host ? host.localName : null, visible, entries, watched, hasValue, waits: hidden.length > 0 || !!form };
	};
`;

/** What the page submits around a filled control; see {@link FORM_STATE_HELPERS}. */
export interface SubmittedState {
	/** Tag of the custom element the control sits in. */
	host: string | null;
	/** The control's own (visible) value. */
	visible: string;
	entries: [string, string][];
	/** Names of what should follow the control: the host's hidden inputs, its `value`, its form value. */
	watched: string[];
	/** The host exposes a `value` property to set. */
	hasValue: boolean;
	/** Something besides the host's `value` (a hidden input, the form) may re-render after it is set. */
	waits: boolean;
}

const READ_SUBMITTED_STATE = `function (control) {${FORM_STATE_HELPERS}
	return snapshot(control, hostOf(control));
}`;

/**
 * Set the host's `value` from what the control shows: an ISO `yyyy-mm-dd` date for a date picker (a tag naming a date,
 * a `dateAdapter` such as duet's, or an ISO value already there), otherwise the shown text, or `requested` when the page
 * formatted that; dispatch input and change on the host, then wait up to `waitMs` for the submitted values to differ
 * from `beforeKey` as the component re-renders.
 */
const SET_HOST_VALUE = `async function (control, beforeKey, waitMs, requested) {${FORM_STATE_HELPERS}
	const doc = document;
	const host = hostOf(control);
	const shown = ("value" in control ? asText(control.value) : control.textContent || "").trim();
	const ISO = /^\\d{4}-\\d{2}-\\d{2}$/;
	const pad = number => String(number).padStart(2, "0");
	const iso = (year, month, day) => {
		const [y, m, d] = [Number(year), Number(month), Number(day)];
		const date = new Date(Date.UTC(y, m - 1, d));
		return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
			? String(y).padStart(4, "0") + "-" + pad(m) + "-" + pad(d)
			: undefined;
	};
	const toIso = text => {
		if (ISO.test(text)) return iso(...text.split("-"));
		const adapter = host.dateAdapter;
		if (adapter && typeof adapter.parse === "function") {
			try {
				// duet's adapters call createDate(year, month, day) with a one-based month; its ISO one returns a Date.
				const parsed = adapter.parse(text, (year, month, day) => ({ year, month, day }));
				if (parsed instanceof Date && !Number.isNaN(parsed.getTime())) {
					return iso(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
				}
				if (parsed && "year" in parsed) {
					const date = iso(parsed.year, parsed.month, parsed.day);
					if (date) return date;
				}
			} catch {}
		}
		let match = /^(\\d{4})[./-](\\d{1,2})[./-](\\d{1,2})$/.exec(text);
		if (match) return iso(match[1], match[2], match[3]);
		match = /^(\\d{1,2})([./-])(\\d{1,2})\\2(\\d{4})$/.exec(text);
		if (!match) return undefined;
		const [, first, separator, second, year] = match;
		const lang = ((host.closest("[lang]") || doc.documentElement).getAttribute("lang") || navigator.language || "").toLowerCase();
		// Day first unless only a month can come first, or a US slash date.
		const monthFirst = Number(first) <= 12 && (Number(second) > 12 || (separator === "/" && (lang === "en" || lang.startsWith("en-us"))));
		return monthFirst ? iso(year, first, second) : iso(year, second, first);
	};
	const current = asText(host.value);
	const dated =
		/date/i.test(host.localName) ||
		(host.dateAdapter && typeof host.dateAdapter.parse === "function") ||
		ISO.test(current) ||
		hiddenIn(host).some(input => ISO.test(input.value));
	const next = dated ? toIso(shown) : requested ?? shown;
	if (next === undefined) return { set: null, state: snapshot(control, host) };
	host.value = next;
	host.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
	host.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
	// The host's own value reads back at once; its hidden input or form value follows its next render.
	const followed = () => {
		const state = snapshot(control, host);
		const key = JSON.stringify(state.entries.filter(([name]) => name !== host.localName + ".value"));
		const before = JSON.stringify(JSON.parse(beforeKey).filter(([name]) => name !== host.localName + ".value"));
		return { state, done: key !== before };
	};
	let result = followed();
	const deadline = Date.now() + waitMs;
	while (!result.done && result.state.waits && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, 25));
		result = followed();
	}
	return { set: next, state: result.state };
}`;

/** How long a host whose value was set gets to re-render its hidden input or form value. */
const HOST_RENDER_WAIT_MS = 1_000;

/** Read the submitted state around `handle`, the control about to be filled or typed into inside a custom element. */
export function readSubmittedState(
	handle: ElementHandle,
	label: string,
	signal?: AbortSignal,
): Promise<SubmittedState> {
	return callOnElement<SubmittedState>(handle, READ_SUBMITTED_STATE, [], label, signal);
}

const entriesKey = (state: SubmittedState): string => JSON.stringify(state.entries);

/**
 * After a fill or typing inside a custom element: when the control shows a new value but nothing the form submits
 * changed, set the host's `value` the way its own picker would ({@link SET_HOST_VALUE}); when that does not change
 * them either, return a warning naming what stayed behind. Undefined when the submitted values followed, or when
 * nothing ties the control to one. The page may have navigated or replaced the control in answer to the input, which
 * leaves nothing to check. `formatted` is the value when the page formatted it in the control: the host gets it as asked
 * for, without the separators, unless only its case changed. The warning then leaves the value out, and a page error
 * that may quote it: secrets are masked by their exact text, which a formatted copy lacks.
 */
export async function checkSubmittedValues(
	handle: ElementHandle,
	before: SubmittedState,
	label: string,
	signal?: AbortSignal,
	formatted?: FormattedField,
): Promise<string | undefined> {
	const after = await readSubmittedState(handle, label, signal).catch(() => undefined);
	if (!after || after.visible === before.visible || after.watched.length === 0) return undefined;
	const beforeKey = entriesKey(before);
	if (entriesKey(after) !== beforeKey) return undefined;
	let attempt = "";
	if (after.hasValue) {
		try {
			const requested =
				formatted?.shown.toLowerCase() === formatted?.requested.toLowerCase() ? undefined : formatted?.requested;
			const native = await callOnElement<{
				set: string | null;
				state: SubmittedState;
			}>(
				handle,
				SET_HOST_VALUE,
				[{ value: beforeKey }, { value: HOST_RENDER_WAIT_MS }, { value: requested }],
				label,
				signal,
			);
			if (entriesKey(native.state) !== beforeKey) return undefined;
			attempt =
				native.set === null
					? ` Its text is not a date <${after.host}> takes; give the date as yyyy-mm-dd.`
					: ` Setting <${after.host}>.value${formatted ? "" : ` to ${JSON.stringify(native.set)}`} did not change them either.`;
		} catch (error) {
			if (signal?.aborted) throw error;
			const reason = formatted ? "" : ` (${error instanceof Error ? error.message : String(error)})`;
			attempt = ` Setting <${after.host}>.value failed${reason}.`;
		}
	}
	const kept = after.watched.map(name => JSON.stringify(name)).join(", ");
	return (
		`${label}: the field shows the new text, but nothing the form submits changed (unchanged: ${kept} of <${after.host}>).` +
		`${attempt} Set the component's value property and dispatch its change event (tab.evaluate), pick the value` +
		" through the component's own UI, or use tab.select for a native <select>."
	);
}
