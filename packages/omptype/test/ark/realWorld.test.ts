import { expect, it } from "bun:test";
import { scope, type Type, type } from "@oh-my-pi/omptype/ark";

// https://github.com/arktypeio/arktype/issues/915
it("time stub w/ private constructor", () => {
	const MockTimeStub = class TimeStub {};
	const types = scope({
		timeStub: ["instanceof", MockTimeStub],
		account: "clientDocument&accountData",
		clientDocument: { "id?": "string", "ts?": "timeStub" },
		accountData: { user: "user|timeStub", provider: "provider", providerUserId: "string" },
		user: { name: "string", "accounts?": "account[]" },
		provider: "'GitHub'|'Google'",
	}).export();

	const stub = new MockTimeStub();
	const valid = { user: stub, provider: "GitHub", providerUserId: "123", ts: stub };
	expect(types.account(valid)).toEqual(valid);
	expect(types.account({ ...valid, provider: "Other" }).toString()).toEqual(
		'provider must be "GitHub" or "Google" (was "Other")',
	);
});

// https://github.com/arktypeio/arktype/issues/898
it("multiple refinement errors", () => {
	const Schema = type({
		name: "string",
		email: "string.email",
		tags: "(string>=2)[]>=3",
		score: "number.integer>=0",
		"date?": "Date",
		"nospace?": /^\S*$/,
		extra: "string|null",
	});
	const out = Schema({ name: "Ok", email: "", tags: ["AB", "B"], score: -1, date: undefined, nospace: "One space" });
	expect(out.toString()).toEqual(`email must be an email address (was "")
tags must be at least length 3 (was 2)
score must be non-negative (was -1)
date must be a Date (was undefined)
nospace must be a string matching /^\\S*$/ (was "One space")
extra must be a string or null (was missing)`);
});

// https://github.com/arktypeio/arktype/issues/910
it("discrimination false negative", () => {
	const { union } = scope({
		a: { x: "'x1'", y: "'y1'", z: "string" },
		b: { x: "'x1'", y: "'y2'", z: "number" },
		c: { x: "'x2'", y: "'y3'", z: "string" },
		union: "a | b | c",
	}).export();
	const value: typeof union.infer = { x: "x2", y: "y3", z: "" };
	expect(union(value)).toEqual(value);
});

// https://github.com/arktypeio/arktype/issues/754
it("morph path", () => {
	const T = type({ key: type("string").pipe(type("3<=string<=4"), s => s.trim()) });
	expect(T({ key: "  This is too long  " }).toString()).toEqual("key must be at most length 4 (was 20)");
});

// https://github.com/arktypeio/arktype/issues/700
it("cross scope reference", () => {
	const A = type({ required: "boolean" });
	const B = scope({ A }).type({ a: "A" });
	const C = scope({ B }).type({ b: "B" });

	const valid = { b: { a: { required: true } } };
	expect(C(valid)).toEqual(valid);
	expect(C({ b: { a: {} } }).toString()).toEqual("b.a.required must be boolean (was missing)");
});

it("infers morphs at nested paths", () => {
	const parseBigint = type("string", "=>", (s, ctx) => {
		try {
			return BigInt(s);
		} catch {
			return ctx.error("a valid number");
		}
	});
	const Test = type({ group: { nested: { value: parseBigint } } });
	expect(Test({ group: { nested: { value: "5" } } })).toEqual({ group: { nested: { value: 5n } } });
});

it("nested pipe to validated output", () => {
	const validatedTrimString = type("string").pipe((s: string) => s.trim(), type("1<=string<=3"));
	const T = type({ "patient_id?": "string|null", "first_name?": validatedTrimString.or("null") });

	expect(T({ first_name: " Bob  " })).toEqual({ first_name: "Bob" });
	expect(T({ first_name: " John  " }).toString()).toEqual("first_name must be at most length 3 (was 4)");
	expect(T({ first_name: 5 }).toString()).toEqual("first_name must be a string or null (was a number)");
});

// https://github.com/arktypeio/arktype/issues/968
it("handles consecutive pipes", () => {
	const MyAssets = scope({
		Asset: { token: "string", amount: type("string").pipe(s => BigInt(s)) },
		Assets: { assets: "Asset[]>=1" },
	})
		.export()
		.Assets.pipe(o => ({ ...o, assets: Object.fromEntries(o.assets.map(a => [a.token, a.amount])) }));
	expect(MyAssets({ assets: [{ token: "a", amount: "1" }] })).toEqual({ assets: { a: 1n } });
});

it("more chained pipes/narrows", () => {
	const Amount = type("string", ":", (s, ctx) => Number.isInteger(Number(s)) || ctx.reject("number"))
		.pipe(s => BigInt(s))
		.narrow(() => true);
	const Token = type("7<string<=120")
		.pipe(s => s.toLowerCase())
		.narrow(() => true);
	const $ = scope({
		Asset: { token: Token, amount: Amount },
		Assets: () => $.type("Asset[]>=1").pipe(assets => assets),
	});
	expect($.export().Assets([{ token: "lovelace", amount: "5000000" }])).toEqual([
		{ token: "lovelace", amount: 5000000n },
	]);
});

it("regex index signature", () => {
	const test = scope({
		svgPath: /^\.\/([\da-f])+(-([\da-f])+)*\.svg$/,
		svgMap: { "[svgPath]": "string.digits" },
	}).export();
	expect(test.svgMap({ "./f.svg": "123", bar: 5 })).toEqual({ "./f.svg": "123", bar: 5 });
	expect(test.svgMap({ "./f.svg": "123a" }).toString()).toEqual('./f.svg must be only digits 0-9 (was "123a")');
});

it("standalone type from cyclic", () => {
	const types = scope({
		JsonSchema: "JsonSchemaArray|JsonSchemaNumber",
		JsonSchemaArray: { items: "JsonSchema", type: "'array'" },
		JsonSchemaNumber: { type: "'number'|'integer'" },
	}).export();
	const standalone = types.JsonSchemaArray.describe("standalone");
	const valid: typeof standalone.infer = { type: "array", items: { type: "array", items: { type: "number" } } };
	expect(standalone(valid)).toEqual(valid);
	expect(standalone({ type: "array", items: { type: "array" } }).toString()).toEqual(
		'items.items must be JsonSchema (was missing) or items.type must be "number" or "integer" (was "array")',
	);
});

it("more external cyclic scope references", () => {
	const box = scope({ box: { "box?": "box" } }).type("box|null");
	expect(box(null)).toEqual(null);
	expect(box({ box: { box: { box: {} } } })).toEqual({ box: { box: { box: {} } } });
	expect(box({ box: { box: { box: "whoops" } } })?.toString()).toEqual("box.box.box must be an object (was a string)");
});

it("morph with alias child", () => {
	const types = scope({
		ArraySchema: { "items?": "Schema" },
		Schema: "TypeWithKeywords",
		TypeWithKeywords: "ArraySchema",
	}).export();
	const T = types.Schema.pipe(o => JSON.stringify(o));
	expect(T({ items: {} })).toEqual('{"items":{}}');
	expect(T({ items: null }).toString()).toEqual("items must be an object (was null)");
});

it("terse missing key error", () => {
	const types = scope({
		Library: { sections: "Sections" },
		Sections: { "[string]": "Book[]" },
		Book: { isbn: "string", publisher: { id: "string" } },
	}).export();
	expect(types.Library({}).toString()).toEqual("sections must be Sections (was missing)");
});

it("narrowed quoted description", () => {
	const T = type("string")
		.narrow(() => true)
		.describe('This will "fail"');
	expect(T("ok")).toEqual("ok");
	expect(T(5).toString()).toEqual('must be This will "fail" (was a number)');
});

it("recursive reference from union", () => {
	const types = scope({
		TypeWithKeywords: "ArraySchema",
		Schema: "number|ArraySchema",
		ArraySchema: { "additionalItems?": "Schema" },
	}).export();
	const valid = { additionalItems: { additionalItems: 1 } };
	expect(types.ArraySchema(valid)).toEqual(valid);
	expect(types.ArraySchema({ additionalItems: "x" }).toString()).toEqual(
		"additionalItems must be a number or ArraySchema (was a string)",
	);
});

it("narrows nested morphs", () => {
	const Fee = type({ amount: type("string").pipe(s => BigInt(s)) }).narrow(fee => typeof fee.amount === "bigint");
	expect(type({ fee: Fee }).assert({ fee: { amount: "5" } })).toEqual({ fee: { amount: 5n } });
});

// https://github.com/arktypeio/arktype/issues/1037
it("can morph an optional key", () => {
	const T = type({ "optionalKey?": ["string", "=>", x => x.toLowerCase()] });
	expect(T({})).toEqual({});
	expect(T({ optionalKey: "FOO" })).toEqual({ optionalKey: "foo" });
});

it("can narrow output of a piped union", () => {
	const validatePositiveBigint = (b: bigint) => b > 0n;
	const Amount = type("string|number")
		.pipe((v: string | number) => BigInt(v))
		.narrow(validatePositiveBigint);
	expect(Amount("1000")).toEqual(1000n);
	expect(Amount("-5").toString()).toEqual("must be valid according to validatePositiveBigint (was -5n)");
});

it("nested 'and' chained from morph on optional", () => {
	const validatedTrimString = type("string").pipe(s => s.trim(), type("1<=string<=3"));
	const T = type({ "first_name?": validatedTrimString.and("unknown") });
	expect(T({ first_name: " ok " })).toEqual({ first_name: "ok" });
	expect(T({ first_name: " toolong " }).toString()).toEqual("first_name must be at most length 3 (was 7)");
});

it("cyclic narrow in scope", () => {
	const root = scope({
		file: { type: "'file'", name: "string" },
		directory: {
			type: "'directory'",
			name: "string",
			children: ["root[]", ":", (v, ctx) => new Set(v.map(f => f.name)).size === v.length || ctx.mustBe("unique")],
		},
		root: "file|directory",
	}).resolve("root");
	const file = { type: "file", name: "a" };
	expect(root({ type: "directory", name: "d", children: [file] })).toEqual({
		type: "directory",
		name: "d",
		children: [file],
	});
	expect(root({ type: "directory", name: "d", children: [file, file] })).toBeInstanceOf(type.errors);
});

// https://github.com/arktypeio/arktype/discussions/1080#discussioncomment-10247616
it("pipe to discriminated morph union", () => {
	const scheduled = { id: "string.integer.parse", calendarID: "string.integer.parse" } as const;
	const Single = type({ action: "'order.completed'" }).or({ action: "'scheduled'", ...scheduled });
	const Inner = type({ action: "'order.completed'" }).or({ action: "'scheduled' | 'canceled'", ...scheduled });
	const input = JSON.stringify({ action: "scheduled", id: "1", calendarID: "1" });
	const out = type("string.json.parse").pipe(Single)(input);
	const expected = { action: "scheduled", id: 1, calendarID: 1 };
	expect(out).toEqual(expected);
	expect(type("string.json.parse").pipe(Inner)(input)).toEqual(expected);
});

it("discriminated union error", () => {
	const C = type({ city: "string", "+": "reject" }).pipe(o => ({ ...o, type: "city" }));
	const N = type({ name: "string", "+": "reject" }).pipe(o => ({ ...o, type: "name" }));
	expect(C.or(N)({ city: "foo", name: "foo" }).toString()).toEqual(
		'name must be removed (was "foo") or city must be removed (was "foo")',
	);
});

it("array intersection with object literal", () => {
	const T = type({ name: "string" }).and("string[]");
	const valid = Object.assign(["x"], { name: "box" });
	expect(T(valid)).toEqual(valid);
	expect(T(["x"]).toString()).toEqual("name must be a string (was missing)");
});

it("tuple or morph inference", () => {
	const T = type(["string", "string"]).or(["null", "=>", () => undefined]);
	expect(T(["a", "b"])).toEqual(["a", "b"]);
	expect(T(null)).toBeUndefined();
});

it("scoped discrimnated union", () => {
	// each piece (both object schemas, `type` keys, boolean branch, BaseSchema reference) is needed to reproduce
	const JsonSchema = scope({
		TypeWithNoKeywords: { type: "'boolean'|'null'" },
		TypeWithKeywords: "ArraySchema|ObjectSchema",
		"#BaseSchema": "boolean|TypeWithNoKeywords",
		ArraySchema: { "additionalItems?": "BaseSchema", type: "'array'" },
		ObjectSchema: { type: "'object'" },
	}).export();
	const valid = { type: "array", additionalItems: { type: "boolean" } };
	expect(JsonSchema.TypeWithKeywords(valid)).toEqual(valid);
	expect(JsonSchema.TypeWithKeywords({ type: "array", additionalItems: { type: "whoops" } }).toString()).toEqual(
		'additionalItems.type must be "boolean" or "null" (was "whoops")',
	);
});

// https://github.com/arktypeio/arktype/issues/1127
it("keys can overlap with RegExp", () => {
	const MaybeEmpty = type("<t>", "t|undefined|null");
	const ApiSchema = type({
		ref: MaybeEmpty("string"),
		source: type("string | null"),
		lastIndex: type("string | null"),
	});
	const valid = { ref: undefined, source: "web", lastIndex: null };
	expect(ApiSchema(valid)).toEqual(valid);
});

it("error on bounded liftArray", () => {
	// @ts-expect-error
	expect(() => type("2 < Array.liftFrom<string> < 4")).toThrow(
		'cannot bound morph in "2 < Array.liftFrom<string> < 4"',
	);
});

it("can extract proto Node at property", () => {
	const D = type("Date");
	const T = type({ last_updated: D }).get("last_updated");
	expect(T.extends(D)).toEqual(true);
});

it("piped through Type", () => {
	const Letters = type("'a'|'b'|'c'");
	const Letter = type("string").pipe(s => Letters(s));
	expect(Letter("d").toString()).toEqual('must be "a", "b" or "c" (was "d")');
});

it(".in types are always unionable", () => {
	const MorphArrayMorph = type("string")
		.pipe(e => e)
		.array()
		.pipe(e => e);
	expect(MorphArrayMorph.in.or(type("string[]").in)(["str"])).toEqual(["str"]);
});

it("intersecting unknown with piped type preserves identity", () => {
	const Base = type({ foo: type("string").pipe(() => 123) })
		.pipe(c => c)
		.to({ foo: "123" });
	expect(Base({ foo: "x" })).toEqual({ foo: 123 });
	expect(Base.and("unknown")({ foo: "x" })).toEqual({ foo: 123 });
});

it("index signature union intersection with default", () => {
	const T = type({ storeA: "Record<string, string>" })
		.or({ storeB: { foo: "Record<string, string>" } })
		.and({ ext: ["string", "=", ".txt"] });
	expect(T({ storeA: { a: "ok" } })).toEqual({ storeA: { a: "ok" }, ext: ".txt" });
	expect(T({ storeB: { foo: { a: "ok" } } })).toEqual({ storeB: { foo: { a: "ok" } }, ext: ".txt" });
	expect(T({ storeA: { a: 5 } }).toString()).toContain("storeA.a");
});

it("union with length constraint", () => {
	const Feedback = type({ contact: "string.email | string == 0" });
	expect(Feedback({ contact: "" })).toEqual({ contact: "" });
	expect(Feedback({ contact: "me@example.com" })).toEqual({ contact: "me@example.com" });
	expect(Feedback({ contact: "invalid" }).toString()).toContain("contact");
});

it("deleted undeclared keys: allowed in input, rejected in output", () => {
	const T = type({ foo: "string" }).onUndeclaredKey("delete");
	const extras = { foo: "hi", bar: 3 };
	expect(T(extras)).toEqual({ foo: "hi" });
	expect(T.allows(extras)).toEqual(true);
	expect(T.in(extras)).toEqual(extras);
	expect(T.out(extras).toString()).toEqual("bar must be removed");
});

// https://github.com/arktypeio/arktype/issues/1274
it("fail on non-discriminable union of objects with onUndeclaredKey: delete", () => {
	const Point2d = type({ x: "number", y: "number", "+": "delete" });
	const Point3d = type({ x: "number", y: "number", z: "number", "+": "delete" });
	expect(() => Point2d.or(Point3d)).toThrow("an unordered union with overlapping morph inputs is indeterminate");
});

// https://github.com/arktypeio/arktype/issues/1266
it.each([
	["number", { times: 0.0, version: 2 }],
	["number[]", { times: [0.0], version: 2 }],
	["Record<string, number>", { times: { age: 7.3 }, version: 2 }],
	["Time", { times: { value: 0.0 }, version: 2 }],
	["Times", { times: { values: [0.0] }, version: 2 }],
] as const)("onUndeclaredKey intersection with overlapping %s field", (field, data) => {
	const types = type.module({
		Time: { value: "number" },
		Times: { values: "number[]" },
		V1: { times: field, "+": "reject" },
		V2: { times: field, version: "2", "+": "reject" },
		Model: "V2 | V1",
	} as const);
	expect(types.Model.assert(data)).toEqual(data);
});

// https://github.com/arktypeio/arktype/issues/1317
it("discriminated tuple/array union", () => {
	const TupleType = type(["number", "number"]);
	expect(TupleType.or(TupleType.array()).assert([[1, 2]])).toEqual([[1, 2]]);
	expect(TupleType.or(TupleType.array()).assert([1, 2])).toEqual([1, 2]);
});

it("doomed shirt example", () => {
	const urDOOMed = type({
		grouping: "(0 | (1 | (2 | (3 | (4 | 5)[])[])[])[])[]",
		nestedGenerics: "Exclude<0n | unknown[] | Record<string, unknown>, object>",
		"escapes\\?": "'a | b' | 'c | d'",
	});
	const valid = { grouping: [0], nestedGenerics: 0n, "escapes?": "a | b" } as const;
	expect(urDOOMed(valid)).toEqual(valid);
	expect(urDOOMed({ ...valid, nestedGenerics: {} }).toString()).toContain("nestedGenerics");
});

it("described input of morph", () => {
	const UserID = type("string")
		.describe("a userID")
		.pipe.try(s => ({ data: s }));
	expect(type({ id: UserID })({ iD: "typo, oops" }).toString()).toEqual("id must be a userID (was missing)");
});

// https://github.com/arktypeio/arktype/issues/1400
it("configured union message", () => {
	const Schema = type('"abc" | "cde"').configure({ message: () => "hello world" });
	expect(Schema("efg").toString()).toEqual("hello world");
});

it("allows morph union with non-overlapping root objects", () => {
	const Quality = type("1 | 2 | 3 | 4 |5");
	const MasterSkinItem = type({
		"+": "reject",
		type: "'skin'",
		masterItem: "true",
		skin: "string",
		minPrice: "number.integer >=0",
		stattrakAvailable: "boolean = false",
		qualities: Quality.array().or(["null"]),
	});
	const SkinItem = type({
		"+": "reject",
		type: "'skin'",
		skin: "string",
		"weight?": "number",
		stattrak: "boolean = false",
		quality: Quality.optional(),
	});
	const Skinish = MasterSkinItem.or(SkinItem);
	const master = { type: "skin", masterItem: true, skin: "blue", minPrice: 1, qualities: [1] };
	expect(Skinish(master)).toEqual({ ...master, stattrakAvailable: false });
	expect(Skinish({ type: "skin", skin: "blue" })).toEqual({ type: "skin", skin: "blue", stattrak: false });
});

it("allows inferring a schema in a generic wrapper function when the type uses Default", () => {
	function viaType<TSchema extends Record<string, any>>(schema: Type<TSchema, {}>): (typeof schema)["infer"] {
		return schema.assert({ hello: "world" });
	}
	function viaAny<schema extends type.Any<Record<string, any>>>(schema: schema) {
		return schema.assert({ hello: "world" });
	}
	const schema = type({ hello: type("string").pipe(s => s === "world"), goodbye: "string='blah'" });
	expect(viaType(schema)).toEqual({ hello: true, goodbye: "blah" });
	expect(viaAny(schema)).toEqual({ hello: true, goodbye: "blah" });
});

it("reports all string.date errors", () => {
	const out = type({ date1: "string.date", date2: "string.date" })({ date1: "", date2: "" });
	if (!(out instanceof type.errors)) throw new Error("expected errors");
	expect(out.summary).toEqual(`date1 must be a parsable date (was "")
date2 must be a parsable date (was "")`);
});

// https://github.com/arktypeio/arktype/issues/1188
it("cyclic discriminated union issue 1", () => {
	const $ = scope({ Foo: { "oneOf?": "Bar[]" }, Bar: "Foo" }).export();
	const baz = $.Bar.pipe((_value: object): type.Any | undefined => type("string"));
	// previously threw "TypeError: this.Foo1Apply is not a function"
	const r = baz({ oneOf: [{}] });
	expect(typeof r).toEqual("function");
	expect(r?.("ok")).toEqual("ok");
});

// https://github.com/arktypeio/arktype/issues/1367
it("cyclic discriminated union issue 2", () => {
	const { component } = type.module({
		flexbox: { type: "'flexbox'", items: "component" },
		tabsItem: { id: "string", title: "component", content: "component" },
		tabs: { type: "'tabs'", items: "tabsItem[]" },
		singleComponent: "string | flexbox | tabs",
		component: "singleComponent | singleComponent[]",
	});
	const value: typeof component.infer = { type: "tabs", items: [{ id: "tab-id", title: "tab-title", content: [] }] };
	expect(component(value)).toEqual(value);
});

// https://github.com/arktypeio/arktype/issues/1362
it("cyclic discriminated union with private alias", () => {
	const { component } = type.module({
		"#tabsItem": { id: "string", title: "component", content: "component" },
		tabs: { type: "'tabs'", items: "tabsItem[]" },
		component: "string | tabs",
	});
	// previously threw "TypeError: this.tabs1Apply is not a function"
	expect(component({ type: "tabs", items: [] })).toEqual({ type: "tabs", items: [] });
});

// https://github.com/arktypeio/arktype/issues/1209
it("cyclic discriminated union issue 3", () => {
	const $ = scope({ literal: '"foo"', record: { "[string]": "value" }, value: "literal|literal[]|record" }).export();
	expect($.value({})).toEqual({});
});

// https://github.com/arktypeio/arktype/issues/1284
it("cyclic discriminated union issue 4", () => {
	const types = scope({
		TypeX: { id: "string", "+": "reject" },
		TypeA: { label: "string", id: "string", "result?": "TypeA | TypeX", "+": "reject" },
		// previously failed with "result.label must be removed"
		TypeB: { label: "string", id: "string", "result?": "TypeB | TypeX | null", "+": "reject" },
	}).export();
	const data = { label: "hi", id: "C", result: { label: "A", id: "B" } };
	expect(types.TypeA(data)).toEqual(data);
	expect(types.TypeB(data)).toEqual(data);
});
