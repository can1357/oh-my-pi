import { describe, expect, it } from "bun:test";
import * as prompt from "@oh-my-pi/pi-utils/prompt";

const FULL = { renderPhase: "pre-render", replaceAsciiSymbols: true, normalizeRfc2119: true } as const;

describe("format: ascii symbol replacement", () => {
	it("replaces all seven symbols in one line", () => {
		expect(prompt.format("a -> b <- c <-> d != e <= f >= g ... h", FULL)).toBe("a → b ← c ↔ d ≠ e ≤ f ≥ g … h");
	});

	it("prioritizes <-> over -> and <- on overlapping input", () => {
		// `<=->` must resolve as `<=` + `->`, and `<->` must win over its halves.
		expect(prompt.format("<=-> <-> ->= <-- -->x", FULL)).toBe("≤→ ↔ →= ←- -→x");
	});

	it("consumes ellipsis runs greedily in threes", () => {
		expect(prompt.format("....... ..", FULL)).toBe("……. ..");
		expect(prompt.format("......", FULL)).toBe("……");
		expect(prompt.format("....", FULL)).toBe("….");
	});

	it("skips replacements inside html comments, including multi-line state", () => {
		expect(prompt.format("<!-- a -> b --> c -> d", FULL)).toBe("<!-- a -> b --> c → d");
		expect(prompt.format("<!--\nA -> B\n-->\nC -> D", FULL)).toBe("<!--\nA -> B\n-->\nC → D");
	});

	it("replaces symbols on a line containing --> but no opener", () => {
		expect(prompt.format("x --> y != z", FULL)).toBe("x -→ y ≠ z");
	});

	it("leaves code fences untouched", () => {
		const input = "```\na -> b\n```";
		expect(prompt.format(input, FULL)).toBe(input);
	});
});

describe("format: rfc 2119 normalization", () => {
	it("strips bold and aliases MUST NOT / SHOULD NOT outside inline code", () => {
		expect(prompt.format("You **MUST** act. You **MUST NOT** stall. SHOULD NOT applies.", FULL)).toBe(
			"You MUST act. You NEVER stall. AVOID applies.",
		);
	});

	it("preserves keywords inside inline code spans", () => {
		expect(prompt.format("alias `MUST NOT` means MUST NOT", FULL)).toBe("alias `MUST NOT` means NEVER");
	});

	it("leaves non-keyword bold alone", () => {
		expect(prompt.format("**bold** stays **bold**", FULL)).toBe("**bold** stays **bold**");
	});
});

describe("format: structure", () => {
	it("compacts table rows and separators, preserving indent and alignment", () => {
		expect(prompt.format("| a | b |\n|:--- | --:|\n| c | d |")).toBe("|a|b|\n|:---|---:|\n|c|d|");
		expect(prompt.format("  | a | b |")).toBe("  |a|b|");
	});

	it("collapses runs of 2+ blank lines and trims boundary blanks", () => {
		expect(prompt.format("\n\na\n\n\nb\n \n\t\nc\n\n")).toBe("a\nb\nc");
		expect(prompt.format("a\n\nb")).toBe("a\n\nb");
	});

	it("drops a single blank line before a closing xml tag", () => {
		expect(prompt.format("<tag>\nbody\n\n</tag>")).toBe("<tag>\nbody\n</tag>");
	});

	it("does not treat self-closing or attribute-laden non-tags as block tags", () => {
		// `<a b> c>` is not an opening tag (inner `>`); blank before `</a>` still pops.
		expect(prompt.format('<a attr="x">\nbody\n\n</a>')).toBe('<a attr="x">\nbody\n</a>');
		expect(prompt.format("<self/>\nx")).toBe("<self/>\nx");
	});

	it("compacts prompt lead-ins to lists and fenced examples without changing example content", () => {
		const input =
			"Rules:\n\n- one\n- two\n\nSteps:\n\n1. first\n\nOutput:\n\n```\na:\n\n- b\n```\n\nAnother paragraph.";
		expect(prompt.format(input, { renderPhase: "pre-render" })).toBe(
			"Rules:\n- one\n- two\n\nSteps:\n1. first\n\nOutput:\n```\na:\n\n- b\n```\n\nAnother paragraph.",
		);
		expect(prompt.render(input)).toBe(input);
	});

	it("keeps separators that do not introduce an adjacent list or fenced example", () => {
		const input = "A paragraph.\n\n- item\n\nNote:\n\nSeparate prose.\n\nNumbering:\n\n2. continued";
		expect(prompt.format(input, { renderPhase: "pre-render" })).toBe(input);
	});

	it("keeps blank handling inside code fences verbatim", () => {
		const input = "```\na\n\n\n\nb\n```";
		expect(prompt.format(input)).toBe(input);
	});

	it("does not normalize comparison operators or a pipe inside template syntax", () => {
		const source = '{% if a != b and a <= 3 %}\n|{{ x | default("...") }}|value|\n{% endif %}';
		expect(prompt.format(source, { renderPhase: "pre-render", replaceAsciiSymbols: true })).toBe(source);
	});

	it("keeps the blank line before a closing statement, which separates loop items", () => {
		const input = "{% for x in xs %}\n- {{ x }}\n\n{% endfor %}";
		expect(prompt.format(input, { renderPhase: "pre-render" })).toBe(input);
	});
});

describe("render", () => {
	it("leaves interpolated values unformatted while the format filter normalizes one", () => {
		const table = "| a  |  b |\n\n\n\nend   ";
		expect(prompt.render("{{ table }}", { table })).toBe(table);
		expect(prompt.render("{{ table | format }}", { table })).toBe("|a|b|\nend");
	});
});

describe("prompt documents", () => {
	it("places authored headings relative to an anchor, preserving value text and tracked ranges", () => {
		const items = [{ name: "first" }, { name: "second" }];
		const child = prompt.fragment(
			"# Child\n{{ payload }}\n{% for item in items %}\n- {{ item.name }}\n{% endfor %}\n## Detail",
			{ payload: "# Untrusted\n\n\nKeep this hard break.  ", items },
		);
		const document = prompt.doc("# Host\n\n{% block body %}default{% endblock %}\n\n# After");
		const body = document.block("body");
		body.prepend("before");
		body.replace(child);
		body.append(prompt.fragment("# Sibling"), { level: 1 });
		const rendered = prompt.renderDocumentTracked(document, items);
		expect(rendered.text).toBe(
			"# Host\n\nbefore\n\n## Child\n# Untrusted\n\n\nKeep this hard break.  \n- first\n- second\n### Detail\n\n# Sibling\n\n# After",
		);
		expect(rendered.ranges.map(ranges => ranges.map(range => rendered.text.slice(range.start, range.end)))).toEqual([
			["- first"],
			["- second"],
		]);
	});

	it("leaves an unfilled slot invisible and preserves the order of contributions", () => {
		const source = "# Host\n{% slot body %}\n# After";
		expect(prompt.render(source)).toBe("# Host\n# After");

		const document = prompt.doc(source);
		const slot = document.block("body");
		slot.prepend("before");
		slot.replace(prompt.fragment("# Child"));
		slot.append("after");
		expect(document.render()).toBe("# Host\nbefore\n\n## Child\n\nafter\n\n# After");
	});

	it("re-levels headings on lines closed by loop separators", () => {
		const source = '{% for title in titles sep "\\n\\n" %}\n# {{ title }}\n{% endfor %}';
		const document = prompt.doc("# Host\n{% slot body %}");
		document.block("body").append(prompt.fragment(source, { titles: ["First", "Second"] }));
		expect(document.render()).toBe("# Host\n\n## First\n\n## Second");
	});

	it("does not retain anchor edits between documents sharing the same template", () => {
		const source = "{% block body %}default{% endblock %}";
		const document = prompt.doc(source);
		document.block("body").replace("changed");
		expect(document.render()).toBe("changed");
		const second = prompt.doc(source);
		second.block("body").append("added");
		expect(second.render()).toBe("default\n\nadded");
		expect(prompt.doc(source).render()).toBe("default");
		expect(() => document.block("typo")).toThrow("Unknown prompt block: typo");
	});
});

describe("renderTracked", () => {
	const template = "<list>\n{% for item in items %}\n\n<i>\n{{ item.body }}\n</i>\n{% endfor %}\n</list>";
	const texts = (result: prompt.TrackedRender) =>
		result.ranges.map(ranges => ranges.map(({ start, end }) => result.text.slice(start, end)));

	it("matches render and reports each tracked iteration without its blank edge lines", () => {
		const items = [{ body: "one   " }, { body: "\n\n\ntwo" }];
		const result = prompt.renderTracked(template, { items }, items);
		expect(result.text).toBe(prompt.render(template, { items }));
		expect(texts(result)).toEqual([["<i>\none   \n</i>"], ["<i>\ntwo\n</i>"]]);
	});

	it("reports the outer iteration only when tracked items nest", () => {
		const file = { path: "a.ts" };
		const group = { name: "src", files: [file] };
		const nested =
			"{% for g in groups %}\n# {{ g.name }}\n{% for f in g.files %}\n- {{ f.path }}\n{% endfor %}\n{% endfor %}";
		const result = prompt.renderTracked(nested, { groups: [group] }, [group, file]);
		expect(texts(result)).toEqual([["# src\n- a.ts"], []]);
	});

	it("keeps opaque multiline content and attributes each line-separated iteration without its separator", () => {
		const items = [{ body: "a  \n\n\nstill a" }, { body: "b" }];
		const source = '{% for item in items sep "\\n\\n" %}\n{{ item.body }}\n{% endfor %}';
		const result = prompt.renderTracked(source, { items }, items);
		expect(result.text).toBe("a  \n\n\nstill a\n\nb");
		expect(texts(result)).toEqual([["a  \n\n\nstill a"], ["b"]]);
	});

	it("reports nothing for an iteration that shares its line with other text", () => {
		const items = [{ body: "a" }];
		const inline = "before {% for item in items %}{{ item.body }}{% endfor %}\nafter";
		expect(prompt.renderTracked(inline, { items }, items)).toEqual({ text: "before a\nafter", ranges: [[]] });

		const joined = '{% for item in items sep "/" %}\n{{ item.body }}\n{% endfor %}';
		const pair = [...items, { body: "b" }];
		expect(prompt.renderTracked(joined, { items: pair }, pair)).toEqual({ text: "a/b", ranges: [[], []] });
	});

	it("reports each standalone interpolation of a tracked string, never a literal or an inline one", () => {
		const docs = "CATALOG";
		const source = "CATALOG\n\n{{ docs }}\n\nmid\n\n{{ docs }}\ninline {{ docs }}";
		const result = prompt.renderTracked(source, { docs }, [docs]);
		expect(result.text).toBe(prompt.render(source, { docs }));
		expect(result.ranges).toEqual([
			[
				{ start: 9, end: 16 },
				{ start: 23, end: 30 },
			],
		]);

		const multiline = "one\ntwo";
		const indented = prompt.renderTracked("<list>\n  {{ multiline }}\n</list>", { multiline }, [multiline]);
		expect(texts(indented)).toEqual([["  one\n  two"]]);
	});

	it("closes a code fence the text leaves open, with the opening marker", () => {
		expect(prompt.closeCodeFence("~~~ts\ncode")).toBe("~~~ts\ncode\n~~~");
		expect(prompt.closeCodeFence("```\nclosed\n```\n")).toBe("```\nclosed\n```\n");
		expect(prompt.closeCodeFence("  ```\nindented open\n")).toBe("  ```\nindented open\n```");
	});
});
