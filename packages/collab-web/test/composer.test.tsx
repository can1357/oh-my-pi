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

it("renders whole-form requests with a cancel action", () => {
	const html = render({
		reqId: 6,
		kind: "form",
		title: "Questions",
		html: '<form><label><input type="radio" name="answer" value="yes">Yes</label><label><input type="radio" name="answer" value="no">No</label></form>',
	});
	for (const label of ["Questions", "Other", "Submit", "Cancel"]) expect(html).toContain(label);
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
