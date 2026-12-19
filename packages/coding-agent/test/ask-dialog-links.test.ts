import { describe, expect, it } from "bun:test";
import { inlineCodeSpans } from "@oh-my-pi/pi-coding-agent/ui/overlays/panels/ask-dialog";

describe("ask option spans", () => {
	it("links bare URLs and Markdown links, leaving trailing punctuation and inline code as they were", () => {
		expect(inlineCodeSpans("See https://example.com/drafts/v1. Or [v2](https://example.com/v2) vs `https://x.y`")).toEqual(
			[
				{ t: "See " },
				{ s: "link", t: "https://example.com/drafts/v1", href: "https://example.com/drafts/v1" },
				{ t: ". Or " },
				{ s: "link", t: "v2", href: "https://example.com/v2" },
				{ t: " vs " },
				{ s: "code", t: "https://x.y" },
			],
		);
	});
});
