import { describe, expect, it } from "bun:test";
import { htmlToPaste, htmlWithImages } from "@oh-my-pi/pi-coding-agent/utils/html-paste";

const PNG = "iVBORw0KGgo=";

describe("htmlToPaste", () => {
	it.each([
		[
			// What Tern writes for a draft holding `**bold** a_b`, a line break, and an image token.
			"a Tern composer copy as its exact text with the image attached in place",
			`<div style="white-space: pre-wrap">**bold**  a_b &lt;x&gt;<br><img src="data:image/png;base64,${PNG}" alt="🖼 #1"> after</div>`,
			["**bold**  a_b <x>\n", { type: "image" as const, mimeType: "image/png", data: PNG }, " after"],
		],
		[
			"a code editor's copy as its code, indentation and blank lines kept",
			'<meta charset="utf-8"><div style="color: #d4d4d4;white-space: pre;"><div><span>fn main() {</span></div>' +
				"<div><span>    let a_b = 1;</span></div><div><br></div><div><span>}</span></div></div>",
			["fn main() {\n    let a_b = 1;\n\n}"],
		],
		["a lone code block as its code, not a fence", "<pre><code>x = [1, 2]\n  y</code></pre>", ["x = [1, 2]\n  y"]],
		[
			"a web page's styling as Markdown without escaping its text",
			'<html><head><style>p { color: red }</style></head><body><h2>Setup</h2><p>Run <code>bun i</code> with <a href="https://x.dev/a">the docs</a> and *care*.</p>' +
				"<ul><li>one</li><li><strong>two</strong></li></ul><pre><code>ls -la</code></pre><p>end</p></body></html>",
			[
				"## Setup\n\nRun `bun i` with [the docs](https://x.dev/a) and *care*.\n\n- one\n- **two**\n\n```\nls -la\n```\n\nend",
			],
		],
		[
			"Google Docs' normal-weight wrapper without bolding the whole paste",
			'<meta charset="utf-8"><b style="font-weight:normal;" id="docs-internal-guid-1"><p dir="ltr"><span>Plain</span></p><p dir="ltr"><span>text</span></p></b>',
			["Plain\n\ntext"],
		],
		[
			"an image it cannot attach as its alt text, never as a data URL",
			'<p>see <img src="data:image/svg+xml;utf8,<svg/>" alt="diagram"> here</p>',
			["see diagram here"],
		],
		[
			"a blank span's space, dropping a blank style element",
			"<p>Hello<span> </span>world<style> </style>!</p>",
			["Hello world!"],
		],
		["nothing for markup without text or images", "<div> <br> </div>", undefined],
	])("pastes %s", (_name, html, paste) => {
		expect(htmlToPaste(html)).toEqual(paste);
	});
});

describe("htmlWithImages", () => {
	const image = { type: "image", mimeType: "image/png", data: PNG } as const;

	it("pastes back as the sent text with each image attached where its marker stood", () => {
		const text = "look <here> & [Image #1, 2x2]\nthen [Image #2] attachment://2 and [Image #3]";
		const second = { type: "image", mimeType: "image/jpeg", data: "/9j/" } as const;
		expect(htmlToPaste(htmlWithImages(text, [image, second])!)).toEqual([
			"look <here> & ",
			image,
			"\nthen ",
			second,
			" and [Image #3]",
		]);
	});

	it("leaves the text alone when no marker names an image HTML can carry", () => {
		expect(htmlWithImages("plain [Image #1]", [])).toBeUndefined();
		expect(htmlWithImages("see [Video #1]", [image])).toBeUndefined();
		expect(
			htmlWithImages("see [Image #1]", [{ type: "image", mimeType: "image/tiff", data: "SUkq" }]),
		).toBeUndefined();
	});
});
