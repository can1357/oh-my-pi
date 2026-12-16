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
			"inline color runs inside a preformatted block between ordinary paragraphs",
			'<p>Before</p><div style="white-space:pre">See <div style="display:inline">UI-01</div> next; ' +
				'<div style="display:inline">UI-02</div>-beta.</div><p>After</p>',
			["Before\n\nSee UI-01 next; UI-02-beta.\n\nAfter"],
		],
		[
			"literal newlines in a whitespace-only inline run",
			'<div style="white-space:pre">a<div style="display:inline">\n\n</div>b</div>',
			["a\n\nb"],
		],
		[
			"explicit block spans, empty lines and closing breaks inside a transparent wrapper",
			'<pre>a<div style="display:contents"><span style="display:block">b<br></span><div></div></div>c</pre>',
			["a\nb\n\nc"],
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
		["display:inline-block", "firstsecondlast"],
		["display:inline flow-root", "firstsecondlast"],
		["display:grid  inline", "firstsecondlast"],
		["display:inline;display:block flex", "first\nsecond\nlast"],
		["display:inline flow !important;display:block", "firstsecondlast"],
		["display:inline bogus", "first\nsecond\nlast"],
		["display:inline flow-root bogus", "first\nsecond\nlast"],
		["display:inline-flex", "firstsecondlast"],
		["display:inline-grid", "firstsecondlast"],
		["display:inline-table", "firstsecondlast"],
		["display:contents", "firstsecondlast"],
		["display:inline;display:inline bogus", "firstsecondlast"],
		["display:inline;display:block", "first\nsecond\nlast"],
		["display:block!important;display:inline", "first\nsecond\nlast"],
		["display:inline!important;display:block!important", "first\nsecond\nlast"],
		["display:block;display:inline", "firstsecondlast"],
		["display:INLINE ! IMPORTANT;display:block", "firstsecondlast"],
		["display:inline;display:revert", "first\nsecond\nlast"],
		["display:inline;display:revert-layer", "first\nsecond\nlast"],
		["display:inline;display:inherit", "first\nsecond\nlast"],
		["display:block;display:initial", "firstsecondlast"],
		["display:block;display:unset", "firstsecondlast"],
		["display:inline!important;display:revert", "firstsecondlast"],
		["display:inline;display:/* override */block", "first\nsecond\nlast"],
		["display:inline;display:block !important /* end */;display:inline", "first\nsecond\nlast"],
		["display:inline;/* ;display:inline!important; */display/**/:block", "first\nsecond\nlast"],
		["display:block;display:in/**/line", "first\nsecond\nlast"],
		["font-family:'/*';display:inline;display:/* note */block", "first\nsecond\nlast"],
		["display:block;--label:';display:inline;'", "first\nsecond\nlast"],
	])("uses the effective line break for %s", (style, text) => {
		const html = `<div style="white-space:pre">first<div style="${style}">second</div>last</div>`;
		expect(htmlToPaste(html)).toEqual([text]);
	});

	it.each([
		[
			'<section style="white-space:pre">first<div style="display:inherit">second</div>last</section>',
			"first\nsecond\nlast",
		],
		['<body style="white-space:pre">a<span style="display:inherit">b</span>c</body>', "a\nb\nc"],
		['<pre>a<section>b<span style="display:inherit">c</span>d</section>e</pre>', "ab\nc\nde"],
		['<pre>a<section style="display:inline">b<div style="display:inherit">c</div></section>d</pre>', "abcd"],
		[
			'<p>x</p><section><span style="white-space:pre;display:inherit">a<span style="display:inherit">b</span>c</span></section>',
			"x\n\na\nb\nc",
		],
		['<pre>first<div style="display:inline;display:revert">second</div>last</pre>', "first\nsecond\nlast"],
		['<pre>first<span style="display:block;display:revert">second</span>last</pre>', "firstsecondlast"],
		['<pre>a<span style="display:inline">b<div style="display:inherit">c</div></span>d</pre>', "abcd"],
		[
			'<pre>a<div style="display:inherit"><div style="display:inherit">b</div></div>' +
				'<span style="display:inline"><div style="display:inherit"><div style="display:inherit">c</div></div></span>d</pre>',
			"a\nb\ncd",
		],
		['<p>x</p><div style="white-space:pre;display:inline">a<div style="display:inherit">b</div>c</div>', "x\n\nabc"],
		[
			'<p>x</p><div style="white-space:pre">a<div style="display:inline;display:inherit">b</div>c</div>',
			"x\n\na\nb\nc",
		],
	])("resolves CSS-wide display keywords in %s", (html, text) => {
		expect(htmlToPaste(html)).toEqual([text]);
	});

	it("resolves deeply nested repeated inherit declarations", () => {
		// Deep enough that resolving each declaration through its ancestors exceeds the test timeout.
		const depth = 16;
		const open = '<div style="display:inherit;display:inherit;display:inherit">'.repeat(depth);
		const html = `<pre>a<span style="display:inline">${open}b${"</div>".repeat(depth)}</span>c</pre>`;
		expect(htmlToPaste(html)).toEqual(["abc"]);
	});
});
