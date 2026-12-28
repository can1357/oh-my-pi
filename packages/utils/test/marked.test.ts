import { describe, expect, test } from "bun:test";
import { Lexer, Marked, type Token, type TokenizerExtension, type TokenizerThis } from "../src/marked";
import goldens from "./fixtures/marked/goldens.json";

type Shaped = { type: string; raw: string; tokens?: Shaped[]; loose?: boolean; href?: string; text?: string };

/** `type(raw)[children]` per token; a loose list is `list*`. Shallow mode drops children. */
const ser = (tokens: readonly object[], deep = true): string =>
	(tokens as readonly Shaped[])
		.map(t => `${t.type}${t.loose ? "*" : ""}(${t.raw})${deep && t.tokens ? `[${ser(t.tokens)}]` : ""}`)
		.join(" ");
/** `ser` of the first block token's inline children. */
function paragraphSer(tokens: readonly object[]): string {
	const [paragraph] = tokens as readonly Shaped[];
	return ser(paragraph?.tokens ?? []);
}
const find = (tokens: readonly object[], type: string, out: Shaped[] = []): Shaped[] => {
	for (const t of tokens as readonly Shaped[]) {
		if (t.type === type) out.push(t);
		if (t.tokens) find(t.tokens, type, out);
	}
	return out;
};
const indexFrom = (mark: string) => (src: string, from: number) => {
	const index = src.indexOf(mark, from);
	return index === -1 ? undefined : index;
};
const latexTokenizer = (src: string) => {
	const match = /^\$(\S[^\n$]*)\$/.exec(src);
	return match ? { type: "latex", raw: match[0], text: match[1] } : undefined;
};
const withInline = (name: string, rest: Omit<TokenizerExtension, "name" | "level">) =>
	new Marked().use({ extensions: [{ name, level: "inline", ...rest }] });

describe("marked compatibility", () => {
	test("fence info strings: backticks make prose, Unicode separators stay in the lang", () => {
		const source = "lead\n``` `literal`\nprose\n";
		expect(ser(Lexer.lex(source), false)).toBe(`paragraph(${source})`);
		expect(Lexer.lex("~~~ `literal`\ncode\n~~~\n")[0]).toMatchObject({
			type: "code",
			lang: "`literal`",
			text: "code",
		});
		expect(Lexer.lex("```lang\u2028suffix\ncode\n```\n")[0]).toMatchObject({
			lang: "lang\u2028suffix",
			text: "code",
		});
	});

	for (const golden of goldens) {
		test(`matches marked tokens and HTML for ${golden.name}`, () => {
			expect([...Lexer.lex(golden.source)]).toEqual(golden.tokens);
			expect(new Marked().parse(golden.source)).toBe(golden.html);
		});
	}

	// Token-shape parity with marked at the list/blank-line boundary: the TUI streaming lexer freezes prefixes on these
	// shapes, so a list's raw never absorbs a trailing blank run and looseness does not flip with the follower.
	// Lazy continuation (cross-checked against marked v18): indented code cannot interrupt a paragraph, so an attached
	// indented line stays in it even when a setext/hr lookahead matches, while a whitespace-padded blank detaches it.
	test.each([
		["- item\n\n", "list(- item) space(\n\n)"],
		["1. a\n2. b\n\n", "list(1. a\n2. b) space(\n\n)"],
		["- a\n\n\n", "list(- a) space(\n\n\n)"],
		["- [x] done\n\n", "list(- [x] done) space(\n\n)"],
		["- item\n\nhello", "list(- item) space(\n\n) paragraph(hello)"],
		["1. a\n2. b\n\n1) x", "list(1. a\n2. b) space(\n\n) list(1) x)"],
		["1. a\n2. b\n\n1. c", "list*(1. a\n2. b\n\n1. c)"],
		["- a\n\n  b\n\n", "list*(- a\n\n  b) space(\n\n)"],
		["lead\n   \n    code\n", "paragraph(lead\n   \n) code(    code\n)"],
		["lead\n    attached\n---\n", "paragraph(lead\n    attached\n) hr(---\n)"],
		["lead\n     deeper attached\n---\n", "paragraph(lead\n     deeper attached\n) hr(---\n)"],
		["lead\n   \n     deeper code\n", "paragraph(lead\n   \n) code(     deeper code\n)"],
	])("keeps the block boundary shape for %j", (source, expected) => {
		expect(ser(Lexer.lex(source), false)).toBe(expected);
	});

	test("runs block and inline tokenizer/renderer extensions", () => {
		const marked = new Marked().use({
			extensions: [
				{
					name: "latexBlock",
					level: "block",
					start: src => indexFrom("$$\n")(src, 0),
					tokenizer(src) {
						const match = /^\$\$\n([\s\S]+?)\n\$\$(?:\n|$)/.exec(src);
						return match ? { type: "latexBlock", raw: match[0], text: match[1] } : undefined;
					},
					renderer: token => `<math>${token.text}</math>\n`,
				},
				{
					name: "latex",
					level: "inline",
					start: src => indexFrom("$")(src, 0),
					tokenizer: latexTokenizer,
					renderer: token => `<i>${token.text}</i>`,
				},
			],
		});
		const source = "before $x_i$\n\n$$\ny^2\n$$\n";
		expect(ser(marked.lexer(source))).toBe(
			"paragraph(before $x_i$)[text(before ) latex($x_i$)] space(\n\n) latexBlock($$\ny^2\n$$\n)",
		);
		expect(marked.parse(source)).toBe("<p>before <i>x_i</i></p>\n<math>y^2</math>\n");
	});

	// Plain text ends where the next token could start; the lexer walks past the rejected `foo@bar` (no dotted domain)
	// and must still stop at an address using every local-part character class, at a hard break, and at a URL.
	test("plain text stops at bare addresses, URLs and hard breaks after an address-like run that is not a link", () => {
		const source = "see foo@bar and Ab.c+d-e_9@qux.com or  \nhttp://x.y";
		const tokens = Lexer.lex(source);
		expect(ser(tokens)).toBe(
			`paragraph(${source})[text(see foo@bar and ) link(Ab.c+d-e_9@qux.com)[text(Ab.c+d-e_9@qux.com)] text( or) br(  \n) link(http://x.y)[text(http://x.y)]]`,
		);
		expect(find(tokens, "link").map(t => t.href)).toEqual(["mailto:Ab.c+d-e_9@qux.com", "http://x.y"]);
	});

	// Korean, Japanese and Chinese put no space after a parenthesized URL, so the unbalanced ")" before the next word
	// ends the URL. Balanced parentheses and ASCII after an unbalanced ")" keep the GFM rule.
	test.each([
		["F09(https://github.com/a/b/pull/12686)가 계약", "https://github.com/a/b/pull/12686"],
		["（https://x.y/a.)が", "https://x.y/a"],
		["https://x.y/w_(가)나 다", "https://x.y/w_(가)나"],
		["https://ko.wikipedia.org/wiki/서울 문서", "https://ko.wikipedia.org/wiki/서울"],
		["www.google.com/search?q=(business))+ok", "http://www.google.com/search?q=(business))+ok"],
	])("bare URL in %j ends at an unbalanced ) only before non-ASCII text", (source, href) => {
		expect(find(Lexer.lexInline(source), "link").map(t => t.href)).toEqual([href]);
	});

	// CJK prose wraps URLs in fullwidth/CJK quotes or follows them with sentence punctuation without a space.
	test.each([
		["（https://e.com/a）", "https://e.com/a"],
		["（https://e.com/a）后面的文字", "https://e.com/a"],
		["「https://e.com/a」", "https://e.com/a"],
		["“https://e.com/a”", "https://e.com/a"],
		["见：https://e.com/a。然后", "https://e.com/a"],
		["见：https://e.com/a，然后", "https://e.com/a"],
		["https://e.com/a（b）", "https://e.com/a（b）"],
	])("bare URL in %j ends before non-ASCII punctuation", (source, href) => {
		expect(find(Lexer.lexInline(source), "link").map(t => t.href)).toEqual([href]);
	});

	// The lexer asks for a hint at its own position after a rejected opener and must drop it, so the span after it
	// stays text.
	test("an inline extension's startFrom hint tokenizes like its start hint", () => {
		const dollar = indexFrom("$");
		const lex = (hint: Pick<TokenizerExtension, "start" | "startFrom">) =>
			paragraphSer(withInline("latex", { ...hint, tokenizer: latexTokenizer }).lexer("a $x$ b $y$$ 5, then $z$"));
		expect(lex({ startFrom: dollar })).toBe(lex({ start: src => dollar(src, 0) }));
		expect(lex({ startFrom: dollar })).toBe("text(a ) latex($x$) text( b ) latex($y$) text($ 5, then $z$)");
	});

	// Inside emphasis and a link label the lexer keeps a candidate only if the hint finds it again in that text.
	test("an inline extension's startFrom hint tokenizes like its start hint inside emphasis and link labels", () => {
		const beforeCloser = (src: string, from: number) => {
			const pattern = /a[*\]]/g;
			pattern.lastIndex = from;
			return pattern.exec(src)?.index;
		};
		const lex = (hint: Pick<TokenizerExtension, "start" | "startFrom">) =>
			paragraphSer(
				withInline("a", {
					...hint,
					tokenizer: src => (src.startsWith("a") ? { type: "a", raw: "a" } : undefined),
				}).lexer("*b a* [c a](u) [x a* y](u) a* d"),
			);
		expect(lex({ startFrom: beforeCloser })).toBe(lex({ start: src => beforeCloser(src, 0) }));
		expect(lex({ startFrom: beforeCloser })).toBe(
			"em(*b a*)[text(b a)] text( ) link([c a](u))[text(c a)] text( ) link([x a* y](u))[text(x ) a(a) text(* y)] text( ) a(a) text(* d)",
		);
	});

	// Only undefined or a number at or past the offset is an answer; the first text step already checks it.
	test.each([
		["-1", (src: string, from: number) => src.indexOf("§", from)],
		["null", () => null as unknown as undefined],
		["false", () => false as unknown as undefined],
	])("an inline extension whose startFrom reports none as %s fails loudly", (answer, startFrom) => {
		const marked = withInline("none", { startFrom, tokenizer: () => undefined });
		expect(() => marked.lexer("no section sign here")).toThrow(new RegExp(`"none": startFrom returned ${answer}`));
	});

	test("an inline extension registered during a lex gets its own startFrom hint", () => {
		const marked = new Marked();
		marked.use({
			extensions: [
				{
					name: "para",
					level: "inline",
					startFrom: indexFrom("¶"),
					tokenizer(src) {
						if (!src.startsWith("¶")) return undefined;
						// Registering shifts the live registry, so "pct" lands where "sect" and its cached hint were.
						marked.use({
							extensions: [
								{
									name: "pct",
									level: "inline",
									startFrom: indexFrom("%%"),
									tokenizer: rest => {
										const match = /^%%\w+%%/.exec(rest);
										return match ? { type: "pct", raw: match[0] } : undefined;
									},
								},
							],
						});
						return { type: "para", raw: "¶" };
					},
				},
				{
					name: "sect",
					level: "inline",
					startFrom: indexFrom("§"),
					tokenizer: src => (src.startsWith("§") ? { type: "sect", raw: "§" } : undefined),
				},
			],
		});
		expect(paragraphSer(marked.lexer("x ¶ %%p%% § y"))).toBe(
			"text(x ) para(¶) text( ) pct(%%p%%) text( ) sect(§) text( y)",
		);
	});

	// A tokenizer that scans ahead keys what it learned by the context; emphasis and link labels share their
	// paragraph's context, whose `end` is where the text being lexed ends.
	test("gives an inline tokenizer one context per inline source, shared with the emphasis and labels inside it", () => {
		const byContext = new Map<TokenizerThis, string[]>();
		const marked = withInline("spy", {
			tokenizer(src) {
				const end = this.end ?? -1;
				expect(this.source?.slice(end - src.length, end)).toBe(src);
				byContext.set(this, [...(byContext.get(this) ?? []), `${src}@${this.end}`]);
				return undefined;
			},
		});
		marked.lexer("a *b* [c](u)\n\nd");
		expect([...byContext].map(([context, calls]) => [context.source, calls])).toEqual([
			["a *b* [c](u)", ["a *b* [c](u)@12", "*b* [c](u)@12", "b@4", " [c](u)@12", "[c](u)@12", "c@8"]],
			["d", ["d@1"]],
		]);
	});

	test.each([
		// Emphasis closes past nested, unclosed, run-internal and escaped delimiters.
		["*a **b** c* and *d", "em(*a **b** c*)[text(a ) strong(**b**)[text(b)] text( c)] text( and *d)"],
		[
			"**x *y* z** ****w** \\**v**",
			"strong(**x *y* z**)[text(x ) em(*y*)[text(y)] text( z)] text( ) strong(****)[] text(w** ) escape(\\*) text(*v**)",
		],
		["**a \\**b** c**", "strong(**a \\**b**)[text(a ) escape(\\*) text(*b)] text( c**)"],
		// Link labels and destinations close past unclosed, escaped and nested brackets.
		[
			"[x [a \\] b](u) [c](v (w)) ![i](j) [k",
			"text([x ) link([a \\] b](u))[text(a ) escape(\\]) text( b)] text( ) link([c](v (w)))[text(c)] text( ) image(![i](j))[text(i)] text( [k)",
		],
		// A closer the paragraph has only past the end of a label or emphasis text closes nothing inside it.
		["*[a*](u) [*b](v)*", "em(*[a*)[text([a)] text(](u) ) link([*b](v))[text(*b)] text(*)"],
		[
			"***[a***](u) [**b](v)**",
			"em(***[a***)[strong(**[a**)[text([a)]] text(](u) ) link([**b](v))[text(**b)] text(**)",
		],
		["*a ***a**", "em(*a ***a**)[text(a ***a*)]"],
		// A code span closes at the next run of exactly its width; backslashes do not escape inside it. A URL autolink
		// ends at the first " " or ">" past any "<". Code spans win over emphasis and labels.
		["``a\\```b`` c\\````d``", "codespan(``a\\```b``) text( c) escape(\\`) text(```d``)"],
		["`a\\``b` c", "codespan(`a\\``b`) text( c)"],
		["`a``b` c", "codespan(`a``b`) text( c)"],
		["*a `b* c`", "text(*a ) codespan(`b* c`)"],
		["[a `b](u) c`", "text([a ) codespan(`b](u) c`)"],
		[
			"*<http://a* b> <https://c<http://d> <x@y>",
			"em(*<http://a*)[text(<) link(http://a)[text(http://a)]] text( b> ) link(<https://c<http://d>)[text(https://c<http://d)] text( ) link(<x@y>)[text(x@y)]",
		],
		// Markers inside code spans, autolinks, inline HTML and link destinations/titles are content.
		["*use `*` as the marker*", "em(*use `*` as the marker*)[text(use ) codespan(`*`) text( as the marker)]"],
		["**see `**.md` files**", "strong(**see `**.md` files**)[text(see ) codespan(`**.md`) text( files)]"],
		["***a `***` b***", "em(***a `***` b***)[strong(**a `***` b**)[text(a ) codespan(`***`) text( b)]]"],
		["[a `]` b](u)", "link([a `]` b](u))[text(a ) codespan(`]`) text( b)]"],
		['*a <b x="*"> c*', 'em(*a <b x="*"> c*)[text(a ) html(<b x="*">) text( c)]'],
		["*a <http://x*y> b*", "em(*a <http://x*y> b*)[text(a ) link(<http://x*y>)[text(http://x*y)] text( b)]"],
		['*a [l](u "*") c*', 'em(*a [l](u "*") c*)[text(a ) link([l](u "*"))[text(l)] text( c)]'],
		// Parentheses that hold no destination and title are text.
		["*a [l](u *b c) d*", "text(*a [l](u ) em(*b c) d*)[text(b c) d)]"],
		// An escape takes one backtick, so the rest of its run opens a span; an unclosed run is not retried narrower.
		["\\``a`", "escape(\\`) codespan(`a`)"],
		["\\``a` b", "escape(\\`) codespan(`a`) text( b)"],
		["\\```a`` b", "escape(\\`) codespan(``a``) text( b)"],
		["a \\``b` c", "text(a ) escape(\\`) codespan(`b`) text( c)"],
		["\\`a` b", "escape(\\`) text(a` b)"],
		["```d`` then `e`", "text(```d`` then ) codespan(`e`)"],
		// A backtick a backslash precedes still closes a span.
		["see `AppX\\` then done", "text(see ) codespan(`AppX\\`) text( then done)"],
	])("lexes inline %j", (source, expected) => {
		expect(ser(Lexer.lexInline(source))).toBe(expected);
	});

	// When the escaped-run rule applied to the closer search, the prose between two spans was paired as span content
	// and padding-stripped: `AppX is the LayoutDir` rendered as `AppXis theLayoutDir`.
	test("closes a code span whose closing backtick a backslash precedes, and keeps the prose around it spaced", () => {
		expect(Lexer.lexInline("see `AppX\\` then done")[1]).toMatchObject({ text: "AppX\\" });
		const prose =
			"leave `\\` adjacent to a closing backtick. The claim itself is unaffected — `AppX` is the `LayoutDir` in `EyeGuard (Package).build.appxrecipe`, i.e.";
		expect(Lexer.lexInline(prose).map(token => [token.type, "text" in token ? token.text : null])).toEqual([
			["text", "leave "],
			["codespan", "\\"],
			["text", " adjacent to a closing backtick. The claim itself is unaffected — "],
			["codespan", "AppX"],
			["text", " is the "],
			["codespan", "LayoutDir"],
			["text", " in "],
			["codespan", "EyeGuard (Package).build.appxrecipe"],
			["text", ", i.e."],
		]);
	});

	// An extension's or a `del`/`url` override's raw may end inside a backtick run, where the scan resumes: the
	// backticks left there open a span, while a run whose own opener found no closer stays text.
	test("opens a code span in the backticks a tokenizer's raw resumed inside", () => {
		const eatX = withInline("eatX", {
			tokenizer: src => (src.startsWith("x`") ? { type: "eatX", raw: "x`" } : undefined),
		});
		const viaUrl = (source: string) =>
			Lexer.lexInline(source, {
				tokenizerOverrides: {
					url: src =>
						src.startsWith("x`") ? { type: "link", raw: "x`", text: "x`", href: "x`", tokens: [] } : false,
				},
			});
		for (const [source, rest] of [
			["x```a``", "codespan(``a``)"],
			["x```a`", "text(``a`)"],
			["x``a`` b `c` d", "codespan(`a`` b `) text(c` d)"],
		]) {
			expect(paragraphSer(eatX.lexer(source))).toBe(`eatX(x\`) ${rest}`);
			expect(ser(viaUrl(source))).toBe(`link(x\`)[] ${rest}`);
		}
		const viaDel = Lexer.lexInline("~~```a``", {
			tokenizerOverrides: {
				del: src => (src.startsWith("~~`") ? { type: "del", raw: "~~`", text: "~~`", tokens: [] } : false),
			},
		});
		expect(ser(viaDel)).toBe("del(~~`)[] codespan(``a``)");
	});

	test("closes bold inside a marker run the lexer entered through an extension's short raw", () => {
		// Consumes "x*" but reports raw "xy", so the lexer resumes one marker into the run.
		const marked = withInline("eatX", {
			tokenizer: src => (src.startsWith("x*") ? { type: "eatX", raw: "xy" } : undefined),
		});
		expect(paragraphSer(marked.lexer("x*****a b** c"))).toBe("eatX(xy) strong(****)[] text(a b** c)");
	});

	// Emphasis text is lexed through `lexer.inlineTokens` with its paragraph's closers and text stops. An override that
	// skips it must not leave them to a later lex of an equal string.
	test("lexes a string on its own after an inlineTokens override skipped emphasis text equal to it", () => {
		const text = "a www.x.y b";
		class SkipOnce extends Lexer {
			skipped = false;
			override inlineTokens(src: string, tokens: Token[] = []): Token[] {
				if (src !== text || this.skipped) return super.inlineTokens(src, tokens);
				this.skipped = true;
				return tokens;
			}
		}
		const lexer = new SkipOnce();
		expect(ser(lexer.inlineTokens(`*${text}* then www.q.r`))).toBe(
			`em(*${text}*)[] text( then ) link(www.q.r)[text(www.q.r)]`,
		);
		expect(ser(lexer.inlineTokens(text))).toBe("text(a ) link(www.x.y)[text(www.x.y)] text( b)");
	});

	// Also when the label's only escape ends right before its "]", and for an image in another image's label.
	test("gives an image its label unescaped as its text", () => {
		const images = (source: string) => find(Lexer.lex(source), "image").map(t => [t.raw, t.text]);
		expect(images("![a\\*](u) ![b](v) ![c \\[![d\\_](w)](x)")).toEqual([
			["![a\\*](u)", "a*"],
			["![b](v)", "b"],
			["![c \\[![d\\_](w)](x)", "c [![d_](w)"],
			["![d\\_](w)", "d_"],
		]);
		expect(images("[r]: /r\n\n![e\\!][r] ![f\\\\][r]")).toEqual([
			["![e\\!][r]", "e!"],
			["![f\\\\][r]", "f\\"],
		]);
	});

	// Definition labels never hold "]", so only the reference part decides whether a link resolves.
	test("resolves reference links whose label or reference holds brackets", () => {
		const [, , paragraph] = Lexer.lex("[a]: /u\n\n[[a]] [x [a]][a] [y][x [a]] [a][] [b]");
		expect(paragraphSer([paragraph])).toBe(
			"text([) link([a])[text(a)] text(] ) link([x [a]][a])[text(x ) link([a])[text(a)]] text( [y][x ) link([a])[text(a)] text(] ) link([a][])[text(a)] text( [b])",
		);
	});

	// An `Object.prototype` member must not resolve to a fake definition yielding `href: undefined` (issue #10283).
	test.each(["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"])(
		"treats reference label %s as literal text, not an inherited definition",
		label => {
			expect(find(Lexer.lex(`[text][${label}]`), "link")).toEqual([]);
			expect(new Marked().parse(`[text][${label}]`)).not.toContain("<a ");
		},
	);

	test("keeps the text before a line or paragraph separator on its line", () => {
		// U+2028 and U+2029 end no Markdown line; splitting lines on them dropped the text in front of each.
		const source = "Alpha beta\u2028gamma\u2029delta.\n\nNext.";
		expect(Lexer.lex(source)[0]).toMatchObject({ type: "paragraph", text: "Alpha beta\u2028gamma\u2029delta." });
		expect([...Lexer.lex(source)].map(token => token.raw).join("")).toBe(source);
	});

	test("keeps an inline extension's rewrite of the text token before it", () => {
		const marked = withInline("shout", {
			tokenizer(_src, tokens) {
				const last = tokens.at(-1);
				if (last?.type === "text" && "text" in last && typeof last.text === "string") {
					last.raw = last.raw.toUpperCase();
					last.text = last.text.toUpperCase();
				}
				return undefined;
			},
		});
		expect(paragraphSer(marked.lexer("abc [ def [ ghi"))).toBe("text(ABC [ DEF [ ghi)");
	});

	test("ignores delimiters inside ANSI escape sequences when matching emphasis and links", () => {
		const marked = new Marked();
		const osc = "\x1b]8;;file:///a*b_c[1]/SKILL.md\x07";
		const tokens = marked.lexer(`*x ${osc}y\x1b]8;;\x07 z* [a ${osc}b\x1b]8;;\x07](https://e.com)`);
		expect(find(tokens, "em").length).toBe(1);
		expect(find(tokens, "link").map(t => t.href)).toEqual(["https://e.com"]);
	});

	test("keeps a link label's closer when a literal backslash precedes an escape", () => {
		const marked = new Marked();
		const osc = "\x1b]8;;file:///a/SKILL.md\x07";
		const tokens = marked.lexer(`[a \\${osc}b\x1b]8;;\x07](https://e.com)`);
		const [link] = find(tokens, "link");
		expect(link?.href).toBe("https://e.com");
		expect(link?.raw.startsWith("[a ")).toBe(true);
	});
});

describe("inline lexing stays linear on long paragraphs", () => {
	test("a startFrom hint is asked again only after lexing passes its answer", () => {
		const froms: number[] = [];
		const marked = withInline("latex", {
			startFrom(src, from) {
				froms.push(from);
				return indexFrom("$")(src, from);
			},
			tokenizer: latexTokenizer,
		});
		// Every `_` ends a text step; the hint at the `$` holds across all of them.
		marked.lexer("a_b_c $x$ d_e");
		expect(froms).toEqual([0, 9]);
	});

	// Generous bound: quadratic lexing (or an index per nesting level) takes seconds; linear lexing well under 300 ms.
	// Where the engine runs the search (`indexOf`), a long word follows the openers.
	test.each([
		["unclosed [ (80 KB)", "[x ".repeat(26_667)],
		["unclosed * (80 KB)", "*x ".repeat(26_667)],
		["unclosed _ (80 KB)", "_x ".repeat(26_667)],
		["address-like word without a dotted domain (80 KB)", `${"a".repeat(80_000)}@host`],
		["snake_case prose (800 KB)", "snake_case ".repeat(72_728)],
		["nested emphasis (32 KB)", `${"*a ".repeat(5_333)}${" b*".repeat(5_333)}`],
		["nested links (20 KB)", `${"[".repeat(4_000)}a${"](u)".repeat(4_000)}`],
		// A search per nesting level for a URL, an "@" or a hard break would read the long word once per level.
		[
			"nested emphasis around a long word (3.2 MB)",
			`${"*a ".repeat(5_000)}${"a".repeat(3_200_000)}${" b*".repeat(5_000)}`,
		],
		[
			"nested links around a long word (3.2 MB)",
			`${"[a ".repeat(5_000)}${"a".repeat(3_200_000)}${"](u)".repeat(5_000)}`,
		],
		[
			"nested images around a long word (6.4 MB)",
			`${"![".repeat(5_000)}${"a".repeat(6_400_000)}${"](u)".repeat(5_000)}`,
		],
		["nested brackets (80 KB)", `${"[".repeat(40_000)}a${"]".repeat(40_000)}`],
		["nested brackets under a definition (80 KB)", `[a]: /u\n\n${"[".repeat(40_000)}a${"]".repeat(40_000)}`],
		["URL with trailing punctuation (80 KB)", `http://x${".".repeat(80_000)}`],
		["unclosed HTML tags (80 KB)", "<a ".repeat(26_667)],
		["unclosed HTML comments before a long word (1.8 MB)", `</${"<!--".repeat(40_000)}${"a".repeat(1_600_000)}`],
		["an unclosed run of backticks (80 KB)", `x ${"`".repeat(80_000)}`],
		// No later run is as long as an opener, so each closer search reads the rest of the paragraph.
		[
			"code spans opened by runs of decreasing length (320 KB)",
			`x ${Array.from({ length: 800 }, (_, i) => `${"`".repeat(800 - i)}a `).join("")}`,
		],
		['URL autolinks without a space or ">" (120 KB)', "<http://a".repeat(13_334)],
	])("lexes a long paragraph of %s in under two seconds", (_name, src) => {
		// Compile the lexing paths first, so the bound measures the lexing.
		Lexer.lex(src.slice(0, 2_000));
		const start = performance.now();
		Lexer.lex(src);
		expect(performance.now() - start).toBeLessThan(2_000);
	});

	// The JIT inlines a start hint into the text step, so a lexer with no extension must not search at every step.
	test("lexes without extensions in linear time once another lexer's start hint is compiled", () => {
		const hinted = withInline("latex", { start: src => indexFrom("$")(src, 0), tokenizer: () => undefined });
		for (let i = 0; i < 20_000; i++) hinted.lexer("a $x$ b_c d_e f_g");
		const src = `</${"<!--".repeat(80_000)}${"a".repeat(1_600_000)}`;
		const start = performance.now();
		Lexer.lex(src);
		expect(performance.now() - start).toBeLessThan(2_000);
	});
});
