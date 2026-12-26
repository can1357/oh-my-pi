import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "@oh-my-pi/omptype/zod";
import {
	ToolCliUsageError,
	TOOL_CLI_INPUT_LIMIT_BYTES,
	parseToolArgs,
	renderToolHelp,
	runToolCli,
	type ToolCliDefinition,
	type ToolCliHost,
	type ToolCliParseOptions,
	type ToolCliResult,
} from "../src/exec/tool-cli";

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
	type: "object",
	properties,
	required,
});
const parse = (schema: unknown, argv: string[], options?: Partial<ToolCliParseOptions>) =>
	parseToolArgs(schema, argv, { cwd: "/", stdin: "", ...options });

const bool = { type: "boolean" };
const str = { type: "string" };
const enumArray = { type: "array", items: { type: "string", enum: ["one", "two"] } };
const schema = obj(
	{
		mode: { type: "string", enum: ["fast", "safe"], description: "Execution mode." },
		count: { type: "integer", description: "Number of passes." },
		settings: obj({ label: { type: "string", description: "Nested label." }, enabled: bool }, ["label"]),
		tags: enumArray,
	},
	["mode", "settings"],
);
const ratio = obj({ ratio: { type: "number" } });
const negation = obj({ cache: bool, no_cache: bool });
const noCache = obj({ no_cache: bool });
const cache = obj({ cache: bool });
const reserved = obj({ help: bool, json: bool, nested: obj({ help: bool, json: bool }) }, ["help", "json"]);
const collidingProps = { foo_bar: str, "foo-bar": str, "a.b": str, a: obj({ b: str }, ["b"]) };
const colliding = obj(collidingProps, Object.keys(collidingProps));
const text = obj({ text: str }, ["text"]);
const query = obj({ query: { type: "object" }, limit: { type: "integer" } }, ["query"]);
const intent = (description: string) => obj({ i: { type: "string", description }, text: str }, ["i", "text"]);
const HARNESS_INTENT = "Short present-participle intent for this call.";
const composed = {
	...obj(
		{
			action: { $ref: "#/$defs/Action" },
			app: { anyOf: [{ $ref: "#/$defs/App" }, { type: "null" }] },
			enabled: { oneOf: [bool, { type: "null" }] },
		},
		["action"],
	),
	$defs: {
		Action: { oneOf: ["open", "run"].map(value => ({ const: value, type: "string" })) },
		App: { type: "object", allOf: [{ properties: { cdp_url: str } }, { properties: { relay: bool } }] },
	},
};

describe("parseToolArgs", () => {
	const settings = { label: "x" };
	it.each<[string[], unknown, Record<string, unknown>, string?]>([
		[
			["safe", "--count", "4", "--settings.label=x", "--settings.enabled", "--tags", "one", "--tags=two"],
			schema,
			{ mode: "safe", count: 4, settings: { label: "x", enabled: true }, tags: ["one", "two"] },
		],
		[["--ratio", "0.5"], ratio, { ratio: 0.5 }],
		[["--json", '{"cache":false,"no_cache":true}'], negation, { cache: false, no_cache: true }],
		[["--no-cache"], noCache, { no_cache: true }],
		[["--no-no-cache"], noCache, { no_cache: false }],
		[["--no-cache"], cache, { cache: false }],
		[["--cache=false"], cache, { cache: false }],
		[["--cache", "true"], cache, { cache: true }],
		[["--cache", "false"], cache, { cache: false }],
		[["--no-cache", "true"], obj({ cache: bool, text: str }, ["text"]), { cache: false, text: "true" }],
		// Root help/json are CLI metadata (JSON-only); nested ones stay flags.
		[
			["--json", '{"help":true,"json":false}', "--nested.help", "--nested.json=false"],
			reserved,
			{ help: true, json: false, nested: { help: true, json: false } },
		],
		// Colliding flag names are JSON-only.
		[
			["--json", '{"foo_bar":"1","foo-bar":"2","a.b":"3","a":{"b":"4"}}'],
			colliding,
			{ foo_bar: "1", "foo-bar": "2", "a.b": "3", a: { b: "4" } },
		],
		[["--mode", "fast", "--settings.label", "x"], schema, { mode: "fast", settings }],
		// An array flag takes every word up to the next flag, as its `<STRING>...` usage says (#20271).
		[
			["safe", "--tags", "one", "two", "one", "--settings.label=x"],
			schema,
			{ mode: "safe", tags: ["one", "two", "one"], settings },
		],
		[
			["safe", "--tags", "one", "--count", "2", "--settings.label=x"],
			schema,
			{ mode: "safe", tags: ["one"], count: 2, settings },
		],
		[["--", "--not-a-flag"], text, { text: "--not-a-flag" }],
		// Raw JSON deep-merges; flags win regardless of order.
		[
			[
				"--no-settings.enabled",
				"--json",
				'{"mode":"safe","count":2,"settings":{"label":"x","enabled":true}}',
				"--count=7",
			],
			schema,
			{ mode: "safe", count: 7, settings: { label: "x", enabled: false } },
		],
		[["-", "--settings.label", "x"], schema, { mode: "fast", settings }, "fast\n"],
		// A JSON source binds to the sole required free-form object unless already keyed.
		[["-", "--limit", "5"], query, { query: { where: { id: 1 } }, limit: 5 }, '{"where":{"id":1}}'],
		[["-"], query, { query: { id: 1 } }, '{"query":{"id":1}}'],
		[
			["run", "--app.cdp-url", "u", "--app.relay", "--enabled"],
			composed,
			{ action: "run", app: { cdp_url: "u", relay: true }, enabled: true },
		],
		// Only the exact harness intent description is harness-owned.
		[["one", "two"], intent("Short present-participating intent for this call."), { i: "one", text: "two" }],
		[["hello"], intent(HARNESS_INTENT), { text: "hello" }],
	])("binds %j", async (argv, target, expected, stdin = "") => {
		expect(await parse(target, argv, { stdin })).toEqual(expected);
	});

	it.each<[string, unknown, string[]]>([
		["an enum miss", schema, ["bogus"]],
		["a fractional integer", schema, ["--count", "1.5"]],
		["a non-numeric integer", schema, ["--count=abc"]],
		["a non-boolean", schema, ["safe", "--settings.enabled=maybe", "--settings.label", "ok"]],
		["a non-numeric number", ratio, ["--ratio", "x"]],
		["an ambiguous negation", negation, ["--no-cache"]],
		["a colliding flag name", colliding, ["--foo-bar", "wrong"]],
		["surplus positionals", schema, ["fast", "extra", "--settings.label", "ok"]],
		["non-object JSON", schema, ["--json", "[]"]],
	])("rejects %s", async (_label, target, argv) => {
		await expect(parse(target, argv)).rejects.toBeInstanceOf(ToolCliUsageError);
	});

	it("preserves prototype-like JSON and dotted keys without mutating object prototypes", async () => {
		const freeForm = { type: "object", additionalProperties: true };
		const jsonArgs = await parse(freeForm, ["--json", '{"__proto__":{"viaJson":true}}']);
		expect(Object.getPrototypeOf(jsonArgs)).toBe(Object.prototype);
		expect(Object.hasOwn(jsonArgs, "__proto__")).toBe(true);
		expect(jsonArgs["__proto__"]).toEqual({ viaJson: true });

		const rejected = parse(text, ["--json", '{"__proto__":{"viaRejected":true}}']);
		await expect(rejected).rejects.toBeInstanceOf(ToolCliUsageError);

		const dotted: unknown = JSON.parse(
			'{"type":"object","properties":{"__proto__":{"type":"object","properties":{"viaDotted":{"type":"boolean"}}},' +
				'"constructor":{"type":"object","properties":{"prototype":{"type":"object","properties":{"viaCtor":{"type":"boolean"}}}}}}}',
		);
		const dottedArgs = await parse(dotted, ["----proto--.viaDotted", "--constructor.prototype.viaCtor"]);
		expect(Object.getPrototypeOf(dottedArgs)).toBe(Object.prototype);
		expect(Object.hasOwn(dottedArgs, "__proto__")).toBe(true);
		expect(Object.hasOwn(dottedArgs, "constructor")).toBe(true);
		for (const key of ["viaJson", "viaRejected", "viaDotted", "viaCtor"]) {
			expect(Object.hasOwn(Object.prototype, key)).toBe(false);
		}
	});

	it("reads @file as JSON or a literal and enforces the input limit", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "tool-cli-"));
		try {
			await Bun.write(path.join(root, "args.json"), '{"mode":"fast","settings":{"label":"f"}}');
			await Bun.write(path.join(root, "mode.txt"), "safe\r\n");
			await Bun.write(path.join(root, "huge.txt"), Buffer.alloc(TOOL_CLI_INPUT_LIMIT_BYTES + 1, 0x61));
			const at = (argv: string[]) => parse(schema, argv, { cwd: root });
			expect(await at(["@args.json", "--count", "3"])).toEqual({ mode: "fast", count: 3, settings: { label: "f" } });
			expect(await at(["@mode.txt", "--settings.label", "x"])).toEqual({ mode: "safe", settings: { label: "x" } });
			await expect(at(["@huge.txt"])).rejects.toBeInstanceOf(ToolCliUsageError);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	it("cancels an in-flight argument reader", async () => {
		const started = Promise.withResolvers<void>();
		const controller = new AbortController();
		const pending = parse(text, ["@endless"], {
			signal: controller.signal,
			readSource: async (_absolutePath, signal) => {
				started.resolve();
				const blocked = Promise.withResolvers<string>();
				signal?.addEventListener("abort", () => blocked.reject(signal.reason), { once: true });
				return blocked.promise;
			},
		});
		await started.promise;
		controller.abort(new DOMException("tool argument read aborted", "AbortError"));
		await expect(pending).rejects.toMatchObject({ name: "AbortError", message: "tool argument read aborted" });
	});
});

describe("tool command help and runner", () => {
	const fixture: ToolCliDefinition = { name: "fixture", description: "Run fixture.", schema: intent(HARNESS_INTENT) };
	const run = (argv: string[], host: ToolCliHost) => runToolCli({ name: "fixture", argv, cwd: "/", stdin: "" }, host);

	it("renders the usage line, positional, boolean, and repeatable array from the schema", () => {
		const help = renderToolHelp({
			name: "fixture",
			schema: obj({ text: { type: "string", description: "Text." }, force: bool, tags: enumArray }, ["text"]),
		});
		for (const line of [
			"Usage:\n  fixture <text> [OPTIONS] [@FILE] [-]",
			"  <text> <STRING>  Text.",
			"--force / --no-force",
			"--tags {one|two}...",
		]) {
			expect(help).toContain(line);
		}
	});

	it("lists and accepts a Zod record as a JSON object flag", async () => {
		const schema = z.object({ tags: z.record(z.string(), z.string()).optional() }).toJsonSchema();
		expect(renderToolHelp({ name: "fixture", schema })).toContain("--tags <JSON_OBJECT>");
		expect(await parse(schema, ["--tags", '{"team":"ops"}'])).toEqual({ tags: { team: "ops" } });
	});

	// A map whose flag spelling collides with an older one takes nothing from that older flag.
	const map = { type: "object", properties: {}, additionalProperties: str };
	const dispatch = (schema: unknown, argv: string[], stdin = "") => {
		const dispatched: Record<string, unknown>[] = [];
		const host: ToolCliHost = {
			definition: async name => ({ name, schema }),
			call: async (_name, args) => {
				dispatched.push(args);
				return { stdout: JSON.stringify(args), stderr: "", exitCode: 0 };
			},
		};
		return runToolCli({ name: "fixture", argv, cwd: "/", stdin }, host).then(result => ({ ...result, dispatched }));
	};

	it("keeps older spellings a colliding map flag does not displace", async () => {
		// `foo_bar` is positional, so `--foo-bar` is its flag spelling; the map `foo-bar` wants the same one.
		const clash = obj({ foo_bar: str, "foo-bar": map }, ["foo_bar"]);
		for (const [argv, stdin] of [
			[["--foo-bar", "hello"], ""],
			[["hello"], ""],
			[["-"], "hello\n"],
		] as const) {
			expect(await dispatch(clash, [...argv], stdin)).toEqual({
				stdout: '{"foo_bar":"hello"}',
				stderr: "",
				exitCode: 0,
				dispatched: [{ foo_bar: "hello" }],
			});
		}
		// Both remain reachable by name.
		expect(await parse(clash, ["--json", '{"foo_bar":"hello","foo-bar":{"k":"v"}}'])).toEqual({
			foo_bar: "hello",
			"foo-bar": { k: "v" },
		});
		const help = renderToolHelp({ name: "fixture", schema: clash });
		// Help keeps the older spelling and lists the map as reachable by name only.
		expect(help).toContain("  <foo_bar> <STRING>");
		expect(help).toContain("  --foo-bar <STRING>  (required)");
		// The collision section names the map and points to `--json`; its explanatory wording is not a contract.
		const collisions = help.split("Ambiguous schema fields:")[1]?.split("\n")[1];
		expect(collisions).toContain('"foo-bar"');
		expect(collisions).toContain("--json");
		expect(collisions).not.toContain('"foo_bar"');
		expect(help).not.toContain("--foo-bar <JSON_OBJECT>");
		// A boolean keeps its negated alias when a map wants that alias.
		const switchClash = obj({ on: bool, "no-on": map });
		expect(await dispatch(switchClash, ["--on"])).toMatchObject({ exitCode: 0, dispatched: [{ on: true }] });
		expect(await dispatch(switchClash, ["--no-on"])).toMatchObject({ exitCode: 0, dispatched: [{ on: false }] });
	});

	it("retains positional scalars with empty properties when their spelling is unambiguous", async () => {
		const target = obj({ name: { type: "string", properties: {} } }, ["name"]);
		expect(await parse(target, ["hello"])).toEqual({ name: "hello" });
		expect(await parse(target, ["-"], { stdin: "hello\r\n" })).toEqual({ name: "hello" });
		expect(await parse(target, ["--name", "hello"])).toEqual({ name: "hello" });
		expect(renderToolHelp({ name: "fixture", schema: target })).toContain("fixture <name> [OPTIONS]");
		await expect(parse(target, ["hello", "extra"])).rejects.toThrow("unexpected argument");
	});

	it("keeps the bare-source binding a map flag displaced", async () => {
		// A bare source was the content of the required free-form `query`; an explicit `--tags` still sets the map.
		const both = obj({ query: { type: "object" }, tags: map }, ["query", "tags"]);
		for (const argv of [
			["-", "--json", '{"tags":{"a":"b"}}'],
			["--tags", '{"a":"b"}', "-"],
		]) {
			expect(await parse(both, argv, { stdin: '{"where":{"id":1}}' })).toEqual({
				query: { where: { id: 1 } },
				tags: { a: "b" },
			});
		}
		// A sole free-form object whose own flag a map collides with still takes the whole source.
		const sole = obj({ foo_bar: { type: "object" }, "foo-bar": map }, ["foo_bar"]);
		expect(await parse(sole, ["-"], { stdin: '{"k":"value"}' })).toEqual({ foo_bar: { k: "value" } });
		// The retry binds nothing that was still missing (the map stays unset): it is dropped and the first error is reported.
		await expect(parse(both, ["-"], { stdin: '{"where":{"id":1}}' })).rejects.toThrow(
			"missing required argument `query`",
		);
		// Nothing else is displaced: an ambiguous spelling stays refused and an unambiguous map flag stays a flag.
		await expect(parse(obj({ first_key: str, "first-key": str }), ["--first-key", "x"])).rejects.toThrow(
			"unknown flag `--first-key`",
		);
		const mapOnly = obj({ tags: map, other: str }, ["tags"]);
		expect(await parse(mapOnly, ["--tags", '{"other":"v"}'])).toEqual({ tags: { other: "v" } });
		expect(await parse(mapOnly, ["-"], { stdin: '{"other":"v"}' })).toEqual({ tags: { other: "v" } });
	});

	it("shares each file read between bare-source bindings", async () => {
		const both = obj({ query: { type: "object" }, tags: map }, ["query", "tags"]);
		let reads = 0;
		const readSource = async (file: string) => {
			reads++;
			return file === path.resolve("/first") ? '{"where":{"a":1}}' : '{"where":{"b":2}}';
		};
		expect(await parse(both, ["@first", "@second", "--json", '{"tags":{"p":"value"}}'], { readSource })).toEqual({
			query: { where: { a: 1 } },
			where: { b: 2 },
			tags: { p: "value" },
		});
		// Only wrapping the first source under query satisfies both required fields.
		expect(reads).toBe(2);
	});

	it("keeps a command working when the restored positional order cannot satisfy the required fields", async () => {
		// `world` is `name` for the exposure on main (`foo_bar` lost its flag to the map there).
		const late = obj({ foo_bar: str, name: str, "foo-bar": map }, ["foo_bar", "name"]);
		expect(await dispatch(late, ["world", "--json", '{"foo_bar":"hello"}'])).toEqual({
			stdout: '{"name":"world","foo_bar":"hello"}',
			stderr: "",
			exitCode: 0,
			dispatched: [{ name: "world", foo_bar: "hello" }],
		});
		expect(await parse(late, ["world", "--json", '{"foo_bar":"hello","foo-bar":{"k":"v"}}'])).toEqual({
			name: "world",
			foo_bar: "hello",
			"foo-bar": { k: "v" },
		});
		// The restored order still works when the shorter order cannot bind the command.
		expect(await parse(late, ["world", "hello"])).toEqual({ foo_bar: "world", name: "hello" });
		expect(await parse(late, ["hello", "--json", '{"name":"world"}'])).toEqual({ foo_bar: "hello", name: "world" });
		// Neither order satisfies the line: the restored binding's error is reported.
		await expect(parse(late, ["world"])).rejects.toThrow("missing required argument `name`");
		// Both orders share the same source.
		let reads = 0;
		const readSource = async () => {
			reads += 1;
			return '{"foo_bar":"hello"}';
		};
		expect(await parse(late, ["world", "--json=@f"], { readSource })).toEqual({ name: "world", foo_bar: "hello" });
		expect(reads).toBe(1);
	});

	it("keeps the working --json payload when both positional orders satisfy every required field", async () => {
		const target = obj({ foo_bar: str, "foo-bar": map, name: str, tail: str }, ["foo_bar", "name", "tail"]);
		const json = '{"foo_bar":"a","tail":"t"}';
		expect(await dispatch(target, ["first", "second", "--json", json])).toMatchObject({
			exitCode: 0,
			dispatched: [{ name: "first", foo_bar: "a", tail: "t" }],
		});
		// The explicit restored flag rules out the order that omits it.
		expect(await parse(target, ["--foo-bar=x", "first", "-j", json])).toEqual({
			foo_bar: "x",
			name: "first",
			tail: "t",
		});
	});

	it("can still fill a displaced argument from a root source when wrapping it would hide the key", async () => {
		const target = obj({ foo_bar: str, "foo-bar": map, query: { type: "object" } }, ["foo_bar", "query"]);
		const argv = ["-", '--json={"query":{}}'];
		expect(await parse(target, argv, { stdin: '{"foo_bar":"a"}' })).toEqual({ foo_bar: "a", query: {} });
		await expect(parse(target, argv, { stdin: "{}" })).rejects.toThrow("missing required argument `foo_bar`");
		const alias = obj({ on: bool, "no-on": map, query: { type: "object" } }, ["on", "query"]);
		expect(await parse(alias, argv, { stdin: '{"on":false}' })).toEqual({ on: false, query: {} });
	});

	it("keeps the pre-map positional when a newly exposed integer is supplied by late JSON", async () => {
		const target = obj({ count: { type: "integer", properties: {} }, foo_bar: str, "foo-bar": map }, [
			"count",
			"foo_bar",
		]);
		expect(await parse(target, ["hello", "-j", '{"count":1}'])).toEqual({ foo_bar: "hello", count: 1 });
		await expect(parse(target, ["hello", "-j", "{}"])).rejects.toThrow("expected an integer");
	});

	it("reads each occurrence once, including repeated paths, and stops when no binding can succeed", async () => {
		const target = obj({ foo_bar: str, name: str, "foo-bar": map, label: str }, ["foo_bar", "name"]);
		const paths: string[] = [];
		const readSource = async (file: string) => {
			paths.push(file);
			return file === path.resolve("/value") ? "label\n" : `{"foo_bar":"${paths.length}"}`;
		};
		const argv = ["world", "@f", "--label=@value", "--json", "@f"];
		expect(await parse(target, argv, { readSource })).toEqual({ name: "world", foo_bar: "3", label: "label" });
		await expect(parse(target, ["--unknown", "@unused"], { readSource })).rejects.toThrow("unknown flag");
		expect(paths).toEqual([path.resolve("/f"), path.resolve("/value"), path.resolve("/f")]);
		paths.length = 0;
		await expect(parse(target, ["world", "@f", "extra", "surplus", "@unused"], { readSource })).rejects.toThrow(
			"unexpected argument `surplus`",
		);
		expect(paths).toEqual([path.resolve("/f")]);
	});

	it("propagates cancellation while reading a source only the surviving order reaches", async () => {
		const target = obj({ foo_bar: { type: "integer" }, name: str, "foo-bar": map }, ["foo_bar", "name"]);
		const controller = new AbortController();
		const reason = new DOMException("cancelled", "AbortError");
		const argv = ["word", "--json=@f"];
		expect(await parse(target, argv, { readSource: async () => '{"foo_bar":1}' })).toEqual({
			foo_bar: 1,
			name: "word",
		});
		await expect(
			parse(target, argv, {
				signal: controller.signal,
				readSource: async () => {
					controller.abort(reason);
					throw reason;
				},
			}),
		).rejects.toBe(reason);
		await expect(parse(target, argv, { readSource: async () => "[]" })).rejects.toThrow("expected an integer");
		const readSource = async () => {
			throw new Error("unreadable");
		};
		// A source that no order can read fails the command with its own error.
		await expect(parse(target, argv, { readSource })).rejects.toThrow("failed to read argument source `f`");
	});

	it("reports the restored diagnostic when an alternate binding fails to bind", async () => {
		// The alternate binding wraps the source under `query` and then offers `word` to the integer `count`.
		const mixed = obj(
			{
				query: { type: "object" },
				tags: map,
				count: { type: "integer", properties: {} },
				name: { type: "string", properties: {} },
			},
			["query", "tags", "count", "name"],
		);
		await expect(parse(mixed, ["-", "word"], { stdin: '{"count":1}' })).rejects.toThrow(
			"missing required argument `query`",
		);
		// A binding error of the first binding is still reported as it is.
		await expect(parse(mixed, ["-", "word"], { stdin: "word" })).rejects.toThrow("expected an integer");
	});

	it("lists the fields of array items, which no flag spells out (#21045)", () => {
		const item = obj(
			{
				name: { type: "string", description: "Item name." },
				weight: { type: "number" },
				meta: obj(
					{ tag: { type: "string", enum: ["a", "b"] }, labels: { ...obj({}), additionalProperties: str } },
					["tag", "labels"],
				),
				parts: { type: "array", items: obj({ id: { type: "integer" } }, ["id"]) },
			},
			["name", "meta"],
		);
		const help = renderToolHelp({
			name: "fixture",
			schema: obj({ items: { type: "array", items: item, description: "Items." } }, ["items"]),
		});
		expect(help).toContain(
			[
				"  --items <JSON_OBJECT>...  Items.  (required)  (repeatable)",
				"      .name <STRING>  Item name.  (required)",
				"      .weight <NUMBER>",
				"      .meta.tag {a|b}  (required)",
				"      .meta.labels <JSON_OBJECT>  (required)",
				"      .parts <JSON_OBJECT>[]",
				"      .parts[].id <INTEGER>  (required)",
				"",
			].join("\n"),
		);
	});

	const usage = (message: string) => ({ stdout: "", stderr: `fixture: ${message}\n`, exitCode: 2 });
	const help = { stdout: renderToolHelp(fixture), stderr: "", exitCode: 0 };
	it.each<[string[], ToolCliResult, Record<string, unknown>[]]>([
		[["--help"], help, []],
		[["-h"], help, []],
		[[], usage("missing required argument `text`\nfixture: run `fixture --help`"), []],
		[["--bogus"], usage("unknown flag `--bogus`\nfixture: run `fixture --help`"), []],
		[["hello", "--help"], help, []],
		[["--text", "hello", "-h"], help, []],
		[["--", "--help"], { stdout: "ok\n", stderr: "", exitCode: 0 }, [{ text: "--help", i: "Invoking fixture" }]],
		// Executes with parsed arguments and the injected protocol intent.
		[["hello"], { stdout: "ok\n", stderr: "", exitCode: 0 }, [{ text: "hello", i: "Invoking fixture" }]],
	])("answers %j from the live definition", async (argv, expected, expectedCalls) => {
		const calls: Record<string, unknown>[] = [];
		const host: ToolCliHost = {
			definition: async () => fixture,
			call: async (_name, args) => {
				calls.push(args);
				return { stdout: "ok\n", stderr: "", exitCode: 0 };
			},
		};
		expect(await run(argv, host)).toEqual(expected);
		expect(calls).toEqual(expectedCalls);
	});

	const failing = (stage: "definition" | "call", error: Error): ToolCliHost => ({
		definition: async () => {
			if (stage === "definition") throw error;
			return { name: "fixture", schema: obj({}) };
		},
		call: async () => {
			throw error;
		},
	});

	it.each(["definition", "call"] as const)("maps a %s failure to exit code 1", async stage => {
		expect(await run([], failing(stage, new Error("boom")))).toEqual({
			stdout: "",
			stderr: "fixture: boom\n",
			exitCode: 1,
		});
	});

	it.each([
		["definition", new DOMException("stopped", "AbortError")],
		["call", Object.assign(new Error("interrupted"), { name: "ToolAbortError" })],
	] as const)("rethrows an abort from %s", async (stage, error) => {
		await expect(run([], failing(stage, error))).rejects.toBe(error);
	});
});
