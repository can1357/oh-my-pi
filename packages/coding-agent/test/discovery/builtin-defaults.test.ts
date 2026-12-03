/**
 * The bundled `builtin-defaults` rule set: it loads and parses, each rule fires on what it targets,
 * and the provider has the lowest priority so same-named user/project rules override it.
 */
import { describe, expect, it } from "bun:test";
import { getCapability } from "@oh-my-pi/pi-coding-agent/capability";
import {
	BUILTIN_DEFAULTS_PROVIDER_ID,
	compileRuleCondition,
	type Rule,
	ruleCapability,
} from "@oh-my-pi/pi-coding-agent/capability/rule";
// Register all discovery providers as a side effect.
import "@oh-my-pi/pi-coding-agent/discovery";
import { TtsrManager, type TtsrMatchContext } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { loadProvider } from "../helpers/tcodingagen30-discovery-builtin";

function loadBuiltinRules(): Promise<Rule[]> {
	return loadProvider<Rule>(ruleCapability.id, BUILTIN_DEFAULTS_PROVIDER_ID, {
		cwd: "/tmp",
		home: "/tmp/home",
		repoRoot: null,
	});
}

/** A snippet, or an array of deltas streamed in order. */
type Snippet = string | string[];

/**
 * Returns a checker for the named rules: AST rules take the joined snapshot; regex rules stream the deltas,
 * then the final check the TTSR coordinator sends. Resolves to the distinct rule names that fired.
 */
async function ruleMatcher(names: string[], ast = false) {
	const rules = await loadBuiltinRules();
	const manager = new TtsrManager();
	for (const name of names) {
		const rule = rules.find(r => r.name === name);
		if (!rule) throw new Error(`${name} rule missing`);
		expect(manager.addRule(rule)).toBe(true);
	}
	return async (snippet: Snippet, filePath = "src/foo.ts"): Promise<string[]> => {
		// AST conditions only run on edit/write streams, with the language inferred from the path.
		const ctx: TtsrMatchContext = { source: "tool", toolName: "edit", filePaths: [filePath] };
		const deltas = typeof snippet === "string" ? [snippet] : snippet;
		manager.resetBuffer();
		if (ast) return (await manager.checkAstSnapshot(deltas.join(""), ctx)).map(r => r.name);
		const fired = deltas.flatMap(delta => manager.checkDelta(delta, ctx).map(r => r.name));
		fired.push(...manager.checkDelta("", ctx, { final: true }).map(r => r.name));
		return [...new Set(fired)];
	};
}

interface RuleCase {
	rule: string;
	file?: string;
	ast?: boolean;
	/** Also stream every snippet one character at a time. */
	charStream?: boolean;
	/** A path outside the rule's scope where the first hit must not fire. */
	outOfScope?: string;
	hits: Snippet[];
	misses?: Snippet[];
}

const RULE_CASES: RuleCase[] = [
	{
		rule: "ts-no-test-timers",
		file: "packages/x/test/foo.test.ts",
		outOfScope: "packages/x/src/foo.ts",
		hits: ["await Bun.sleep(10)", "setTimeout(fn, 0)", "setInterval(fn, 5)"],
	},
	{
		rule: "ts-no-local-is-record",
		file: "packages/x/src/foo.ts",
		hits: [
			'function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === "object"; }',
			'const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object";',
			'const isRecord = function (value: unknown): value is Record<string, unknown> { return typeof value === "object"; };',
		],
		misses: ['import { isRecord } from "@oh-my-pi/pi-utils";'],
	},
	{
		rule: "ts-no-inline-cast-access",
		ast: true,
		outOfScope: "src/foo.js",
		// Inline object-type assertion immediately read — every access form is flagged.
		hits: [
			"const a = (value as { content: unknown }).content;",
			"const b = (value as { content: unknown })?.content;",
			'const c = (opts as { enabled: boolean })["enabled"];',
			"const d = (value as unknown as { content: unknown }).content;",
		],
		// A cast to a named type, plain member access, and a bare cast (no read).
		misses: ["const e = (value as Foo).bar;", "const f = obj.content;", "const g = value as { content: unknown };"],
	},
	{
		rule: "ts-no-tiny-functions",
		hits: [
			// Real files end with a newline, so the arrow alternative must match
			// before the line terminator, not only at the absolute end of input.
			"const getName = (u) => u.profile.name;\n",
			"const getName = (u) => u.profile.name;",
			"const a = 1;\nconst getName = (u) => u.profile.name;\nconst b = 2;",
			"const original = globalThis.Worker; const out = x => write(x);",
			"function isEmpty(value: string): boolean {\n\treturn value.length === 0;\n}",
			"function sizeOf(data: string): { width: number; height: number } | null {\n\treturn imageSize(data);\n}",
			"const getDisplayName = (user: User): string => {\n\treturn user.profile.displayName;\n};",
			"const pick = function (row: Row) { return row.id; };",
			"\t#remaining(): number {\n\t\treturn this.#until - Date.now();\n\t}",
			"\tprivate get label(): string { return this.name; }",
			"class C {\n\tprivate readonly f = () => { return value; };\n}",
			"const f = <T>(x: T) => { return x; };",
			"function f(x = make(inside())) { return x; }",
			"function f()\r\n{ return value; }\r\n",
			"function f():\nnumber { return value; }",
			"function f<T extends Record<string, Array<number>>>(x: T) {\n\treturn x;\n}",
			"async function load(id: string): Promise<Row> {\n\treturn db.get(id);\n}",
			"class C {\n\tprivate f = (x) => x * 2;\n\t#g = (x) => x + 1;\n}",
			"const f = async (x) => x * 2;",
			"const f = (x: number): number => x * 2;",
		],
		// The rule's own exemptions (exported names, type guards, public API and test seams),
		// callbacks, and if/try/catch blocks, which are not functions at all.
		misses: [
			"function f(v) { const x = v.a; return x; }",
			"export function isEmpty(value: string): boolean {\n\treturn value.length === 0;\n}",
			"export const getName = (u: User) => u.profile.name;",
			'const isText = (v: unknown): v is string => typeof v === "string";',
			"class C {\n\tf = (x) => x * 2;\n}",
			'function isAssistant(entry: Entry): entry is AssistantEntry {\n\treturn entry.role === "assistant";\n}',
			"if (!response.ok) {\n\treturn null;\n}",
			"try {\n\treturn JSON.parse(text);\n} catch {\n\treturn undefined;\n}",
			"class Clock {\n\tnow(): number { return this.time; }\n\tget size(): number {\n\t\treturn this.#items.size;\n\t}\n}",
			"class C {\n\tf = () => { return value; };\n\tprotected g(): number { return 1; }\n}",
			"const fake = { async capabilities() { return undefined; }, get ready() { return true; } };",
			"const ids = items.map(item => { return item.id; });",
			"promise.then(function (value) { return value.id; });",
			"\tasync #node(): Promise<AxNode> {\n\t\tconst node = await read(this.ref);\n\t\treturn node;\n\t}\n\tget ref() { return this.id; }",
		],
	},
	{
		rule: "ts-promise-with-resolvers",
		hits: [
			"return new Promise(resolve => {\n\tsetTimeout(resolve, ms);\n});",
			"new Promise((resolve, reject) => {",
			"new Promise(function (resolve) {",
			"new Promise(async (resolve) => {",
			"new Promise(/* resolver */ resolve => resolve());",
			["new Promise((/* resolver */ ", "resolve) => resolve());"],
			"await new Promise(requestAnimationFrame);",
			"new Promise<void>(resolve => setTimeout(resolve, 1));",
			"new Promise<() => void>(resolve => resolve(() => {}));",
			["await new Promise(", "r => setImmediate(r));"],
		],
		// No resolver for Promise.withResolvers() to replace; a stream paused right after
		// `new Promise(` must not fire before the executor arrives.
		misses: [
			"await new Promise(() => {});",
			"new Promise(function hang() {});",
			"new Promise(async () => {});",
			"new Promise(/* never */ () => {});",
			["await new Promise(", "() => {});"],
			["await new Promise(func", "tion () {});"],
		],
	},
	{
		rule: "go-new-expr",
		file: "pkg/foo.go",
		ast: true,
		outOfScope: "pkg/foo.ts",
		// Value→pointer helpers, named and generic, but not real functions or methods.
		hits: ["package p\nfunc boolPtr(v bool) *bool { return &v }", "package p\nfunc Ptr[T any](v T) *T { return &v }"],
		misses: [
			"package p\nfunc add(a int, b int) *int { return &a }",
			"package p\nfunc (s *S) Get() *int { return &s.x }",
		],
	},
	{
		rule: "go-bench-loop",
		file: "pkg/foo_test.go",
		ast: true,
		hits: ["package p\nfunc BenchmarkX(b *testing.B) {\n\tsetup()\n\tfor i := 0; i < b.N; i++ {\n\t\twork()\n\t}\n}"],
		// A `.N` selector on something that is not the benchmark receiver.
		misses: [
			"package p\nfunc TestThing(t *testing.T) {\n\treq := build()\n\tfor i := 0; i < req.N; i++ {\n\t\twork()\n\t}\n}",
		],
	},
	{
		rule: "go-range-int",
		file: "pkg/foo.go",
		ast: true,
		outOfScope: "pkg/foo.ts",
		hits: ["package p\nfunc f(n int) {\n\tfor i := 0; i < n; i++ {\n\t\tuse(i)\n\t}\n}"],
		// A step-2 loop is not equivalent to range-over-int.
		misses: ["package p\nfunc f(n int) {\n\tfor i := 0; i < n; i += 2 {\n\t\tuse(i)\n\t}\n}"],
	},
	{
		rule: "ts-set-map",
		// Streamed a character at a time it decides once the token after `]` arrives, never at the bracket.
		charStream: true,
		hits: [
			'const KINDS = new Set(["text", "json"]);',
			"const LABELS = new Map<string, string>([['text', 'Text']]);",
			'const ROLES = new Set<PropertyKey>([\n\t"select",\n\t"confirm",\n]);',
			'const LABELS = new Map<\n\tstring,\n\tstring\n>([["text", "Text"]]);',
			'const TRANSFORMS = new Map<string, (value: string) => string>([["trim", value => value.trim()]]);',
			'const KINDS = new Set<string>([ /* categories */ "a", "b" ]);',
			'const KINDS = new Set([\n\t// text kinds\n\t"text",\n\t"json", // structured\n]);',
			'const ALIASES = new Map<string, string[]>([["ts", ["typescript", "tsx"]]]);',
			'const COLUMNS = new Map([["first", ROW[0]], ["second", ROW[1]]]);',
			"const KINDS = new Set([`text`, `json`]);",
			'const GREETINGS = new Set(["say \\"hi\\"", "bye"]);',
			'const KINDS = new Set([/* categories * kept together */ "a", "b"]);',
			'const CLOSERS = new Map([["close", "]"]]);',
			'const SIZES = new Map([["small", 1] as const, ["large", 2] as const]);',
			'const KINDS = new Set(["text", "json"] as const);',
			'const KINDS = new Set([\n\t"text",\n\t"json",\n],\n);',
			// Any type clause after the array: only the token right after `]` is read.
			'const KINDS = new Set(["a"] as const satisfies\n\treadonly string[]);',
			'const KINDS = new Set(["a"] /* static */ as const);',
		],
		// Shapes the rule body keeps as Set/Map: runtime-built membership and lookups.
		misses: [
			"const seen = new Set<string>();",
			"#pending = new Map<number, (m: { result?: unknown }) => void>();",
			"const byId = new Map(items.map(item => [item.id, item]));",
			"const keys = new Set([...Object.keys(a), ...Object.keys(b)]);",
			// oxlint-disable-next-line no-template-curly-in-string -- literal TypeScript source fed to the rule
			"const prefixed = new Set([`${prefix}-a`]);",
			"for (const id of new Set(ids)) {}",
			'const labels = new Map<string, string>().set("key", choose<string>(["a", "b"]));',
			'const keep = new Set(["vendor", ...legs.map(leg => leg.id)]);',
			'const counts = new Map([["known", 1], ...runtimeEntries]);',
			// A table filling a 1000-character line is not small; bailing there keeps streaming one cheap.
			`const SCHEMAS = new Map([["schema", "${"x".repeat(1000)}"]]);`,
			// A literal array that is only the input to a computed argument.
			'const known = new Map([["known", 1] as const].filter(predicate));',
			'const kinds = new Set(["a", "b"].map(normalize));',
			'const kinds = new Set(["a", "b"]\n\t.map(normalize));',
			'const kinds = new Set(["a"] /* raw */ .map(normalize));',
			'const kinds = new Set(["a", "b"]?.map(normalize));',
		],
	},
	{
		rule: "ts-import-type",
		hits: [
			'function run(client: import("some-sdk").Client): void {}',
			'type Mod = typeof import("./mod");',
			'type Page = import("puppeteer-core")["Page"];',
			'type Client = import(/* sdk */ "some-sdk").Client;',
			'type Thing = import("pkg", { with: { "resolution-mode": "import" } }).Thing;',
			'type Client = import(/* SDK * pinned */ "sdk").Client;',
			'type Temperature = import("./units").温度;',
			'type Kelvin = import("./units").𐐀;',
		],
		// Runtime loads belong to ts-no-dynamic-import, or to no rule at all.
		misses: [
			'const { carryFindings } = await import("./designs.js");',
			'const mod = (await import("./known-module")).default;',
			// oxlint-disable-next-line no-template-curly-in-string -- literal TypeScript source fed to the rule
			"const { completeText } = await import(`${cwd}/src/client.ts`);",
			'const impit = import("impit").then(({ Impit }) => new Impit());',
			// Non-ASCII whitespace around a Promise method is not part of a member name.
			'const impit = import("impit").then\u00a0(({ Impit }) => new Impit());',
			'const impit = import("impit").\u2028catch(error => error);',
			// The stream pauses mid-call: the rule waits for the member name before deciding.
			['const impit = import("impit").', "then(({ Impit }) => new Impit());"],
		],
	},
	{
		rule: "ts-no-any",
		hits: [
			"function readId(value: any): string {}",
			"const root = el as any;",
			"const config = { port: 3000 } as any as ServerConfig;",
			"const config = value as any satisfies Config;",
			"const rows: any[] = [];",
			"function readId(value: unknown): any {",
			"const id = value as any ?? fallback;",
			"let entry: any /* TODO */;",
			"\t*next(value: any) {}",
			"const n = value as any instanceof Foo;",
			"let entry: any",
			"type Box = { value: any extends string ? 1 : 0 };",
		],
		// The English word in comments; a stream paused right after the word must not fire early.
		misses: [
			"// Native terminal mapping: any tool call wins over every finish",
			" * intact: anything that cited the preview's lines can still resolve.",
			" * (`tallyStep`'s `items`): any of them fails the phase.",
			"/** `posts.raw_json`, as far as anything reads it back. */",
			"return any?.newest ? { date: any.newest } : {};",
			"// mapping: any\nconst flag = true;",
			"const flag = true; // as far as any\nreturn flag;",
			[" * intact: any", "thing that cited the preview's lines.\n"],
		],
	},
];

describe("builtin-defaults rule provider", () => {
	it("loads unique, warn-only TTSR rules with conditions and scope, all attributed to the provider", async () => {
		const rules = await loadBuiltinRules();
		expect(rules.length).toBeGreaterThan(0);
		// Name-based dedup is first-wins, so a duplicate would be silently shadowed.
		expect(new Set(rules.map(r => r.name)).size).toBe(rules.length);
		for (const rule of rules) {
			expect(rule._source.provider, rule.name).toBe(BUILTIN_DEFAULTS_PROVIDER_ID);
			expect((rule.condition?.length ?? 0) + (rule.astCondition?.length ?? 0), rule.name).toBeGreaterThan(0);
			expect(rule.scope?.length, rule.name).toBeGreaterThan(0);
			expect(rule.interruptMode, rule.name).toBe("never");
		}
	});

	it("opens every bundled regex condition that uses a bare line anchor with the multiline inline flag", async () => {
		// Without (?m) a bare ^ or $ anchors to the absolute start/end of input, so a
		// line-anchored rule silently stops matching in real files (see #6890).
		for (const rule of await loadBuiltinRules()) {
			for (const condition of rule.condition ?? []) {
				const hasBareAnchor = /(^|[^\\])[\^$]/.test(condition.replace(/\[[^\]]*\]/g, ""));
				if (hasBareAnchor)
					expect(compileRuleCondition(condition).multiline, `${rule.name}: ${condition}`).toBe(true);
			}
		}
	});

	it.each(RULE_CASES)(
		"$rule fires on its targets only",
		async ({ rule, file, ast, charStream, outOfScope, hits, misses }) => {
			const fired = await ruleMatcher([rule], ast);
			for (const [snippets, expected] of [
				[hits, [rule]],
				[misses ?? [], []],
			] satisfies [Snippet[], string[]][]) {
				for (const snippet of snippets) {
					expect(await fired(snippet, file), String(snippet)).toEqual(expected);
					if (charStream) expect(await fired([...String(snippet)], file), String(snippet)).toEqual(expected);
				}
			}
			if (outOfScope) expect(await fired(hits[0], outOfScope)).toEqual([]);
		},
	);

	it("checks long lines in linear time", async () => {
		const fired = await ruleMatcher(["ts-no-tiny-functions", "ts-promise-with-resolvers", "ts-set-map"]);
		const spaces = " ".repeat(32_000);
		// A backtracking `Set` condition streams 10,000 characters fast but takes 5 s at 20,000.
		const value = "x".repeat(20_000);
		const cases: [source: Snippet, names: string[]][] = [
			// Each is a quadratic backtrack (seconds) for a pattern with two adjacent whitespace runs.
			[`function ${spaces}!`, []],
			[`function f${spaces}<T>${spaces}(x) ${spaces}: T ${spaces}!`, []],
			[`function f(): ${spaces}`, []],
			[`const f = (x) =>${spaces}{`, []],
			[`\tprivate${spaces}f${spaces}=${spaces}(x)${spaces}:${spaces}!`, []],
			[`new Promise(${spaces}function${spaces}(${spaces}`, []],
			// Streamed in 20-character deltas, each rescanning the whole unfinished line.
			// The Map condition gives up on a `new Map` line past 1000 characters: no table that long is small.
			[`const SCHEMAS = new Map([["schema", "${value}"]]);`.match(/[\s\S]{1,20}/g) ?? [], []],
			[`const SCHEMAS = new Map([["schema", ${"x+".repeat(10_000)}x]]);`.match(/[\s\S]{1,20}/g) ?? [], []],
			[`const SCHEMAS = new Set(["${value}"]);`.match(/[\s\S]{1,20}/g) ?? [], ["ts-set-map"]],
			[`const SCHEMAS = new Set([/* ${value} */ "a"]);`.match(/[\s\S]{1,20}/g) ?? [], ["ts-set-map"]],
		];
		for (const [source, expected] of cases) {
			const label = String(source).trim().slice(0, 40);
			const start = performance.now();
			expect(await fired(source), label).toEqual(expected);
			expect(performance.now() - start, label).toBeLessThan(500);
		}
	});

	it("is the lowest-priority rule provider so user/project rules override defaults", () => {
		const providers = getCapability(ruleCapability.id)?.providers ?? [];
		const builtin = providers.find(p => p.id === BUILTIN_DEFAULTS_PROVIDER_ID);
		if (!builtin) throw new Error("builtin-defaults provider missing");
		const others = providers.filter(p => p !== builtin);
		expect(others.length).toBeGreaterThan(0);
		expect(others.every(p => p.priority > builtin.priority)).toBe(true);
	});
});
