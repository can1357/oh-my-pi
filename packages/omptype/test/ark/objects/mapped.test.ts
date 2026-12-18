import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";
import type { Eq } from "../type-assert";

const Original = type({ "foo?": "string", bar: "number", baz: { inner: "string" } });

it("change values", () => {
	const T = Original.map(prop => {
		if (prop.key === "foo") {
			return { key: prop.key, value: prop.value.array().atLeastLength(1) };
		}
		if (prop.key === "bar") {
			return { key: prop.key, value: prop.value.or("null") };
		}
		if (prop.key === "baz") {
			return {
				key: prop.key,
				value: prop.value.and({
					intersectedInner: "number",
				}),
			};
		}
		return prop;
	});

	const Expected = type({
		"foo?": "string[] >= 1",
		bar: "number | null",
		baz: { inner: "string", intersectedInner: "number" },
	});

	const _type3: Eq<typeof T, typeof Expected> = true;
	expect(T.json).toEqual(Expected.json);
});

it("infer method output", () => {
	type ExpectedKey<t = type<object>> =
		| propValueOf<{
				[
					k in keyof t as t[k] extends Fn<never, type.Any>
						? [t[k]] extends [Fn<never, anyOrNever>]
							? never
							: k
						: never
				]: k;
		  }>
		| "to"
		| "get"
		| "pipe";

	const Base = type({ base: "1" });

	type Base = typeof Base.infer;

	const brand = Base.brand("brand");

	const filterFn = (_v: Base): _v is Base & { filter: 1 } => true;
	const narrowFn = (_v: Base): _v is Base & { narrow: 1 } => true;
	const pipeFn = () => ({ pipe: 1 });

	const Expected = type({
		and: { base: "1", and: "1" },
		array: Base.array(),
		as: Base.as<{ as: 1 }>(),
		brand,
		configure: Base.configure({ description: "" }),
		describe: Base.describe(""),
		exclude: { exclude: "1" },
		extract: { extract: "1" },
		filter: [Base, ":", filterFn],
		get: "1",
		keyof: "'base'",
		map: { base: "2" },
		merge: { base: "1", merge: "1" },
		narrow: [Base, ":", narrowFn],
		omit: {},
		onDeepUndeclaredKey: { "+": "reject", base: "1" },
		onUndeclaredKey: { "+": "reject", base: "1" },
		or: [Base, "|", { or: "1" }],
		partial: { "base?": "1" },
		pick: { pick: "1" },
		pipe: [Base, "=>", pipeFn],
		readonly: Base.readonly(),
		required: { base: "1", required: "1" },
		to: { base: "1", to: "1" },
	});

	const mapped = type({ base: Base }).map(prop => {
		const { value } = prop;
		const field = <const K extends string, V>(key: K, value: V) => ({ ...prop, key, value });
		return [
			field("and", value.and({ and: "1" })),
			field("array", value.array()),
			field("as", value.as<{ as: 1 }>()),
			field("brand", value.brand("brand")),
			field("configure", value.configure({ description: "" })),
			field("describe", value.describe("")),
			field("exclude", value.or({ exclude: "1" }).exclude(Base)),
			field("extract", value.or({ extract: "1" }).extract({ extract: "1" })),
			field("filter", value.filter(filterFn)),
			field("get", value.get("base")),
			field("keyof", value.keyof()),
			field(
				"map",
				value.map(inner => ({ ...inner, value: type("2") })),
			),
			field("merge", value.merge({ merge: "1" })),
			field("narrow", value.narrow(narrowFn)),
			field("omit", value.omit("base")),
			field("onDeepUndeclaredKey", value.onDeepUndeclaredKey("reject")),
			field("onUndeclaredKey", value.onUndeclaredKey("reject")),
			field("or", value.or({ or: "1" })),
			field("partial", value.partial()),
			field("pick", value.and({ pick: "1" }).pick("pick")),
			field("pipe", value.pipe(pipeFn)),
			field("readonly", value.readonly()),
			field("required", value.and({ "required?": "1" }).required()),
			field("to", value.to({ to: "1" })),
		] as const;
	});

	const _keys: Eq<keyof typeof mapped.infer, ExpectedKey> = true;
	const _type5: Eq<typeof mapped.t, typeof Expected.t> = true;
});

it("filter and split values", () => {
	const getInner = (data: typeof Original.infer.baz) => data.inner;

	const T = Original.map(prop => {
		if (prop.key === "bar") return [];

		if (prop.key === "baz") return [prop, { key: "fromBaz" as const, value: prop.value.pipe(getInner) }];
		return prop;
	});

	const Expected = type({
		"foo?": "string",
		baz: { inner: "string" },
		fromBaz: Original.get("baz").pipe(getInner),
	});

	const _type7: Eq<typeof T, typeof Expected> = true;
	expect(T.json).toEqual(Expected.json);
});

it("change optionality", () => {
	const Original = type({ "foo?": "string", bar: "number", baz: "boolean" });

	const T = Original.map(prop => {
		if (prop.key === "foo") return { kind: "required", key: "foo", value: prop.value } as const;
		if (prop.key === "bar") return { kind: "optional", key: "bar", value: prop.value } as const;

		return prop;
	});

	const Expected = type({ foo: "string", "bar?": "number", baz: "boolean" });

	const _type9: Eq<typeof T, typeof Expected> = true;
	expect(T.json).toEqual(Expected.json);
});

it("modify default", () => {
	const Original = type({ foo: "string = 'foo'", "bar?": "number" });

	const _type11: Eq<typeof Original.infer, { foo: string; bar?: number }> = true;
	expect(Original({})).toEqual({ foo: "foo" });

	const T = Original.map(prop => {
		if (prop.key === "foo") {
			return {
				...prop,
				default: `${prop.default}t` as const,
			};
		}
		return prop;
	});

	const _type13: Eq<typeof T.infer, { bar?: number; foo: string }> = true;
	expect(T({})).toEqual({ foo: "foot" });
});
