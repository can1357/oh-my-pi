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
