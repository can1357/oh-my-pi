import { describe, expect, it } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { htmlToPaste, withoutBlankImages } from "@oh-my-pi/pi-coding-agent/utils/html-paste";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";

const PNG = "iVBORw0KGgo=";
/** A page's stand-in for an image it has not loaded: one flat grey as lossy WebP, a few levels uneven once decoded. */
const GREY_WEBP = await new Bun.Image(
	encodeRawPng(
		new Uint8Array(121 * 81 * 3).map((_, i) => (i % 3 === 2 ? 72 : 60)),
		121,
		81,
		3,
	),
)
	.webp({ quality: 75 })
	.toBase64();
/** The 1×1 transparent GIF lazy-loading pages show until a picture loads. */
const SPACER_GIF = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
/** 2×1, black then white. */
const TWO_COLOR_PNG = encodeRawPng(new Uint8Array([0, 0, 0, 255, 255, 255]), 2, 1, 3).toString("base64");
/** 4×4 grey at level 128 crossed by a line at 136: faint, but drawn. */
const FAINT_PNG = encodeRawPng(
	new Uint8Array(4 * 4 * 3).map((_, i) => (i >= 24 && i < 36 ? 136 : 128)),
	4,
	4,
	3,
).toString("base64");
/** A 1×1 GIF of two frames, black then white: its decoded first frame alone is one colour. */
const BLINK_GIF = Buffer.concat([
	Buffer.from("GIF89a"),
	Buffer.from([1, 0, 1, 0, 0x80, 0, 0]), // 1×1 with a two-colour palette:
	Buffer.from([0, 0, 0, 255, 255, 255]), // black, white
	// One frame per pixel value: its descriptor, then the LZW codes clear, pixel, end.
	...[0, 1].map(pixel => Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44 | (pixel << 3), 1, 0])),
	Buffer.from([0x3b]),
]).toString("base64");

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
		[
			"a Qt app's copy without the line breaks of its HTML wrapper",
			'<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.0//EN" "http://www.w3.org/TR/REC-html40/strict.dtd">\n' +
				'<html><head><meta name="qrichtext" content="1" /><style type="text/css">\np, li { white-space: pre-wrap; }\n</style></head><body>\n' +
				'<p style=" margin-top:0px;"><!--StartFragment-->first line</p>\n<p style=" margin-top:0px;">second<!--EndFragment--></p></body></html>',
			["first line\n\nsecond"],
		],
		[
			"code beside prose with its space-first mixed indentation",
			'<span style="white-space: pre">  \tcode()</span><p>note</p>',
			["  \tcode()\n\nnote"],
		],
		[
			"code beside prose with tab-first mixed indentation",
			'<span style="white-space: pre">\t  code()</span><p>note</p>',
			["\t  code()\n\nnote"],
		],
		["a copied word's leading space", '<meta charset="utf-8"><span> world</span>', [" world"]],
		["nothing for markup without text or images", "<div> <br> </div>", undefined],
	])("pastes %s", (_name, html, paste) => {
		expect(htmlToPaste(html)).toEqual(paste);
	});
});

describe("withoutBlankImages", () => {
	const image = (mimeType: string, data: string): ImageContent => ({ type: "image", mimeType, data });

	it.each([
		["a lossy grey placeholder", image("image/webp", GREY_WEBP), false],
		["a transparent spacer", image("image/gif", SPACER_GIF), false],
		["a two-colour picture", image("image/png", TWO_COLOR_PNG), true],
		["a faint line on grey", image("image/png", FAINT_PNG), true],
		["an animation whose first frame is one colour", image("image/gif", BLINK_GIF), true],
	])("%s: kept %p", async (_name, picture, kept) => {
		expect(await withoutBlankImages(["before\n", picture, "\nafter"])).toEqual(
			kept ? { parts: ["before\n", picture, "\nafter"], blank: 0 } : { parts: ["before\n\nafter"], blank: 1 },
		);
	});

	it("drops only the line breaks a leading placeholder leaves, keeping the indent after them", async () => {
		expect(await withoutBlankImages([image("image/webp", GREY_WEBP), "\n\n    indented()\n  next"])).toEqual({
			parts: ["    indented()\n  next"],
			blank: 1,
		});
	});
});
