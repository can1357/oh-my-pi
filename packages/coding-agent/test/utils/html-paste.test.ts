import { describe, expect, it } from "bun:test";
import { htmlToPaste } from "@oh-my-pi/pi-coding-agent/utils/html-paste";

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
		[
			"a Ghostty selection without breaks between colored runs",
			'<div style="font-family: monospace; white-space: pre;">Done  ' +
				'<div style="display: inline;color: #abcdef;">UI-01</div> from ' +
				'<div style="display: inline;font-weight: bold;">develop</div>.\nNext line<br>Last line</div>',
			["Done  UI-01 from develop.\nNext line\nLast line"],
		],
		[
			"preformatted HTML with block breaks inside inline wrappers",
			'<div style="white-space:pre">first<div style="display:inline"><div>second</div></div>last<br>' +
				'<div style="display:inline"><div>after break</div></div>end</div>',
			["first\nsecond\nlast\nafter break\nend"],
		],
		[
			"mixed HTML with a leading block inside an inline preformatted run",
			'<section>first<div style="display:inline;white-space:pre"><div>second</div></div>last<br>' +
				'<span><div style="display:inline;white-space:pre"><div>after break</div></div></span>end</section>',
			["first\nsecond\nlast\nafter break\nend"],
		],
		[
			"mixed HTML with a whitespace-only inline preformatted run",
			'<section>a<div style="display:inline;white-space:pre">\n\n</div>b</section>',
			["a\n\nb"],
		],
		[
			"mixed HTML with an inline preformatted run and a real preformatted block",
			'<p>Before</p><section>See <div style="display: inline !important; white-space: pre">UI-01</div> next; ' +
				'<div style="display:inline;white-space:pre">UI-02</div>-beta.</section>' +
				'<div style="white-space: pre">Next\nLast</div>',
			["Before\n\nSee UI-01 next; UI-02-beta.\n\nNext\nLast"],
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

	it.each([
		["display:inline;display:block", "first\nsecond\nlast"],
		["display:block!important;display:inline", "first\nsecond\nlast"],
		["display:inline!important;display:block!important", "first\nsecond\nlast"],
		["display:block;display:inline", "firstsecondlast"],
		["display:INLINE ! IMPORTANT;display:block", "firstsecondlast"],
	])("honors display precedence for %s", (style, text) => {
		const html = `<div style="white-space:pre">first<div style="${style}">second</div>last</div>`;
		expect(htmlToPaste(html)).toEqual([text]);
	});
});
