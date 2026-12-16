import { describe, expect, it } from "bun:test";
import { type EngineLimits, LinearRegExp } from "@oh-my-pi/pi-utils/regex";
import { canUseNativeExec } from "@oh-my-pi/pi-utils/regex/native-exec";
import { CharClasses } from "@oh-my-pi/pi-utils/regex/nfa";
import { parsePattern } from "@oh-my-pi/pi-utils/regex/parse";

/** Deterministic xorshift32, so a failure reproduces from its seed. */
function rng(seed: number): () => number {
	let state = seed;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 2 ** 32;
	};
}

function pick<T>(random: () => number, items: readonly T[]): T {
	return items[Math.floor(random() * items.length)]!;
}

// Atoms chosen where JavaScript semantics are easy to get wrong: case folding of K/k/U+212A, line terminators beyond
// `\n`, `\w`/`\b` under `i`, empty and full classes, Annex B literals and legacy octal escapes.
const ATOMS =
	String.raw`a,b,A,k,_, ,-,\.,.,\n,\r,\s,\S,\w,\W,\d,\x41,\u212A,\-,\141,\07,[ab],[^a],[a-c],[^\n],[\s\S],[^],[],[A-Z_],[\w-],[^k],],{`.split(
		",",
	);
const QUANTIFIERS = ["*", "+", "?", "{0,2}", "{1,3}", "{2}", "{1,}", "*?", "+?", "??", "{0,2}?", "{1,}?"];
const ASSERTIONS = ["^", "$", "\\b", "\\B"];
const LOOKAROUNDS = ["(?=", "(?!", "(?<=", "(?<!"];
// Single UTF-16 units, lone surrogates included.
const INPUT_UNITS = "abABkK\u212A_ \n\r\u2028-1\u00e9\uD83D\uDE00".split("");

/** A random pattern; `nonRegular` mixes in lookarounds and backreferences to earlier groups. */
function pattern(random: () => number, nonRegular: boolean): string {
	let groups = 0;
	const node = (depth: number): string => {
		const roll = random();
		if (depth <= 0 || roll < 0.35) {
			if (nonRegular && groups > 0 && random() < 0.15) return `\\${1 + Math.floor(random() * groups)}`;
			if (random() < 0.12) return pick(random, ASSERTIONS);
			// A bare quantified atom takes the engine's single-character-run paths.
			const atom = pick(random, ATOMS);
			return random() < 0.35 ? `${atom}${pick(random, QUANTIFIERS)}` : atom;
		}
		if (roll < 0.55) return Array.from({ length: 2 + Math.floor(random() * 3) }, () => node(depth - 1)).join("");
		if (roll < 0.7) {
			const options = Array.from({ length: 2 + Math.floor(random() * 2) }, () => node(depth - 1));
			return `(?:${options.join("|")})`;
		}
		if (nonRegular && roll < 0.8) return `${pick(random, LOOKAROUNDS)}${node(depth - 1)})`;
		const capture = random() < 0.5;
		if (capture) groups++;
		const group = capture ? `(${node(depth - 1)})` : `(?:${node(depth - 1)})`;
		return `${group}${pick(random, QUANTIFIERS)}`;
	};
	return node(3);
}

/** Limits small enough that short inputs cross window edges and force memo and cache resets. */
function tinyLimits(random: () => number): EngineLimits {
	return {
		window: 1 + Math.floor(random() * 3),
		lookbehindContext: Math.floor(random() * 3),
		dfaEntries: 1 + Math.floor(random() * 40),
		jitAfter: Math.floor(random() * 3),
		memoAfter: Math.floor(random() * 2) * 3,
		memoPages: Math.floor(random() * 3),
		memoContexts: 1 + Math.floor(random() * 3),
		scanSteps: Math.floor(random() * 3) * 6,
	};
}

/** Everything `exec` reports, so holes, explicit `undefined`, groups and indices all compare. */
function report(match: RegExpExecArray | null): string {
	if (match === null) return "null";
	const { index, groups, indices } = match;
	return JSON.stringify({ index, values: [...match], groups, indices, indexGroups: indices?.groups });
}

/** Every match a global search reports, with `lastIndex` after each. */
function scan(regex: RegExp, text: string): string {
	const out: string[] = [];
	regex.lastIndex = 0;
	for (let round = 0; round < 20; round++) {
		const match = regex.exec(text);
		out.push(`${report(match)}@${regex.lastIndex}`);
		if (!match || !(regex.global || regex.sticky)) break;
		if (match[0].length === 0) regex.lastIndex++;
	}
	return out.join(" ");
}

/** `exec`, `lastIndex` and (for global flags) `matchAll` agree with RegExp from each start; `"every"` tries all. */
function expectParity(
	source: string,
	flags: string,
	texts: string | readonly string[],
	froms: readonly number[] | "every" = [0],
	limits?: Partial<EngineLimits>,
): LinearRegExp {
	const native = new RegExp(source, flags);
	const linear = new LinearRegExp(source, flags, limits);
	for (const text of [texts].flat()) {
		for (const from of froms === "every" ? Array.from({ length: text.length + 1 }, (_, i) => i) : froms) {
			native.lastIndex = linear.lastIndex = from;
			expect(report(linear.exec(text))).toBe(report(native.exec(text)));
			expect(linear.lastIndex).toBe(native.lastIndex);
			if (!flags.includes("g")) continue;
			native.lastIndex = linear.lastIndex = from;
			expect([...text.matchAll(linear)].map(report)).toEqual([...text.matchAll(native)].map(report));
		}
	}
	return linear;
}

/** Streams `text` one unit at a time: an exact stream agrees on every prefix, any stream never misses a match. */
function expectStreamParity(linear: LinearRegExp, source: string, flags: string, text: string): void {
	const native = new RegExp(source, flags.replace(/[gy]/g, ""));
	const stream = linear.stream()!;
	for (let end = 1; end <= text.length; end++) {
		stream.push(text[end - 1]!);
		const found = native.test(text.slice(0, end));
		if (linear.streamsExactly || found) expect(stream.matched).toBe(found);
	}
}

describe("LinearRegExp agrees with RegExp", () => {
	it("on matches, captures, lastIndex and streamed prefixes", () => {
		const random = rng(0x9e3779b9);
		const mismatches: string[] = [];
		for (let round = 0; round < 800 && mismatches.length < 10; round++) {
			const source = pattern(random, random() < 0.4);
			const flagSet = ["i", "m", "s", "y", "g"].filter(() => random() < 0.3).join("");
			const native = new RegExp(source, flagSet);
			const linear = new LinearRegExp(source, flagSet);
			const limits = tinyLimits(random);
			const cramped = new LinearRegExp(source, flagSet, limits);
			if (!linear.stream()) {
				mismatches.push(`${native}: not compiled`);
				continue;
			}
			for (let sample = 0; sample < 12; sample++) {
				const text = Array.from({ length: Math.floor(random() * 11) }, () => pick(random, INPUT_UNITS)).join("");
				const expected = scan(native, text);
				const actual = scan(linear, text);
				if (actual !== expected)
					mismatches.push(`${native} on ${JSON.stringify(text)}:\n  js ${expected}\n  us ${actual}`);
				const tight = scan(cramped, text);
				if (tight !== expected) {
					mismatches.push(
						`${native} on ${JSON.stringify(text)} with ${JSON.stringify(limits)}:\n  js ${expected}\n  us ${tight}`,
					);
				}
				const prefixes = cramped.stream()!;
				let fed = 0;
				while (fed < text.length) {
					const end = fed + 1 + Math.floor(random() * 3);
					prefixes.push(text.slice(fed, end));
					fed = Math.min(end, text.length);
					native.lastIndex = 0;
					const hit = native.test(text.slice(0, fed));
					// Without lookarounds or backreferences the stream is exact; otherwise it never misses.
					if (linear.streamsExactly ? prefixes.matched !== hit : hit && !prefixes.matched) {
						mismatches.push(`${native} streamed ${JSON.stringify(text.slice(0, fed))}: js ${hit}`);
					}
				}
			}
		}
		expect(mismatches).toEqual([]);
	});

	it.each<[string, string, string | string[], number[]?]>([
		// Named groups, duplicate names, case-folded backreferences and lookbehind captures.
		[String.raw`(?<word>\w+) \k<word>`, "d", ["hello hello", "hello world"]],
		[String.raw`(?:(?<v>a)|(?<v>b))\k<v>`, "d", ["aa", "bb", "ab"]],
		[String.raw`(k)\1`, "id", ["kK", "k\u212A", "Kk"]],
		[String.raw`(?<=(\d+)px)\s`, "d", ["width: 12px ;", "12 px"]],
		[String.raw`(?<!(a)\1)b`, "d", ["aab", "acb"]],
		[String.raw`((a)|b)+\2`, "d", ["aba", "abb"]],
		// Greedy capture boundaries when a run gives units back or exceeds the fast-path budget.
		[String.raw`(?<left>a+)(?<middle>a{1,3})(?<empty>)(?<right>a{2})b`, "gd", "skip aaaaaab aaaab"],
		[String.raw`(?<stem>[a.]+)\.(?<suffix>a{12,})`, "gd", `x aa.${"a".repeat(14)} y aa.${"a".repeat(160)}`],
		[String.raw`(?<run>é{0,128})é`, "gd", `x ${"é".repeat(129)} y ééé`],
		// The leftmost match survives probing a required prefix or delimiter.
		[String.raw`(?<local>[a-z]{1,4})@[a-z]+`, "gid", "abcdef@host cdef@other", [3]],
		[String.raw`(?<local>[a-z]*)@[a-z]+`, "gid", "@!bbb@host @other"],
		[String.raw`(?<local>[a-z]+)@[a-z]+`, "gid", `${"a".repeat(160)}@host B@other`],
		[String.raw`(?<prefix>🦀=)[^;]+;`, "gid", "skip 🦀=no skip 🦀=yes;", [7]],
		[String.raw`(?<start>k)[a-z]+;`, "gid", "xx Ka; kA; Ka;"],
		// Delimiter replay across false leads, captures, and long leading runs.
		[
			String.raw`[a-z]+@[a-z.]+\.[a-z]{2,}`,
			"gid",
			`é invalid@. ok@host.example ${"a".repeat(160)}@host.example`,
			[0, 4, 20, 88],
		],
		[
			String.raw`(?<local>[a-z]+)@(?<host>[a-z.]+\.[a-z]{2,})`,
			"gid",
			`é invalid@. ok@host.example ${"a".repeat(160)}@host.example`,
			[0, 4, 20, 88],
		],
		// Ordered alternatives; a failed branch restores its captures.
		[String.raw`(?<head>a*)(?<branch>a|b)`, "gd", "aaab aaa"],
		[String.raw`(?:token=(?<digits>\d+)|token=(?<word>\w+));`, "gd", "token=12x; token=42; token=X;"],
		[String.raw`x(?:(?<first>a+)|(?<second>ab))c`, "gd", "xabc xaaac xabc"],
		[String.raw`a|`, "gd", "abba"],
		[String.raw`(?:a+b|a)`, "gd", `${"a".repeat(150)}b ax ab`],
		[String.raw`(?:(?<head>(a+|b))c|(?<tail>a+)d)`, "gd", "aaad bc aaaac"],
		// Captures before a required suffix when the search starts partway through a run.
		[String.raw`(?<body>(?:ab|c)*)END`, "gd", "ccccEND abcabccEND abEND", [0, 2, 4, 9, 17, 24]],
	])("on /%s/%s", (...[source, flags, texts, froms]: [string, string, string | string[], number[]?]) => {
		// A rest parameter keeps the arity at zero; a fourth declared parameter would be bun's `done` callback.
		expectParity(source, flags, texts, froms);
	});

	it("on long text, across search windows and memo pages", () => {
		const random = rng(0x1234567);
		const words = [
			"alpha",
			"beta",
			"key=v1",
			"gamma",
			"gamma",
			"'quoted'",
			"delta",
			"x=1;",
			"key=",
			"Beta",
			"\n",
			"  ",
		];
		const text = Array.from({ length: 6_000 }, () => pick(random, words)).join(" ");
		for (const [source, flagSet] of [
			["\\b(\\w+)\\s\\1\\b", "g"],
			["(?<=key=)\\w+", "g"],
			["(['\"])[^\\n]*?\\1", "g"],
			["(?<![=\\w])\\w+(?==)", "g"],
			["^( *)\\S[^\\n]*\\n\\1\\S", "gm"],
			["(beta|gamma) (?!\\1)\\w+", "gi"],
		]) {
			const matches = (regex: RegExp) =>
				[...text.matchAll(regex)].map(match => `${match.index}:${[...match].join("|")}`);
			const expected = matches(new RegExp(source, flagSet));
			expect(expected.length).toBeGreaterThan(0);
			expect(matches(new LinearRegExp(source, flagSet))).toEqual(expected);
		}
	});

	it("keeps the first eligible match when mandatory fragments jump across possible starts", () => {
		const cases: [string, string, string, number][] = [
			// The first lookbehind hit starts before lastIndex. Its optional trailing space
			// still allows a match just at lastIndex, with captures outside the match.
			[String.raw`(?<=(?<key>password[=:])\s?)(?<value>\S+)(?=!)`, "PASSWORD= one! password:two!", "gid", 10],
			// The indented first hit is mid-line. A Unicode line separator can start the next one.
			[String.raw`^[ \t]*(?<name>def)[ \t]+\w+!`, "not   def x!\u2028\t  def y!", "gmd", 0],
			// Overlapping runs stop at several endpoints; only one has the next required unit.
			[String.raw`(?<run>[a-z]+?)[ae](?=!)`, `${".".repeat(600)}\u00e9cue! blue!`, "gd", 7],
			// The fixed-offset delimiter probe may see an earlier fence with no eligible prefix.
			[String.raw`(?<!\w)(?:sk|rk)_(\w+?)[a-z]![0-9]*`, "rk_? xyz_sk_abc! sk_one!1", "gd", 0],
			// A bounded prefix can put the same literal at several positions.
			[String.raw`[a-c]{0,3}abc(?<suffix>\w+?)!`, "xabcx abaabcdoo!", "gd", 1],
			// Failure at the first backed-up start must not discard later starts at the same fence.
			[String.raw`(?=b)(?<word>[a-z]+)@(?=!)`, "aaa@! aaababa@! aba@!", "gd", 1],
		];
		for (const [source, text, flags, from] of cases) {
			for (const scanSteps of [0, 256]) expectParity(source, flags, text, [from], { scanSteps, jitAfter: 1 });
		}
	});

	it("hands a start its scanner cannot afford to the memoized search, with the same result", () => {
		// Three nested runs retry cubically in generated code; the budget stops that at any size.
		const source = "(?<lead>x|y)?a*a*a*(?<tail>b)";
		for (const text of ["a".repeat(150), `${"a".repeat(150)}b`, `ya${"a".repeat(150)}b c ab`]) {
			for (const scanSteps of [0, 256, 1e9]) expectParity(source, "gd", text, [0], { scanSteps });
		}
		expect(new LinearRegExp(source).test("a".repeat(200_000))).toBe(false);
	});

	it("answers catastrophically backtracking patterns in linear time", () => {
		// JSC needs seconds for ~20 body lines of either shape (issues #19147, #19360).
		const body = Array.from({ length: 5_000 }, (_, line) =>
			line % 2 ? "    \n" : "        total = total + item\n",
		).join("");
		const regular = new LinearRegExp(
			"^[ \\t]*def[ \\t]+[^\\n]+\\n(?:[ \\t]+[^\\n]*\\n|[ \\t]*\\n)*?[ \\t]+import ",
			"m",
		);
		expect(regular.test(`def handler():\n${body}    return value\n`)).toBe(false);
		expect(regular.exec(`def handler():\n${body}    import os\n`)?.[0].length).toBe(26 + body.length);
		const backreference = new LinearRegExp(
			"(?:^|\\n)([ \\t]*)for\\b[^\\n]*:[ \\t]*\\n(?:\\1[ \\t]+[^\\n]*\\n|[ \\t]*\\n)*?\\1[ \\t]+[^\\n]*(?:\\.objects\\.get\\s*\\()",
		);
		const loop = `def total(items):\n    for item in items:\n${body}`;
		expect(backreference.test(`${loop}    user = User.objects.get(pk=1)\n`)).toBe(false);
		expect(backreference.exec(`${loop}        User.objects.get(pk=1)\n`)?.[1]).toBe("    ");
		const unicode = new LinearRegExp("^(?i:(?:😀😀|😀)+)x$", "u");
		expect(unicode.streamsExactly).toBe(true);
		expect(unicode.test("😀".repeat(5_000))).toBe(false);
	});
});

describe("LinearRegExp native search with bounded retries", () => {
	it.each([
		[
			String.raw`(?<![\w-])(?:user|admin)(?<number>[0-9]*)@(?<host>[a-z0-9.]+)(?![\w-])`,
			"-user7@skip.test user123@bad.test- admin0@ok.test USER42@HOST éuser@ok.test",
		],
		[String.raw`\b(?<word>\w+)\s\k<word>\b`, "alpha alphabet one ONE étwo\ttwo two-two text TEXT"],
	])("keeps leftmost matches, indices and captures with lookaround and word backreferences: /%s/", (source, text) => {
		const linear = expectParity(source, "gid", text, [2]);
		expect(linear.stream()).toBeDefined();
		expect(linear.streamsExactly).toBe(false);
	});

	it("refuses native search when retries could rescan an unbounded span", () => {
		for (const source of [
			// The separator can be tried at every position of the left run.
			String.raw`user[0-9]*0[0-9]+(?=!)`,
			// Distinct starts can enter the left run at each position.
			String.raw`1[0-9]*@[a-z]+(?=!)`,
			// Distinct separators can enter the same long right run.
			String.raw`user[0-9]*@[a-z@]+(?=!)`,
			// A mismatch may rescan the suffix of the first word from every position.
			String.raw`(?:^|\B)(\w+)\s\1\b`,
			// Unbounded suffixes are not covered by the proof.
			String.raw`\b(\w+)\s\1\b[ \t]*!`,
			// Finite quantifiers can still have too many retry paths.
			String.raw`(?:a|aa){24}!`,
			// Every position within a maximal run can satisfy this lookbehind.
			String.raw`(?<=a)a+!`,
		]) {
			const pattern = parsePattern(source);
			const classes = new CharClasses(pattern, { ignoreCase: false, multiline: false, dotAll: false });
			expect(canUseNativeExec(pattern, classes)).toBe(false);
		}
	});
});

describe("LinearRegExp covers the RegExp surface", () => {
	it("reads every Annex B escape, class, quantifier and group form as the native parser does", () => {
		// Each form is one the parser has to read itself; a misread would change what matches.
		const sources =
			String.raw`\0 \07a \8 \18 \101 \400 \x4 \u004 \u{41} \cj \c \c1 \k \k<a>(?<a>x) \p{L} \-\_\/ [\b] [\d-z] [a-\d] [\c1] [\c] [\12] [] [^] []] [^]] [[a]] [--a] a{,2} a{2 a{2,3 a{} a{1}{ a{01,002} { } ] a||b (|a) ()* (?:)* (?:a|())+ (a?)*?b (?:a{0})* \1(a) (a\1) (a)\2(b) (a)\10 (a)\01 ((a)|(b))\2\3 (?:(?<x>a)|(?<x>b))\k<x> (?=a)*a (?=a){2}a (?=(a))?\1b (?<=\1(a))b (?<=(a+?))b (?<=([ab]+)([bc]+))$ (?:(?=(a))|b)\1`.split(
				" ",
			);
		const texts = [
			"",
			..."a aa ab aab abab bab b x \0 \x078 \x018 A @ uuu u{41} \\c1 k p{L} -_/ \b ] [a] a{,2} a{2 a{2,3 a{} a{ { } aXb abbcc".split(
				" ",
			),
		];
		const mismatches: string[] = [];
		for (const source of sources) {
			for (const flagSet of ["", "g", "y", "gi"]) {
				const native = new RegExp(source, flagSet);
				const linear = new LinearRegExp(source, flagSet);
				if (!linear.stream()) mismatches.push(`/${source}/ left to the native engine`);
				for (const text of texts) {
					if (scan(linear, text) !== scan(native, text))
						mismatches.push(`/${source}/${flagSet} on ${JSON.stringify(text)}`);
				}
			}
		}
		expect(mismatches).toEqual([]);
	});

	it.each([
		[String.raw`(?im:^([a-z]+))(?-i:\1$)`, "!\nFoOFoO"],
		[String.raw`(?<=(?i:\1)(a))!`, "Aa! AA!"],
		[String.raw`(?s:.(?-s:.))`, "\n\n\né"],
		[String.raw`(?<\u0061>x)\k<a>`, "xx"],
	])("keeps scoped case folding, dot and line semantics through captures and streaming: /%s/", (source, text) => {
		expectStreamParity(expectParity(source, "dg", text), source, "dg", text);
	});

	it("matches Unicode code points with native capture and offset semantics", () => {
		for (const [source, flags, text] of [
			[String.raw`^(?<pair>\uD83D\uDE00)+$`, "dgu", "😀😀"],
			[String.raw`[\u{1F3F0}-\u{1F410}]+`, "dgu", "🏯🏰🐀🐐🐑"],
			[String.raw`(?<=(?<tail>\p{Script=Deseret}+))x`, "dgiu", "𐐀𐐨x"],
			[String.raw`(?i:\bK)(?-i:\Bſ)`, "dgu", "Kſ"],
			[String.raw`(\uD83D)\1`, "dgu", "\uD83D😀 \uD83D\uD83D"],
			[String.raw`(?<letter>(?-i:𐐀|K))\k<letter>`, "dgiu", "𐐀𐐨 KK Kk"],
			[String.raw`(?<=\1(𐐀))!`, "dgiu", "𐐨𐐀! 𐐀𐐨!"],
		] as const) {
			expect(expectParity(source, flags, text, "every").stream()).toBeDefined();
		}
		for (const source of [".", "a"]) expectParity(source, "duy", "😀a", [1]);
	});

	it("revisits a streamed high surrogate once its low surrogate arrives", () => {
		for (const source of [String.raw`\p{Surrogate}`, String.raw`\u{1F600}`]) {
			const regex = new LinearRegExp(source, "u");
			expect(regex.streamsExactly).toBe(true);
			expectStreamParity(regex, source, "u", "a😀");
		}
	});

	it("lowers Unicode sets without changing folded complements, code-point offsets, or captures", () => {
		for (const [source, flags, text] of [
			[String.raw`(?<letter>[[\p{L}--[a-z]]&&[^\p{Script=Greek}]])+`, "dgv", "xÑÅΔ𐐀βb中"],
			[String.raw`(\P{Lowercase_Letter})`, "dgiv", "kKKſ𐐀𐐨ǅ!123"],
			[String.raw`(?<symbol>[[\p{Emoji}&&[\u{1f600}-\u{1f64f}]]--[😀]])`, "dyv", "😁😀😃"],
			[String.raw`(?<letter>[[A-Z]--[I]]+)\k<letter>`, "dgiv", "abcdefgh BCbc IKik"],
			[String.raw`(?<word>[\q{a|ab}])b$`, "dgv", "abb"],
			[String.raw`^[\q{ab|abc}--\q{ab}]$`, "dgv", "abc"],
			[String.raw`(?<word>[\q{ab|a|}])`, "dgv", "ab a b"],
			[String.raw`(?<word>[\q{😀x|😀}]+)!`, "dgv", "😀x😀!"],
		] as const) {
			const linear = expectParity(source, flags, text, "every");
			expect(linear.stream()).toBeDefined();
			if (!flags.includes("y")) expectStreamParity(linear, source, flags, text);
		}
	});

	it("finds the first long counted run and preserves its selected width and captures", () => {
		const text = `!${"0".repeat(20_002)}!`;
		for (const [source, flags, from] of [
			[String.raw`(?<digits>\d{20000,20001})`, "dg", 0],
			[String.raw`(?<digits>\d{20000,20001}?)`, "dgy", 2],
			[String.raw`^(?<digits>\d{20000,})$`, "dgm", 0],
		] as const) {
			const input = flags.includes("m") ? `skip\n${text.slice(1, -1)}\nend` : text;
			expect(expectParity(source, flags, input, [from]).streamsExactly).toBe(true);
		}
		const endAnchored = new LinearRegExp(String.raw`(?<tail>a{20000,30000})$`, "dg");
		const longRun = "a".repeat(80_000);
		expect(endAnchored.exec(`${longRun}!`)).toBeNull();
		expect(endAnchored.exec(longRun)?.indices?.groups?.tail).toEqual([50_000, 80_000]);
		const stream = new LinearRegExp(String.raw`^0{20000,20001}$`).stream()!;
		const matchedAfter = (chunk: string) => {
			stream.push(chunk);
			return stream.matched;
		};
		expect(["0".repeat(19_999), "00", "0"].map(matchedAfter)).toEqual([false, true, false]);
	});

	it("keeps native priority and indices when a large vocabulary uses the literal matcher", () => {
		const words = Array.from({ length: 1_200 }, (_, index) => `key-${String.fromCharCode(0x3400 + index)}-end`);
		const source = `(?<key>${[...words, "abcd", "ab", "xyz", "xyz-more"].join("|")})`;
		const linear = expectParity(source, "dgu", `miss abcdef ${words[1199]} xyz-more`);
		expect(linear.streamsExactly).toBe(true);
		const stream = linear.stream()!;
		stream.push("key-");
		expect(stream.matched).toBe(false);
		stream.push(words[1199]!.slice(4));
		expect(stream.matched).toBe(true);
		const sticky = new LinearRegExp(source, "dgy");
		sticky.lastIndex = 4;
		expect(sticky.exec(`miss abcdef`)).toBeNull();
		expect(sticky.lastIndex).toBe(0);
	});

	it("keeps Unicode string-property capture order and can retry the shorter atom in either direction", () => {
		const family = "👨‍👩‍👧‍👦";
		for (const [source, text] of [
			[String.raw`(?<emoji>\p{RGI_Emoji})`, `a${family}👍🏽b`],
			[String.raw`(?<emoji>[\p{RGI_Emoji}--\q{👨‍👩‍👧‍👦}])+`, `a${family}👍🏽b`],
			[String.raw`^(?<emoji>\p{RGI_Emoji})🏽x$`, "👍🏽x"],
			[String.raw`(?<=👨‍👩‍👧‍(?<emoji>\p{RGI_Emoji}))x`, `${family}x`],
			[String.raw`^(?<emoji>\p{RGI_Emoji})‍👩‍👧‍👦x$`, `${family}x`],
			[String.raw`^([\p{RGI_Emoji}\q{xyz|x}])yz$`, "xyz"],
			[String.raw`(?<=^x([\p{RGI_Emoji}\q{xyz|yz}]))!`, "xyz!"],
			[String.raw`^(?:[\p{RGI_Emoji}\q{|a}])*b$`, "ab"],
			[String.raw`^([[\p{RGI_Emoji}]&&\q{👩‍🚀|x}])+!$`, "👩‍🚀👩‍🚀!"],
		] as const) {
			const linear = expectParity(source, "dgv", text, "every");
			expect(linear.streamsExactly).toBe(false);
			expectStreamParity(linear, source, "dgv", text);
		}
	});

	it("skips long gaps without changing boundaries, capture positions or start priority", () => {
		const prose = "ordinary context with 7 digits separated by spaces. ".repeat(20);
		const hex = "f790a1D534BAc82A4057259DA26F986F";
		expectParity(
			String.raw`\b(?<id>[a-fA-F0-9]{32,64})\b`,
			"dg",
			[prose, `${prose}z${hex} ${hex} ${hex}`],
			[0, 1, prose.length + hex.length + 3],
		);
		expectParity(String.raw`[0-9]{2,3}([ -]?)[0-9]{4}\1[0-9]{4,}`, "dg", [
			prose,
			`${prose}555 1234 9876 and 25-0001-0028`,
		]);
		expectParity(
			String.raw`\b(?<id>[ks]{32,64})\b`,
			"dgiu",
			`${prose}${"\u212A\u017F".repeat(16)} ${"Ks".repeat(16)} ${prose}`,
		);
	});

	it("rejects an ambiguous string-property repetition on a long failing input", () => {
		const regex = new LinearRegExp(String.raw`^(?:\p{RGI_Emoji}+|\p{RGI_Emoji})+$`, "v");
		expect(regex.test(`${"😀".repeat(2_000)}!`)).toBe(false);
		expect(regex.test("😀".repeat(2_000))).toBe(true);
	});

	it("handles many nonliteral alphabet classes without incorrect ASCII or UTF-16 transitions", () => {
		const variants = Array.from({ length: 2_200 }, (_, index) => `[${String.fromCharCode(0x3400 + index)}\uffff]`);
		const source = `(?<key>${variants.join("|")}|a(?:b|c)defghi)[0-9]`;
		const linear = new LinearRegExp(source, "gd", { jitAfter: 1 });
		const native = new RegExp(source, "gd");
		expect(linear.streamsExactly).toBe(true);
		for (const unit of ["", "é", "\uffff", "\u3400"]) {
			const text = `abcdefghi acdefghi abdefghi? ${unit} `.repeat(100) + `abdefghi2 \uffff4 \u34099`;
			expect([...text.matchAll(linear)].map(report)).toEqual([...text.matchAll(native)].map(report));
		}
		const stream = linear.stream()!;
		stream.push("\uffff");
		expect(stream.matched).toBe(false);
		stream.push("7");
		expect(stream.matched).toBe(true);
	});

	it("keeps native captures and exact streaming for large fixed-width block counts", () => {
		const source = String.raw`^(?<body>(?:ab|cd){12000,12002})$`;
		const blocks = "abcd".repeat(6_000);
		const linear = expectParity(source, "dg", [blocks, `${blocks}cdab`, `${blocks}c`, `${blocks}cdabcd`]);
		expect(linear.streamsExactly).toBe(true);
		const unanchored = new LinearRegExp(String.raw`(?<last>ab|cd){12000,12002}$`, "dg");
		const long = "abcd".repeat(9_000);
		expect(unanchored.exec(`${long}!`)).toBeNull();
		const match = unanchored.exec(long)!;
		expect(match.index).toBe(long.length - 24_004);
		expect(match.indices?.groups?.last).toEqual([long.length - 2, long.length]);
		const stream = linear.stream()!;
		const matchedAfter = (chunk: string) => {
			stream.push(chunk);
			return stream.matched;
		};
		expect([blocks.slice(0, -1), blocks.slice(-1), "aba", "b"].map(matchedAfter)).toEqual([false, true, false, true]);
	});

	it("keeps native fallback for oversized repetitions outside the fixed-width route", () => {
		const source = "(?:a|aa){20000}";
		const linear = new LinearRegExp(source);
		expect(linear.stream()).toBeUndefined();
		expect(linear.exec("abc")).toEqual(new RegExp(source).exec("abc"));
	});

	it("coerces lastIndex and the input, and feeds replace, split, match, matchAll and search, like RegExp", () => {
		for (const lastIndex of [-1, 1.7, "2", null, undefined, Number.NaN, Infinity, 2 ** 40, { valueOf: () => 2 }]) {
			const results = [RegExp, LinearRegExp].map(Kind => {
				const regex = new Kind("a", "g");
				Object.assign(regex, { lastIndex });
				return [regex.exec("aXaXa")?.index, regex.lastIndex];
			});
			expect(results[1]).toEqual(results[0]!);
		}
		for (const Kind of [RegExp, LinearRegExp]) {
			expect(new Kind("\\d+").exec(Object(12) as string)?.[0]).toBe("12");
			expect(
				"john smith".replace(new Kind("(?<first>\\w+)\\s(?<last>\\w+)"), "$<last>, $<first> [$1|$&|$'|$$]"),
			).toBe("smith, john [john|john smith||$]");
			expect("a1 b c2".replace(new Kind("(\\w)(\\d)?", "g"), "[$2$1]")).toBe("[1a] [b] [2c]");
			expect("a1b2c3".split(new Kind("(\\d)"), 3)).toEqual(["a", "1", "b"]);
			expect("abc".match(new Kind("x*", "g"))).toEqual(["", "", "", ""]);
			expect([..."a1 b".matchAll(new Kind("(\\w)(\\d)?", "g"))].map(match => JSON.stringify([...match]))).toEqual([
				'["a1","a","1"]',
				'["b","b",null]',
			]);
			const searched = new Kind("b", "g");
			searched.lastIndex = 2;
			expect(["abcb".search(searched), searched.lastIndex]).toEqual([1, 2]);
		}
	});
});
