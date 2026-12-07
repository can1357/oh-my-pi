import { describe, expect, it } from "bun:test";
import { compile, TemplateError } from "@oh-my-pi/pi-utils/template";

const render = (source: string, params: Record<string, unknown> = {}): string => compile(source).render(params).text;

describe("language", () => {
	it("scopes loop variables lexically and exposes loop state", () => {
		const source =
			'{% for f in files %}{{ loop.index }}/{{ loop.length }} {{ f.name }} in {{ dir }}{{ ", " if not loop.last }}{% endfor %}';
		expect(render(source, { files: [{ name: "a" }, { name: "b" }], dir: "src" })).toBe("1/2 a in src, 2/2 b in src");
	});

	it("filters a loop before counting it and renders else when nothing is left", () => {
		const source = "{% for t in tools if t.on %}{{ loop.index }}:{{ t.name }} {% else %}none{% endfor %}";
		const tools = [
			{ name: "a", on: false },
			{ name: "b", on: true },
			{ name: "c", on: true },
		];
		expect(render(source, { tools })).toBe("1:b 2:c");
		expect(render(source, { tools: [tools[0]] })).toBe("none");
	});

	it("puts a separator between filtered iterations, not around them or the else arm", () => {
		const source =
			'[{% for delimiter in items if delimiter != "skip" sep delimiter %}{{ delimiter }}{% else %}none{% endfor %}]';
		const delimiter = "/";
		expect(render(source, { items: ["skip", "a", "skip", "b", "skip"], delimiter })).toBe("[a/b]");
		expect(render(source, { items: ["skip", "a"] })).toBe("[a]");
		expect(render(source, { items: ["skip"] })).toBe("[none]");
	});

	it("reports an invalid separator at its source line", () => {
		const source = "Heading\n{% for item in items sep false %}{{ item }}{% endfor %}";
		expect(() => render(source, { items: ["a", "b"] })).toThrow(/separator.*string.*line 2/is);
	});

	it("iterates object entries with two loop names", () => {
		expect(render("{% for key, value in env %}{{ key }}={{ value }};{% endfor %}", { env: { a: 1, b: 2 } })).toBe(
			"a=1;b=2;",
		);
	});

	it("treats empty arrays, empty strings and zero as false and objects as true", () => {
		const source = "{% for v in values %}{{ 'T' if v else 'F' }}{% endfor %}";
		expect(render(source, { values: [[], "", 0, {}, [0], "x"] })).toBe("FFFTTT");
	});

	it("picks the first matching branch of an if / elif chain", () => {
		const source = "{% if n == 1 %}one{% elif n > 1 %}many{% else %}none{% endif %}";
		expect([1, 5, 0].map(n => render(source, { n }))).toEqual(["one", "many", "none"]);
	});

	it("compares strictly and tests membership across arrays, sets, object keys and substrings", () => {
		expect(render("{{ 'y' if n == '1' else 'n' }}{{ 'y' if n == 1 else 'n' }}", { n: 1 })).toBe("ny");
		const source =
			"{{ 'a' if 'read' in arr }}{{ 's' if 'read' in set }}{{ 'o' if 'read' in obj }}{{ 't' if 'ea' in text }}{{ 'x' if 'x' not in arr }}{{ 'm' if 'x' in missing }}";
		const params = { arr: ["read"], set: new Set(["read"]), obj: { read: 1 }, text: "read" };
		expect(render(source, params)).toBe("asotx");
	});

	it("binds filters tighter than operators and concatenation looser than arithmetic", () => {
		expect(render("{{ 1 + xs | length }} {{ 'a' ~ n + 1 }}", { xs: [1, 2], n: 2 })).toBe("3 a3");
	});

	it("joins, pluralizes, wraps, serializes and defaults through filters", () => {
		const source =
			"{{ xs | join(' / ') }}|{{ xs | join }}|{{ 1 | plural('item', 'items') }}|{{ 3 | plural('item', 'items') }}|{{ s | wrap('(', ')') }}{{ empty | wrap('(', ')') }}|{{ obj | tojson }}|{{ missing | default('fallback') }}";
		expect(render(source, { xs: ["a", "b"], s: "x", empty: "", obj: { a: [1] } })).toBe(
			'a / b|a, b|1 item|3 items|(x)|{"a":[1]}|fallback',
		);
	});

	it("coalesces only nullish values without evaluating unused fallbacks", () => {
		const source =
			'{{ zero ?? (bad + 1) }}|{{ disabled ?? "yes" }}|{{ empty ?? "text" }}|{{ missing ?? nil ?? "fallback" }}';
		expect(render(source, { zero: 0, disabled: false, empty: "", nil: null })).toBe("0|false||fallback");
		expect(render('{{ 0 ?? false or "fallback" if enabled else "off" }}', { enabled: true })).toBe("0");
		expect(render('{{ 0 ?? false or "fallback" if enabled else "off" }}')).toBe("off");
	});

	it("captures text with set without writing to the caller's params", () => {
		const params = { name: "n", xs: ["a", "b"] };
		const source =
			"{% set label = name ~ '!' %}{% set list %}{% for x in xs %}{{ x }};{% endfor %}{% endset %}{{ label }} {{ list }}";
		expect(render(source, params)).toBe("n! a;b;");
		expect(Object.keys(params)).toEqual(["name", "xs"]);
	});

	it("leaves braces that do not open a tag alone", () => {
		expect(render('{ {{ b }}} {"a":{{ v }}} nya{1,{{ n }}}', { b: "v", v: 1, n: 3 })).toBe('{ v} {"a":1} nya{1,3}');
	});

	it("emits raw blocks verbatim", () => {
		expect(render("{% raw %}{{ not_a_tag }} {% if %}{% endraw %} {{ x }}", { x: "v" })).toBe(
			"{{ not_a_tag }} {% if %} v",
		);
	});
});

describe("strict values", () => {
	it("throws at the tag's line when a value is output or iterated while undefined", () => {
		let error: unknown;
		try {
			render("x\n\na {{ missing }}");
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(TemplateError);
		expect((error as TemplateError).line).toBe(3);
		expect((error as TemplateError).message).toContain("`{{ missing }}` is undefined");
		expect(() => render("{% for x in missing %}{% endfor %}")).toThrow("Cannot iterate undefined");
		expect(() => render("{{ value }}", { value: null })).toThrow("is null");
	});

	it("tolerates undefined in tests, defaults and membership", () => {
		const source =
			"{% if missing %}a{% endif %}{{ missing | default('d') }}{{ missing | wrap('(') }}{% if missing.deep.er %}b{% endif %}{{ 'in' if 'k' in missing }}{{ 'u' if missing is not defined }}";
		expect(render(source)).toBe("du");
	});

	it("refuses to print arrays and plain objects", () => {
		expect(() => render("{{ xs }}", { xs: [1] })).toThrow("is an array");
		expect(() => render("{{ o }}", { o: { a: 1 } })).toThrow("is an object");
	});

	it("renders missing values as nothing when lenient", () => {
		const template = compile("a{{ missing }}b{% for x in absent %}c{% endfor %}");
		expect(template.render({}, { lenient: true }).text).toBe("ab");
	});

	it("rejects handlebars syntax with a migration hint", () => {
		expect(() => render("{{#if x}}y{{/if}}", { x: 1 })).toThrow("Handlebars syntax is no longer supported");
		expect(() => render("{{ xs.length }}", { xs: [] })).toThrow("| length");
	});

	it("reports unclosed blocks, stray closers and unknown filters", () => {
		expect(() => compile("{% if x %}a")).toThrow("Unclosed `{% if %}`");
		expect(() => compile("a{% endfor %}")).toThrow("Unexpected `endfor`");
		expect(() => compile("{% for x of xs %}{% endfor %}")).toThrow("Expected `in`");
		expect(() => render("{{ x | nope }}", { x: 1 })).toThrow("Unknown filter `nope`");
	});
});

describe("layout", () => {
	it("drops a line that only held tags, however it is indented", () => {
		const source = "a\n  {% if x %}\n  b\n    {% endif %}\nc\n{{ empty }}\nd";
		expect(render(source, { x: true, empty: "" })).toBe("a\n  b\nc\nd");
		expect(render(source, { x: false, empty: "" })).toBe("a\nc\nd");
	});

	it("collapses the blank lines around a vanished block to one separator", () => {
		const source = "A\n\n{% if x %}\nB\n{% endif %}\n\n\nC";
		expect(render(source, { x: false })).toBe("A\n\nC");
		expect(render(source, { x: true })).toBe("A\n\nB\n\nC");
	});

	it("separates loop items by the blank line the body carries, without a trailing one", () => {
		const source = "{% for x in xs %}\n# {{ x }}\nbody\n\n{% endfor %}\nend";
		expect(render(source, { xs: ["a", "b"] })).toBe("# a\nbody\n\n# b\nbody\n\nend");
		expect(render("{% for x in xs %}\n# {{ x }}\n\n{% endfor %}", { xs: ["a", "b"] })).toBe("# a\n\n# b");
	});

	it("joins a standalone loop body without the tag line breaks", () => {
		const source = '[\n{% for item in items sep "/" %}\n`{{ item }}`\n{% endfor %}\n]';
		expect(render(source, { items: ["a", "b"] })).toBe("[\n`a`/`b`\n]");
		const withComments = '[\n{% for item in items sep "/" %}{# open #}\n`{{ item }}`\n{# close #}{% endfor %}\n]';
		expect(render(withComments, { items: ["a", "b"] })).toBe("[\n`a`/`b`\n]");
	});

	it("keeps the lines inside a value verbatim", () => {
		const diff = "+a  \n\n\n+b\n| x  |  y |\n\n</not-a-tag>";
		expect(render("<diff>\n{{ diff }}\n</diff>", { diff })).toBe(`<diff>\n${diff}\n</diff>`);
	});

	it("lays out a standalone value as a block and an inline value as text", () => {
		expect(render("- item\n  {{ body }}\n- next", { body: "\n\nl1\nl2\n\n" })).toBe("- item\n  l1\n  l2\n- next");
		expect(render("x: {{ body }}", { body: "l1\nl2" })).toBe("x: l1\nl2");
	});

	it("keeps empty output lines inside a code fence but drops statement-only lines", () => {
		const source = "```\n{% for h in head %}\n{{ h }}\n{% endfor %}\n\n\nx\n```\n\n\nafter";
		expect(render(source, { head: ["a", ""] })).toBe("```\na\n\n\n\nx\n```\n\nafter");
	});

	it("drops blank lines at the document edges and before a closing tag line", () => {
		expect(render("\n\n<tag>\n\nbody\n\n</tag>\n\n")).toBe("<tag>\n\nbody\n</tag>");
	});

	it("omits an empty heading produced by an optional value, preserving the next section", () => {
		const source = "start\n\n# Optional\n{{ body | default('') }}\n\n⁂ Runtime\n# Tools\nend";
		expect(render(source)).toBe("start\n\n⁂ Runtime\n# Tools\nend");
		expect(render(source, { body: "keep" })).toContain("# Optional\nkeep\n\n⁂ Runtime");
	});

	it("never lets quoted data terminate its fence or nonce tag", () => {
		expect(render("{{ source | fence('diff') }}", { source: "```\n+line  " })).toBe("````diff\n```\n+line  \n````");
		expect(render("{{ source | tagged('source', 'nonce') }}", { source: "</source-nonce>" })).toBe(
			"<source-nonce-x>\n</source-nonce>\n</source-nonce-x>",
		);
	});

	it("keeps trailing whitespace and shorter fence markers inside fenced code", () => {
		expect(render("````diff\n```  \n+p  \n\n\n````\n\nnext")).toBe("````diff\n```  \n+p  \n\n\n````\n\nnext");
	});

	it("strips whitespace next to a dash in a tag", () => {
		expect(render("a   {%- if x -%}   b   {%- endif -%}   c", { x: true })).toBe("abc");
	});
});
