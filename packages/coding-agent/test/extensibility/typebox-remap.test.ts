import { describe, expect, it } from "bun:test";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { Type as TypeBoxShimType } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-typebox";
import { installLegacyPiSpecifierShim } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { loadLegacy, useFixtureDirs } from "../helpers/tcodingagen27";

// Bare `@sinclair/typebox` / `typebox` specifiers redirect to the omptype-backed shim, so legacy
// extensions work without TypeBox installed.
installLegacyPiSpecifierShim();
const writeDir = useFixtureDirs("omp-typebox-remap-");
type Schema = Record<string, unknown> & { safeParse(input: unknown): { success: boolean } };
const loadSource = async (source: string) =>
	loadLegacy<{ probe?: unknown; schema: Schema }>(await writeDir({ "index.ts": source }));
// JSON round-trip drops non-serialized memoization stamps.
const wireOf = (schema: Schema) =>
	JSON.parse(JSON.stringify(toolWireSchema({ name: "fixture", description: "", parameters: schema })));

describe("legacy-pi TypeBox remap", () => {
	it.each([
		["@sinclair/typebox", 'import { Type } from "@sinclair/typebox";\nexport const probe = Type;\n'],
		["minified typebox", 'import{Type}from"typebox";export const probe=Type;'],
	])("redirects %s imports to the in-repo shim", async (_label, prelude) => {
		const loaded = await loadSource(
			`${prelude}export const schema = Type.Object({ name: Type.String() }, { additionalProperties: false });`,
		);
		expect(loaded.probe).toBe(TypeBoxShimType);
		expect(loaded.schema.safeParse({ name: "ok" }).success).toBe(true);
		expect(loaded.schema.safeParse({}).success).toBe(false);
		expect(loaded.schema.safeParse({ name: "ok", extra: 1 }).success).toBe(false);
	});

	// `Type.Unsafe` is a first-class omptype schema, so a top-level Unsafe param is closed like any other.
	it("redirects bare typebox imports and closes a top-level Type.Unsafe tool param", async () => {
		const loaded = await loadSource(
			[
				'import { Type } from "typebox";',
				"export const probe = Type;",
				"export const schema = Type.Unsafe({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] });",
			].join("\n"),
		);
		expect(loaded.probe).toBe(TypeBoxShimType);
		expect(wireOf(loaded.schema)).toEqual({
			type: "object",
			properties: { path: { type: "string" } },
			required: ["path"],
			additionalProperties: false,
		});
	});

	it("preserves raw JSON Schema properties passed directly to Type.Object", async () => {
		const { schema } = await loadSource(
			'import { Type } from "typebox";\nexport const schema = Type.Object({ cfg: { type: "string", pattern: "^ok" }, label: Type.Optional(Type.String()) });',
		);
		expect(schema.safeParse({ cfg: "okay" }).success).toBe(true);
		expect(schema.safeParse({ cfg: "bad" }).success).toBe(false);
		expect(schema.safeParse({ cfg: { type: "string" } }).success).toBe(false);
		expect(wireOf(schema)).toEqual({
			type: "object",
			properties: { cfg: { type: "string", pattern: "^ok" }, label: { type: "string" } },
			required: ["cfg"],
			additionalProperties: false,
		});
	});
});
