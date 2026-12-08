import { describe, expect, it } from "bun:test";
import { OmpTypeError } from "../src/errors";
import { Type, type } from "../src/type";
import { object, string } from "../src/zod";
import { z } from "../src/zod";

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

const typedUser = z.object({
	name: z.string(),
	nickname: z.string().optional(),
	score: z.number().optional().default(10),
	tags: z.array(z.string()),
});
type _UserInference = Assert<
	Eq<z.infer<typeof typedUser>, { name: string; nickname?: string | undefined; score: number; tags: string[] }>
>;
const optionalText = z.string().optional();
type _OptionalInference = Assert<Eq<z.infer<typeof optionalText>, string | undefined>>;
const transformed = z.string().transform(value => value.length);
type _TransformInference = Assert<Eq<z.infer<typeof transformed>, number>>;
const nullableOptional = z.number().nullable().optional();
type _NullableOptionalInference = Assert<Eq<z.infer<typeof nullableOptional>, number | null | undefined>>;

function rejects(schema: { safeParse(input: unknown): { success: boolean } }, ...inputs: unknown[]): void {
	for (const input of inputs)
		expect({ input, success: schema.safeParse(input).success }).toEqual({ input, success: false });
}

describe("zod-like parsing", () => {
	it("exposes callable omptype schemas with JSON Schema metadata", () => {
		const schema = z.object({
			name: z.string().default("Ada"),
			website: z.string().url().describe("Public profile").optional(),
		});
		expect(schema).toBeInstanceOf(Type);
		expect(schema({ website: "https://omp.sh" })).toEqual({
			name: "Ada",
			website: "https://omp.sh",
		});
		expect(schema({ website: 42 })).toBeInstanceOf(type.errors);
		expect(schema.toJsonSchema()).toEqual({
			type: "object",
			properties: {
				name: { type: "string", default: "Ada" },
				website: { type: "string", format: "uri", description: "Public profile" },
			},
		});
		expect(object({ value: string().default("top-level export") }).parse({})).toEqual({
			value: "top-level export",
		});
	});

	it("reports nested issues through parse and safeParse", () => {
		const schema = z.object({ profile: z.object({ age: z.number().int().positive() }) });
		const input = { profile: { age: -1 } };
		expect(schema.safeParse(input)).toMatchObject({
			success: false,
			error: {
				message: expect.stringContaining("profile.age"),
				issues: [{ path: ["profile", "age"], message: expect.stringContaining("must be") }],
			},
		});
		expect(() => schema.parse(input)).toThrow("profile.age");
	});

	it("strips unknown keys by default while preserving supplied undefined optional values", () => {
		const base = z.object({ name: z.string().optional(), score: z.number().default(7) });
		const input = { name: undefined, extra: 1 };
		const expected = { name: undefined, score: 7 };
		expect(base.parse(input)).toEqual(expected);
		expect(base.strip().parse(input)).toEqual(expected);
		expect(base.passthrough().parse(input)).toEqual({ ...expected, extra: 1 });
		rejects(base.strict(), input);
		expect(z.object({ value: z.string() }).partial().parse({})).toEqual({});
		expect(z.string().default("fallback").parse(undefined)).toBe("fallback");
	});

	it("returns mapped values and catches parse, refinement and thrown transform failures", () => {
		const positive = z
			.number()
			.refine(value => value > 0, "a positive number")
			.transform(value => value * 2);
		expect(positive.safeParse(-1)).toMatchObject({
			success: false,
			error: { issues: [{ message: expect.stringContaining("a positive number") }] },
		});
		const schema = positive.catch(12);
		for (const [value, data] of [
			[3, 6],
			[-3, 12],
			["bad", 12],
		] as const) {
			expect(schema.safeParse(value)).toEqual({ success: true, data });
		}
		const thrown = z.string().transform((): string => {
			throw new Error("boom");
		});
		expect(thrown.catch("recovered").parse("x")).toBe("recovered");
	});

	it.each([
		["enum", z.enum(["queued", "done"]), ["queued"], ["failed"]],
		["union", z.union([z.literal(null), z.number()]), [null, 3], [false]],
	] as const)("discriminates %s values", (_name, schema, accepted, rejected) => {
		for (const value of accepted) expect(schema.safeParse(value)).toEqual({ success: true, data: value });
		rejects(schema, ...rejected);
	});

	it.each([
		["string", z.string().min(2).max(4), "good", ["x", "lengthy"]],
		["number", z.number().min(2).max(4), 3, [1, 5]],
		["array", z.array(z.boolean()).min(1).max(2), [true, false], [[], [true, false, true]]],
	] as const)("dispatches min and max by %s kind", (_name, schema, accepted, rejected) => {
		expect(schema.safeParse(accepted).success).toBe(true);
		rejects(schema, ...rejected);
	});

	it("keeps tighter constraints and rejects constraints on unsupported kinds", () => {
		rejects(z.number().min(3).min(2), 2.5);
		rejects(z.number().max(3).max(4), 3.5);
		rejects(z.number().min(3).positive(), 2);
		expect(() => z.boolean().min(1)).toThrow(OmpTypeError);
	});

	it("distinguishes positive, nonnegative, integer, nullable and optional values", () => {
		expect(z.number().int().nonnegative().parse(0)).toBe(0);
		rejects(z.number().int(), 1.5);
		rejects(z.number().positive(), 0);
		expect(nullableOptional.parse(null)).toBeNull();
		expect(nullableOptional.parse(undefined)).toBeUndefined();
	});

	it("validates explicit regex and enum keys and defaults to string keys", () => {
		const env = z.record(z.string().regex(/^[A-Z]+$/), z.string());
		expect(env.safeParse({ HOME: "/tmp" }).success).toBe(true);
		rejects(env, { home: "/tmp" }, { HOME: 1 });
		const flags = z.record(z.enum(["A", "B"]), z.boolean());
		expect(flags.safeParse({ A: true }).success).toBe(true);
		rejects(flags, { C: true });
		rejects(z.record(z.number()), { item: "bad" });
		expect(() => z.record(z.number() as never, z.string())).toThrow(OmpTypeError);
	});
});

describe("zod-like trim and superRefine", () => {
	it("checks constraints against trimmed strings regardless of order and trims defaults", () => {
		const trimmed = z.string().trim();
		for (const schema of [trimmed.min(2).max(3), z.string().min(2).max(3).trim()]) {
			expect(schema.parse("  abc  ")).toBe("abc");
			rejects(schema, "  a  ", "  abcd  ");
		}
		expect(trimmed.regex(/^omp$/).parse("  omp  ")).toBe("omp");
		rejects(trimmed.regex(/^omp$/), "  nope  ");
		expect(trimmed.url().parse("  https://omp.sh  ")).toBe("https://omp.sh");
		rejects(trimmed.url(), "  not-a-url  ");
		expect(z.object({ name: z.string().default(" omp ").trim() }).parse({})).toEqual({ name: "omp" });
	});

	it("supports custom and nested paths in superRefine issues", () => {
		const child = z.object({ age: z.number() }).superRefine(({ age }, ctx) => {
			if (age < 0) ctx.addIssue({ code: "custom", path: ["age"], message: "age must be nonnegative" });
		});
		const schema = z.object({ child });
		expect(schema.safeParse({ child: { age: 1 } }).success).toBe(true);
		expect(schema.safeParse({ child: { age: -1 } })).toMatchObject({
			success: false,
			error: { issues: [{ path: ["child", "age"], message: expect.stringContaining("age must be nonnegative") }] },
		});
	});

	it("validates transformed values rather than original input after trimming", () => {
		const trimmed = z.string().trim();
		const first = trimmed.transform(value => value.slice(0, 1));
		rejects(first.min(2), "long");
		rejects(first.max(0), "long");
		expect(
			trimmed
				.transform(() => 42)
				.regex(/^42$/)
				.safeParse("value").success,
		).toBe(false);
		expect(
			trimmed
				.transform(() => "not a url")
				.url()
				.safeParse("https://omp.sh").success,
		).toBe(false);
	});
});
