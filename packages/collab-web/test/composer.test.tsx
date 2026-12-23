import { expect, it } from "bun:test";
import type { KeyboardEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Composer, type ComposerProps, shouldSubmitOnEnter } from "../src/components/shell/Composer";
import { guestClient } from "./helpers/Ucollabweb1";

function render(uiRequest: ComposerProps["uiRequest"]): string {
	return renderToStaticMarkup(
		<Composer
			client={guestClient()}
			phase="live"
			readOnly={false}
			uiRequest={uiRequest}
			working
			queuedMessageCount={0}
		/>,
	);
}

it("offers host choices and their descriptions to mobile guests", () => {
	const html = render({
		reqId: 1,
		kind: "select",
		title: "Continue?",
		options: ["Yes", { label: "No", description: "Stop here" }],
	});
	for (const label of ["Continue?", "Yes", "Stop here"]) expect(html).toContain(label);
	expect(html).not.toContain("sh-ask-context");
});

it("draws the ask form's context above the question when the host mirrors its HTML", () => {
	const html = render({
		reqId: 6,
		kind: "select",
		title: "Which database?",
		options: ["SQLite", "Postgres"],
		formHtml: `<form>
			<p>Deployed and checked the <strong>staging</strong> box.</p>
			<pre>SELECT 1</pre>
			<table><tr><th>Plan</th><th>Cost</th></tr><tr><td>basic</td><td>1 day</td></tr></table>
			<img src="https://example.com/shot.png" alt="Staging shot">
			<img src="file:///etc/passwd" alt="Local secret">
			<p>Which database?</p>
			<label><input type="radio" name="db" value="sqlite"> SQLite</label>
			<label><input type="radio" name="db" value="postgres"> Postgres</label>
		</form>`,
		questionBlock: 5,
	});
	const contextAt = html.indexOf('class="sh-ask-context"');
	const titleAt = html.indexOf('class="sh-ask-title"');
	expect(contextAt).toBeGreaterThan(-1);
	expect(contextAt).toBeLessThan(titleAt);
	expect(html).toContain("Deployed and checked the <strong>staging</strong> box.");
	expect(html).toContain('<pre class="sh-ask-context-pre"><code>SELECT 1</code></pre>');
	expect(html).toContain("<th>Plan</th>");
	expect(html).toContain("<td>1 day</td>");
	expect(html).toContain('src="https://example.com/shot.png"');
	expect(html).not.toContain("passwd");
	expect(html.match(/>Which database\?</g) ?? []).toHaveLength(1);
	expect(html).not.toContain("<input");
});

it("draws the ask form's context above an editor question too", () => {
	const html = render({
		reqId: 7,
		kind: "editor",
		title: "Workers",
		prefill: "3",
		formHtml: `<form>
			<p>Each worker needs one core.</p>
			<label>Workers <input type="number" name="workers" value="3"></label>
		</form>`,
	});
	expect(html.indexOf("Each worker needs one core.")).toBeGreaterThan(-1);
	expect(html.indexOf("Each worker needs one core.")).toBeLessThan(html.indexOf('class="sh-ask-title"'));
});

it("draws the deck card's blocks by name and sanitizes them like sections", () => {
	const html = render({
		reqId: 8,
		kind: "select",
		title: "Ship the fix?",
		options: ["Ship", "Hold", "Skip"],
		formHtml: `<form><booldeck yes="Ship" no="Hold">
			<card name="fix"><p>Ship the fix?</p><pre>+ fixed()</pre>
				<img src="https://example.com/fix.png" alt="Fix">
				<img src="file:///etc/passwd" alt="Local secret">
			</card>
			<card name="docs"><p>Ship the docs?</p><pre>+ documented()</pre></card>
		</booldeck></form>`,
		cardName: "fix",
		questionBlock: 0,
	});
	expect(html.indexOf('class="sh-ask-context"')).toBeGreaterThan(-1);
	expect(html).toContain('<pre class="sh-ask-context-pre"><code>+ fixed()</code></pre>');
	expect(html).toContain('src="https://example.com/fix.png"');
	expect(html).not.toContain("passwd");
	expect(html.match(/>Ship the fix\?</g) ?? []).toHaveLength(1);
	expect(html).not.toContain("Ship the docs?");
	expect(html).not.toContain("documented()");
});

it("picks deck card blocks by cardName when cards share an opening question", () => {
	const formHtml = `<form><booldeck yes="Ship" no="Hold">
		<card name="first"><p>Apply this change?</p><pre>+ first()</pre></card>
		<card name="second"><p>Apply this change?</p><pre>+ second()</pre></card>
	</booldeck></form>`;
	const first = render({
		reqId: 11,
		kind: "select",
		title: "Apply this change?",
		options: ["Ship", "Hold", "Skip"],
		formHtml,
		cardName: "first",
		questionBlock: 0,
	});
	expect(first).toContain('<pre class="sh-ask-context-pre"><code>+ first()</code></pre>');
	expect(first).not.toContain("+ second()");
	expect(first.match(/>Apply this change\?</g) ?? []).toHaveLength(1);
	const second = render({
		reqId: 12,
		kind: "select",
		title: "Apply this change?",
		options: ["Ship", "Hold", "Skip"],
		formHtml,
		cardName: "second",
		questionBlock: 0,
	});
	expect(second).toContain('<pre class="sh-ask-context-pre"><code>+ second()</code></pre>');
	expect(second).not.toContain("+ first()");
});

it("keeps a fieldset legend in the context when it is not the question title", () => {
	const html = render({
		reqId: 9,
		kind: "editor",
		title: "Workers",
		prefill: "3",
		formHtml: `<form><fieldset>
			<legend>Production settings</legend>
			<label>Workers <input type="number" name="workers" value="3"></label>
		</fieldset></form>`,
	});
	expect(html).toContain('<h4 class="sh-ask-context-heading">Production settings</h4>');
	expect(html.match(/>Workers</g) ?? []).toHaveLength(1);
});

it("omits a fieldset legend that already titles the question", () => {
	const html = render({
		reqId: 10,
		kind: "select",
		title: "Database",
		options: ["SQLite", "Postgres"],
		formHtml: `<form><fieldset>
			<legend>Database</legend>
			<label><input type="radio" name="db" value="sqlite"> SQLite</label>
			<label><input type="radio" name="db" value="postgres"> Postgres</label>
		</fieldset></form>`,
		questionBlock: 0,
	});
	expect(html.match(/>Database</g) ?? []).toHaveLength(1);
	expect(html).not.toContain("sh-ask-context");
});

it("shows a caption-derived question once on a validation retry that retitles the request", () => {
	const html = render({
		reqId: 13,
		kind: "editor",
		title: "How many workers? (must be at least 1)",
		prefill: "0",
		formHtml: `<form>
			<p>Each worker needs one core.</p>
			<p>How many workers?</p>
			<input type="number" name="workers" value="3" min="1">
		</form>`,
		questionBlock: 1,
	});
	expect(html).toContain("Each worker needs one core.");
	expect(html.match(/How many workers\?/g) ?? []).toHaveLength(1);
});

it("hides only the block the question came from when two sections open with the same sentence", () => {
	const html = render({
		reqId: 14,
		kind: "select",
		title: "Pick one.",
		options: ["B1", "B2"],
		formHtml: `<form>
			<fieldset><legend>Setup</legend><p>Pick one.</p>
				<label><input type="radio" name="a" value="a1"> A1</label>
			</fieldset>
			<fieldset><legend>Teardown</legend><p>Pick one.</p>
				<label><input type="radio" name="b" value="b1"> B1</label>
				<label><input type="radio" name="b" value="b2"> B2</label>
			</fieldset>
		</form>`,
		questionBlock: 3,
	});
	// Context blocks: Setup 0, its text 1, Teardown 2, its text 3 (the source).
	expect(html).toContain('<p class="sh-ask-context-text">Pick one.</p>');
	expect(html.match(/Pick one\./g) ?? []).toHaveLength(2);
	expect(html).toContain("Setup");
	expect(html).toContain("Teardown");
});

it("draws every text block of a request that names no source block", () => {
	const html = render({
		reqId: 15,
		kind: "editor",
		title: "Workers",
		formHtml: `<form><p>Workers</p><label>Workers <input type="number" name="workers"></label></form>`,
	});
	expect(html).toContain('<p class="sh-ask-context-text">Workers</p>');
});

/** Each option row's marker, in order ("" for a row without one). */
function markers(html: string): string[] {
	return [...html.matchAll(/<span class="sh-ask-option-marker">([^<]*)<\/span>/g)].map(match => match[1]!);
}

it("fills the radio row the host preselected, as the terminal does", () => {
	const html = render({
		reqId: 3,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "C"],
		initialIndex: 1,
		selectionMarker: "radio",
	});
	expect(markers(html)).toEqual(["○", "◉", "○"]);
	expect(html.match(/sh-ask-option-checked/g)?.length).toBe(1);
});

it("leaves action rows after markableCount without a marker", () => {
	const radio = render({
		reqId: 4,
		kind: "select",
		title: "Pick one",
		options: ["A", "B", "Other (type your own)", "Discuss in chat"],
		initialIndex: 0,
		selectionMarker: "radio",
		markableCount: 2,
	});
	expect(markers(radio)).toEqual(["◉", "○", "", ""]);
	const checkbox = render({
		reqId: 5,
		kind: "select",
		title: "Pick some",
		options: ["A", "B", "Next"],
		selectionMarker: "checkbox",
		checkedIndices: [1],
		markableCount: 2,
	});
	expect(markers(checkbox)).toEqual(["☐", "☑", ""]);
});

it("preserves a whitespace-only host editor draft and keeps submit enabled", () => {
	const html = render({ reqId: 2, kind: "editor", title: "Other", prefill: "   " });
	expect(html).toContain("Other");
	expect(html).toContain(">   </textarea>");
	expect(html).toContain("Submit");
	let enabled = false;
	new HTMLRewriter()
		.on('button[title="submit response"]:not([disabled])', {
			element() {
				enabled = true;
			},
		})
		.transform(html);
	expect(enabled).toBe(true);
});

it.each([
	["Enter", false, false, false, true],
	["Enter", true, false, false, false],
	["Enter", false, true, false, false],
	["Enter", false, false, true, false],
	["a", false, false, false, false],
])("submits %s with Shift=%s, native IME=%s, WebKit IME=%s: %s", (key, shiftKey, isComposing, webkit, submit) => {
	const event = { key, shiftKey, nativeEvent: { isComposing } } as KeyboardEvent<HTMLTextAreaElement>;
	expect(shouldSubmitOnEnter(event, webkit)).toBe(submit);
});
