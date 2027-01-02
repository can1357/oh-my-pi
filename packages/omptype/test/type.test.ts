import { describe, expect, it } from "bun:test";
import { OmpErrors, Type, type } from "../src";
import { scope as arkScope } from "../src/ark";

/** Call count that guarantees the JIT has kicked in (threshold is 3). */
const JIT = 5;

/** Run `fn` against a freshly-built schema on calls 1 (interp) and JIT'd, asserting identical outcomes. */
function everyStage(build: () => (data: unknown) => unknown, data: unknown): unknown[] {
	const schema = build();
	const results: unknown[] = [];
	for (let i = 0; i < JIT; i++) results.push(schema(structuredClone(data)));
	return results;
}

function error(result: unknown): OmpErrors {
	if (!(result instanceof OmpErrors)) throw new Error("expected schema failure");
	return result;
}

function normalized(result: unknown): unknown {
	return result instanceof OmpErrors ? { error: result.summary } : result;
}

describe("validation", () => {
	const tool = type({
		path: "string",
		"offset?": "number.integer >= 1",
		mode: "'read' | 'write' | 'append'",
		"tags?": "string[]",
	});

	it.each([
		[{ mode: "read" }, ["path"]],
		[{ path: "x", mode: "delete" }, ["mode"]],
		[{ path: "x", mode: "read", offset: 0 }, ["offset"]],
		[{ path: "x", mode: "read", tags: [1] }, ["tags", 0]],
	] as const)("rejects %j at %j", (input, path) => {
		expect(error(tool(input))[0].path as readonly PropertyKey[]).toEqual(path);
	});

	it("enforces both endpoints of numeric and string-length bounds", () => {
		const schema = type({ t: "0 < number <= 3600", name: "1 <= string <= 8" });
		expect(schema.allows({ t: 3600, name: "12345678" })).toBe(true);
		for (const [t, name] of [
			[0, "ok"],
			[3601, "ok"],
			[1, ""],
			[1, "toolongname"],
		] as const) {
			expect(schema.allows({ t, name })).toBe(false);
		}
	});

	it("binds the array suffix outside a trailing bound", () => {
		const schema = type("string>0|string>0[]");
		expect(["x", ["x"], "", [""]].map(schema.allows)).toEqual([true, true, false, false]);
	});

	it("string.url validates parseability", () => {
		const s = type("string.url");
		expect(s("https://omp.sh/x")).toBe("https://omp.sh/x");
		expect(s("not a url")).toBeInstanceOf(OmpErrors);
	});
});

function parity(def: Parameters<typeof type>[0], ...inputs: unknown[]): void {
	for (const input of inputs) {
		const [interpreted, ...compiled] = everyStage(() => type(def), input).map(normalized);
		for (const result of compiled) expect(result).toEqual(interpreted);
	}
}

it("keeps object validation and morphs consistent across the lazy JIT swap", () => {
	const record = { a: "string", "b?": "number.integer >= 0", c: "'x' | 'y'" };
	parity(record, { a: "s", c: "x" }, { a: "s", b: -1, c: "x" }, { a: 1, c: "x" }, "nope", { a: "s", c: "z" });
	parity({ "+": "reject", k: "string", n: "number = 10" }, { k: "a" }, { k: "a", n: "3" }, { k: "a", extra: true });
	parity({ "+": "delete", k: "string" }, { k: "a", junk: 1 }, { k: 2 });
	const nested = { items: [{ id: "string" }, "[]"], env: { "[string]": "string" } };
	parity(nested, { items: [], env: { X: "1" } }, { items: [{ id: 1 }], env: {} }, { items: [], env: { X: 2 } });
});

it("keeps optional and defaulted tuples consistent across the lazy JIT swap", () => {
	parity(["string", ["number", "?"]], ["x"], ["x", 1], ["x", 1, 2], [1]);
	parity([["string", "=", "x"], "number = 1"], [], ["y"], ["y", 2], [1]);
});

it("fills defaults and deletes extra keys without mutating the input", () => {
	const schema = type({ "+": "delete", count: "number.integer = 10" });
	const input = { extra: "remove" };
	expect(schema(input)).toEqual({ count: 10 });
	expect(input).toEqual({ extra: "remove" });
});

describe("methods", () => {
	it("supports ArkType-compatible Type checks", () => {
		const schema = type({ enabled: "boolean = false" });
		expect(schema).toBeInstanceOf(Type);
		expect((schema as unknown as { bind?: unknown }).bind).toBeUndefined();
		expect(schema({})).toEqual({ enabled: false });
	});

	it(".or() unions with string defs and Types", () => {
		const s = type("string").or("null").or(type("number"));
		expect(s("x")).toBe("x");
		expect(s(null)).toBe(null);
		expect(s(5)).toBe(5);
		expect(s(true)).toBeInstanceOf(OmpErrors);
	});

	it(".array() with length bounds", () => {
		const s = type({ id: "string" }).array().atLeastLength(1).atMostLength(2);
		expect(s([{ id: "a" }])).toEqual([{ id: "a" }]);
		expect(s([])).toBeInstanceOf(OmpErrors);
		expect(s([{ id: "a" }, { id: "b" }, { id: "c" }])).toBeInstanceOf(OmpErrors);
	});

	it("runs narrow after defaults and records ctx.mustBe failures", () => {
		const schema = type({ n: "number = 5" }).narrow((v, ctx) => v.n === 5 || ctx.mustBe("five"));
		expect(schema({})).toEqual({ n: 5 });
		expect(error(schema({ n: 6 })).summary).toContain("five");
	});

	it("validates before piping and skips pipes from allows()", () => {
		let piped = 0;
		const schema = type("string").pipe(value => {
			piped++;
			return Number(value);
		});
		expect(schema.allows("42")).toBe(true);
		expect(schema.allows(42)).toBe(false);
		expect(schema(42)).toBeInstanceOf(OmpErrors);
		expect(piped).toBe(0);
		expect(schema("42")).toBe(42);
	});

	it("allows missing optional properties but rejects invalid nested values", () => {
		const schema = type({ tasks: [{ "name?": "string > 0" }, "[]"] });
		expect([{}, { name: "" }, { name: undefined }].map(task => schema.allows({ tasks: [task] }))).toEqual([
			true,
			false,
			false,
		]);
	});

	it("assert returns morphed output or throws with the summary", () => {
		const s = type("string.integer.parse");
		expect(s.assert("1")).toBe(1);
		expect(() => s.assert(1)).toThrow("must be a string");
	});

	it(".and() merges object schemas", () => {
		const s = type({ a: "string" }).and({ "b?": "number" });
		expect(s.allows({ a: "x" })).toBe(true);
		expect(s.allows({ a: "x", b: "2" })).toBe(false);
		expect(s.allows({ b: 2 })).toBe(false);
	});

	it("type.enumerated builds literal unions from runtime arrays", () => {
		const s = type.enumerated("py", "js");
		expect(s("py")).toBe("py");
		expect(s("rs")).toBeInstanceOf(OmpErrors);
	});

	it(".describe() lands in JSON Schema and keeps validation identical", () => {
		const s = type("string").describe("a name");
		expect(s.toJsonSchema()).toEqual({ type: "string", description: "a name" });
	});

	it("preserves authored enum descriptions in fluent, n-ary and tuple unions", () => {
		const mode = type.enumerated("fast", "slow").describe("How to run.");
		const described = { enum: ["fast", "slow"], type: "string", description: "How to run." };
		expect(mode.or("undefined").toJsonSchema()).toEqual(described);
		expect(mode.or("null").toJsonSchema()).toEqual({ anyOf: [described, { type: "null" }] });
		expect(mode.or("number").toJsonSchema()).toEqual({ anyOf: [described, { type: "number" }] });
		expect(type("number").or(mode).toJsonSchema()).toEqual({ anyOf: [{ type: "number" }, described] });
		expect(type.or(mode, "undefined").toJsonSchema()).toEqual(described);
		expect(type([mode, "|", "undefined"]).toJsonSchema()).toEqual(described);
		expect(type({ "mode?": mode }).get("mode").toJsonSchema()).toEqual(described);
	});

	it("reports allowed and rejected values for a described enum widened with null", () => {
		const schema = type.enumerated("fast", "slow").describe("How to run.").or("null");
		for (let i = 0; i < JIT; i++) {
			expect(error(schema("x")).summary).toBe('must be "fast", "slow" or null (was "x")');
		}
	});

	it("compares and collapses equivalent shared schema DAGs without losing memoization", () => {
		let a = type.raw("number");
		let b = type.raw("number");
		for (let i = 0; i < 18; i++) {
			a = type.raw({ l: a, r: a });
			b = type.raw({ l: b, r: b });
		}
		expect(a.extends(b)).toBe(true);
		expect(type.or(a, b).ir.k).toBe("object");
	});

	it("rolls back dependent subtype proofs before trying another recursive union branch", () => {
		const definitions: Record<string, unknown> = {
			A: { l: "A12", r: "A12", value: "string" },
			B: { l: "B12", r: "B12", value: "number" },
			C: { l: "B12", r: "B12" },
			A0: { "next?": "A" },
			B0: { "next?": "B" },
		};
		for (let i = 1; i <= 12; i++) {
			definitions[`A${i}`] = { l: `A${i - 1}`, r: `A${i - 1}` };
			definitions[`B${i}`] = { l: `B${i - 1}`, r: `B${i - 1}` };
		}
		const $ = type.scope(definitions);
		expect($.type("A").extends("B | C")).toBe(false);
	});

	it("applies bounds through an alias to a nested described union", () => {
		const w = type("3<=number<=5 | 10<=number<=12").describe("n");
		const schema = type.scope({ N: w.or("20<=number<=30") }).type("N > 4");
		expect([5, 10, 25, 4, 31].map(schema.allows)).toEqual([true, true, true, false, false]);

		const mixed = type
			.scope({
				W: type("number % 2 | number % 3").describe("n"),
				More: "number % 5",
				N: "W | More",
			})
			.type("N > 4");
		expect([5, 6, 9, 4, 7].map(mixed.allows)).toEqual([true, true, true, false, false]);
	});

	it("keeps distinct object branches beside a described union across the lazy JIT swap", () => {
		const pair = type.or({ value: "string", kind: "'a'" }, { value: "string", kind: "'b'" });
		const schema = pair.describe("pair").or({ value: "number", kind: "'b'" });
		const input = { value: 2, kind: "b" } as const;
		for (let i = 0; i < JIT; i++) expect(schema(input)).toEqual(input);
		expect(schema.allows(input)).toBe(true);
		expect(schema.toJsonSchema()).toEqual({
			anyOf: [
				{
					anyOf: [
						type({ value: "string", kind: "'a'" }).toJsonSchema(),
						type({ value: "string", kind: "'b'" }).toJsonSchema(),
					],
					description: "pair",
				},
				type({ value: "number", kind: "'b'" }).toJsonSchema(),
			],
		});
	});

	it("compares, filters and distributes described unions by their individual branches", () => {
		const mode = type.enumerated("fast", "slow").describe("How to run.");
		const optional = mode.or("undefined");
		expect(optional.equals("'fast' | 'slow' | undefined")).toBe(true);
		expect(type("'fast' | 'slow' | undefined").equals(optional)).toBe(true);
		expect(optional.extends("string | undefined")).toBe(true);
		expect(optional.extends("string")).toBe(false);
		expect(mode.or("'fast'").toJsonSchema()).toEqual(mode.toJsonSchema());
		expect(optional.exclude("undefined").toJsonSchema()).toEqual(mode.toJsonSchema());
		expect(optional.extract("string").toJsonSchema()).toEqual(mode.toJsonSchema());
		expect(optional.exclude("'fast'").toJsonSchema()).toEqual({ const: "slow" });
		expect(optional.extract("'fast'").toJsonSchema()).toEqual({ const: "fast" });
		const distributed = optional.distribute(branch => branch.array());
		expect(distributed.allows(["fast", "fast"])).toBe(true);
		expect(distributed.allows(["slow"])).toBe(true);
		expect(distributed.allows([undefined])).toBe(true);
		expect(distributed.allows(["fast", "slow"])).toBe(false);
	});

	it.each(["Mode", "ModeAlias"])("filters and distributes described unions through the %s alias", alias => {
		const $ = type.scope({ Mode: type.enumerated("fast", "slow").describe("How to run."), ModeAlias: "Mode" });
		const schema = $.type.or(alias, "undefined");
		const extracted = schema.extract("'fast'");
		expect(extracted.allows("fast")).toBe(true);
		expect(extracted.allows("slow")).toBe(false);
		const excluded = schema.exclude("'fast'");
		expect(excluded.allows("fast")).toBe(false);
		expect(excluded.allows("slow")).toBe(true);
		const defined = schema.exclude("undefined");
		expect(defined.allows(undefined)).toBe(false);
		expect(defined.toJsonSchema()).toMatchObject({
			$ref: `#/$defs/${alias}`,
			$defs: { Mode: { enum: ["fast", "slow"], type: "string", description: "How to run." } },
		});
		const distributed = schema.distribute(branch => branch.array());
		expect(distributed.allows(["fast", "fast"])).toBe(true);
		expect(distributed.allows(["slow"])).toBe(true);
		expect(distributed.allows([undefined])).toBe(true);
		expect(distributed.allows(["fast", "slow"])).toBe(false);
		const chained = defined.distribute(branch => branch.array());
		expect(chained.allows(["fast", "fast"])).toBe(true);
		expect(chained.allows(["slow"])).toBe(true);
		expect(chained.allows(["fast", "slow"])).toBe(false);
	});

	it("preserves both authored descriptions when combining two described enums", () => {
		const combined = type.enumerated("a", "b").describe("first").or(type.enumerated("b", "c").describe("second"));
		expect(combined.equals("'a' | 'b' | 'c'")).toBe(true);
		expect(combined.toJsonSchema()).toEqual({
			anyOf: [
				{ enum: ["a", "b"], type: "string", description: "first" },
				{ enum: ["b", "c"], type: "string", description: "second" },
			],
		});
	});

	it("preserves recursive object aliases when filtering and distributing unions", () => {
		const $ = type.scope({ Node: { value: "number", "next?": "Node" } });
		const schema = $.type.or("Node", "undefined");
		const ref = { $ref: "#/$defs/Node" };
		const defs = {
			Node: { type: "object", properties: { value: { type: "number" }, next: ref }, required: ["value"] },
		};
		const node = { value: 1, next: { value: 2 } };
		const invalid = { value: 1, next: { value: "two" } };
		const extracted = schema.extract("object");
		expect(extracted.allows(node)).toBe(true);
		expect(extracted.allows(invalid)).toBe(false);
		expect(extracted.toJsonSchema()).toEqual({ ...ref, $defs: defs });
		const distributed = schema.distribute(branch => branch.array());
		expect(distributed.allows([node])).toBe(true);
		expect(distributed.allows([invalid])).toBe(false);
		expect(distributed.toJsonSchema()).toMatchObject({
			anyOf: expect.arrayContaining([{ type: "array", items: ref }]),
			$defs: defs,
		});
	});

	it("checks morph determinacy against leaf branches of described unions", () => {
		const text = type("string").pipe(value => value.length);
		const number = type("number").pipe(value => value * 2);
		const pair = type.or(text, number).describe("Length or doubled number");
		const combined = pair.or(text);
		for (let i = 0; i < JIT; i++) {
			expect(combined("abc")).toBe(3);
			expect(combined(4)).toBe(8);
		}
		expect(() => pair.or(type("string").pipe(value => value.toUpperCase()))).toThrow("indeterminate");
	});
});

describe("embedded schemas", () => {
	it("morphs stepped sub-schemas inside parents and prefixes failures across the JIT swap", () => {
		const number = type("string").pipe(v => Number.parseInt(v, 10));
		const build = () => type({ meta: { port: number } });
		for (const result of everyStage(build, { meta: { port: "8080" } })) {
			expect(result).toEqual({ meta: { port: 8080 } });
		}
		for (const result of everyStage(build, { meta: { port: 8080 } })) {
			expect(error(result)[0].path).toEqual(["meta", "port"]);
		}
	});

	it("descends into the kind-matched union member across the JIT swap", () => {
		const item = type({ id: "string" });
		for (const result of everyStage(() => type("string").or(item.array()), [{}])) {
			expect(error(result)[0].path).toEqual([0, "id"]);
			expect(error(result).summary).toContain("missing");
		}
	});

	it("discriminates object members by literal properties", () => {
		const build = () => type({ op: "'move'", to: "string" }).or({ op: "'wait'", ms: "number" });
		for (const result of everyStage(build, { op: "wait", ms: "soon" })) {
			expect(error(result)[0].path).toEqual(["ms"]);
			expect(error(result).summary).toContain("a number");
		}
	});
});

it("indexes, iterates, maps and filters structured errors", () => {
	const schema = type({ port: "number.integer", host: "string" });
	const out = error(schema({ port: "80" }));
	const [entry] = out;
	expect(entry).toBe(out[0]);
	expect(out.map(e => e.path)).toEqual([["port"], ["host"]]);
	expect(out.filter(e => e.path.includes("port"))).toEqual([entry]);
	expect(out.summary.split("\n")).toEqual([
		expect.stringContaining("must be an integer"),
		expect.stringContaining("missing"),
	]);
});

describe("advanced ArkType compatibility", () => {
	it("resolves recursive scopes through the jitless Ark facade", () => {
		const { Node } = arkScope({ Node: { value: "number", "next?": "Node" } }, { jitless: true }).export();
		expect(Node.allows({ value: 1, next: { value: 2 } })).toBe(true);
		expect(error(Node({ value: 1, next: { value: "two" } }))[0].path).toEqual(["next", "value"]);
	});

	it("resolves utility generics, modules, and runtime generic arguments", () => {
		const { Directory, Public, Maybe } = type
			.scope({
				User: { name: "string", age: "number" },
				Directory: "Record<string, User>",
				Public: "Pick<User, 'name'>",
				Maybe: "Partial<User>",
			})
			.export();
		expect(Directory.allows({ lead: { name: "Ada", age: 19 } })).toBe(true);
		expect(Directory.allows({ lead: { name: "Ada" } })).toBe(false);
		expect(Public.allows({ name: "Ada" })).toBe(true);
		expect(Maybe.allows({})).toBe(true);
		expect(type.module({ Name: "string", User: { name: "Name" } }).User.allows({ name: 1 })).toBe(false);
		const box = type.generic("<value>", { value: "value" })("number");
		expect(box.allows({ value: 2 })).toBe(true);
		expect(box.allows({ value: "2" })).toBe(false);
	});

	it.each([
		["d'2024-01-02'", "2024-01-02", true],
		["d'2024-01-02'", "2024-01-03", false],
		["Date >= d'2024-01-01'", "2024-01-01", true],
		["Date >= d'2024-01-01'", "2023-12-31", false],
	] as const)("validates %s against %s before and after JIT", (definition, date, allowed) => {
		for (const result of everyStage(() => type(definition), new Date(date))) {
			expect(result).toEqual(allowed ? new Date(date) : expect.any(OmpErrors));
		}
	});

	it("supports disjointness-aware intersections and semantic comparison", () => {
		const bounded = type("number > 0").and("number < 3");
		expect(bounded(2)).toBe(2);
		expect(bounded(0)).toBeInstanceOf(OmpErrors);
		expect(type("'a' | 'b'").and("'b' | 'c'")("b")).toBe("b");
		const stringSchema = type.raw("string");
		const and = Reflect.get(stringSchema, "and");
		if (typeof and !== "function") throw new Error("schema is missing and()");
		expect(() => Reflect.apply(and, stringSchema, ["number"])).toThrow("unsatisfiable");
		expect(type("0 < number <= 3600").equals(type("number > 0").and("number <= 3600"))).toBe(true);
		expect(type("number.integer > 0").extends("number")).toBe(true);
		expect(type("'a' | 'b'").overlaps("'b' | 'c'")).toBe(true);
		expect(type("string").overlaps("number")).toBe(false);
	});

	it("maps and selects structural nodes and distributes unions", () => {
		const object = type({ name: "string", "age?": "number" });
		expect(object.props.map(prop => [prop.kind, prop.key])).toEqual([
			["required", "name"],
			["optional", "age"],
		]);
		const renamed = object.map(prop => (prop.key === "name" ? { ...prop, key: "label" } : []));
		expect(renamed({ label: "Ada" })).toEqual({ label: "Ada" });
		expect(
			type("'red' | 'blue'")
				.select("unit")
				.map(node => node.unit),
		).toEqual(["red", "blue"]);
		const distributed = type("'a' | 'b'").distribute(branch => branch.array());
		expect(distributed(["a"])).toEqual(["a"]);
		expect(distributed(["c"])).toBeInstanceOf(OmpErrors);
	});

	it("exposes nested keyword parsers and configurable error codes", () => {
		expect(type.string.date.iso.parse("2024-01-02")).toEqual(new Date("2024-01-02"));
		expect(type.parse.url("https://omp.sh")).toEqual(new URL("https://omp.sh"));
		const build = () =>
			type({
				user: {
					age: type("number >= 18").configure({
						expected: context => `expected:${context.code}`,
						message: context => `${context.path.join("/")}: ${context.problem}`,
					}),
				},
			});
		for (const result of everyStage(build, { user: { age: 10 } })) {
			const out = error(result);
			expect(out[0].code).toBe("min");
			expect(out.summary).toContain("user/age: must be expected:min");
			expect(Object.keys(out.byPath)).toEqual(["user.age"]);
		}
	});
});

describe("Standard Schema V1", () => {
	it("validates synchronously with morphs and path-aware issues", () => {
		const s = type({ port: "string.integer.parse", name: "string" });
		const std = s["~standard"];
		expect(std.version).toBe(1);
		expect(std.vendor).toBe("omptype");
		expect(std.validate({ port: "8080", name: "api" })).toEqual({ value: { port: 8080, name: "api" } });
		const failed = std.validate({ port: "8080", name: 42 });
		if (failed instanceof Promise || failed.issues === undefined) throw new Error("expected sync failure");
		expect(failed.issues[0].path).toEqual(["name"]);
		expect(failed.issues[0].message).toContain("a string");
	});

	it("materializes root defaults for undefined input at the standard boundary", () => {
		const staticDefault = type.string.default("dev");
		expect(staticDefault["~standard"].validate(undefined)).toEqual({ value: "dev" });
		expect(staticDefault(undefined)).toBe("dev");
		expect(staticDefault("prod")).toBe("prod");
		expect(staticDefault(5)).toBeInstanceOf(OmpErrors);

		// Factory defaults run per call — distinct instances each time.
		const factoryDefault = type("string[]").default(() => []);
		const first = factoryDefault(undefined);
		const second = factoryDefault(undefined);
		expect(first).toEqual([]);
		expect(first).not.toBe(second);
	});
});

describe("type.withJsonSchema", () => {
	it("emits the override verbatim even when embedded, and still validates", () => {
		const raw = { type: "string", enum: ["a", "b"], "x-vendor": true };
		const inner = type.withJsonSchema(
			type.unknown.narrow(v => v === "a" || v === "b"),
			raw,
		);

		expect(inner.toJsonSchema()).toEqual(raw);
		const object = type({ mode: inner });
		expect((object.toJsonSchema().properties as Record<string, unknown>).mode).toEqual(raw);

		expect(inner("a")).toBe("a");
		expect(inner("c")).toBeInstanceOf(OmpErrors);
		expect(object({ mode: "b" })).toEqual({ mode: "b" });
		expect(object({ mode: "c" })).toBeInstanceOf(OmpErrors);
	});

	it("rejects defaults and output-changing morphs", () => {
		expect(() => type.withJsonSchema(type.string.default("fallback"), { type: "string" })).toThrow(
			"cannot wrap schemas with defaults or output-changing morphs",
		);
		expect(() =>
			type.withJsonSchema(type("string.integer.parse"), {
				type: "string",
				pattern: "^[0-9]+$",
			}),
		).toThrow("cannot wrap schemas with defaults or output-changing morphs");
	});
});
