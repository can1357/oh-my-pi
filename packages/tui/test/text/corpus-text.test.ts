import { describe, expect, it } from "bun:test";
import { hasCorpus, loadCase } from "@oh-my-pi/pi-tui/testing/corpus";
import { padTo, replaceTabs, spaces, truncate, wrap } from "@oh-my-pi/pi-tui/text/width";

type TextInputs = { text: string; paddingX?: number; paddingY?: number };
const ACCENT = "\x1b[38;2;254;188;56m";

/** The text the capture styled with theme helpers (its `inputs.text` describes the call). */
const STYLED: Readonly<Record<string, string>> = {
	"ansi-styled-wraps": `${ACCENT}accent words that span\x1b[39m a wrap \x1b[1mbold tail\x1b[22m plain`,
	"ansi-styled-truncated": `${ACCENT}The quick brown fox jumps over the lazy dog while the build pipeline compiles every package and reports progress line by line.\x1b[39m`,
};

describe.skipIf(!hasCorpus("primitives"))("corpus text rows", () => {
	for (const [screen, names] of [
		[
			"text",
			[
				"long-wraps",
				"long-wraps-padded",
				"unbreakable-long-word",
				"tabs-and-newlines",
				"unicode-wide-chars",
				"ansi-styled-wraps",
				"short-default-padding",
				"short-no-padding",
				"whitespace-only",
				"empty",
			],
		],
		[
			"truncated-text",
			[
				"long-truncated",
				"unicode-wide-truncated",
				"tabs",
				"ansi-styled-truncated",
				"short-fits",
				"multiline-keeps-first-line",
				"padded",
				"empty",
			],
		],
	] as const) {
		it.each(names)(`${screen}/%s`, async name => {
			const fixture = await loadCase(`primitives/${screen}/${name}.dark`);
			const { text: raw, paddingX: px = 0, paddingY: py = 0 } = fixture.inputs as TextInputs;
			const text = STYLED[name] ?? raw;
			for (const width of fixture.widths) {
				const inner = width - 2 * px;
				const content =
					screen === "truncated-text"
						? [truncate(text.split("\n")[0]!, inner)]
						: text.trim() === ""
							? []
							: wrap(replaceTabs(text), inner);
				const rows =
					screen === "truncated-text" && px === 0 ? content : content.map(line => padTo(spaces(px) + line, width));
				const blank = Array<string>(rows.length ? py : 0).fill(spaces(width));
				expect<readonly string[]>([...blank, ...rows, ...blank]).toEqual(fixture.stages[0]!.rows[String(width)]!);
			}
		});
	}
});
