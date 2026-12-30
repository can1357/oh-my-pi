import { describe, expect, it } from "bun:test";
import { parseEmbed } from "../../../../src/ui/transcript/figures/embed";
import { figureSegments } from "../../../../src/ui/transcript/figures/figure-markdown";

const options = { charts: false, showImages: true, renderSvg: true, renderEmbeds: true };

describe("figureSegments: Markdown images in a reply", () => {
	it("lifts a standalone Markdown image into an embed figure, as an <img> tag is lifted", () => {
		const segments = figureSegments("Look at what I made:\n\n![test](/tmp/rexdemo/test.png)\n", options);
		expect(segments).toEqual([
			{ kind: "md", text: "Look at what I made:" },
			{ kind: "embed", html: '<img src="/tmp/rexdemo/test.png" alt="test">' },
		]);
	});

	it("reads a Markdown image's entities as an img tag's, once", () => {
		const lifted = figureSegments("![Salt &amp; pepper](?a=1&amp;b=2)\n", options);
		const tag = figureSegments('<img src="?a=1&amp;b=2" alt="Salt &amp; pepper">\n', options);
		const embed = (segments: typeof lifted) => {
			const first = segments[0];
			return first?.kind === "embed" ? parseEmbed(first.html) : undefined;
		};
		expect(embed(lifted)).toEqual({ kind: "img", src: "?a=1&b=2", label: "Salt & pepper" });
		expect(embed(lifted)).toEqual(embed(tag));
	});

	it("keeps an image inside a sentence as prose", () => {
		const segments = figureSegments("See ![test](/tmp/rexdemo/test.png) here\n", options);
		expect(segments).toEqual([{ kind: "md", text: "See ![test](/tmp/rexdemo/test.png) here" }]);
	});

	it("keeps an image inside a code block as code", () => {
		const text = "```md\n![test](/tmp/rexdemo/test.png)\n```\n";
		expect(figureSegments(text, options).map(segment => segment.kind)).toEqual(["md"]);
	});

	it("leaves a Markdown image as prose when embeds are off", () => {
		const segments = figureSegments("![test](/tmp/rexdemo/test.png)\n", { ...options, renderEmbeds: false });
		expect(segments.map(segment => segment.kind)).toEqual(["md"]);
	});
});
