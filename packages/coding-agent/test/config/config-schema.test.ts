import { expect, it, test } from "bun:test";
import { validateJsonSchemaValue } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { CONFIG_SCHEMA_PATH, generateConfigSchema } from "../../scripts/gen-config-schema";
import configSchema from "../../src/config/config-schema.json" with { type: "json" };
import { all } from "../../src/config/registry";
import { reconcileYamlConfig } from "../../src/config/yaml-reconcile";

const accepts = (config: unknown): boolean => validateJsonSchemaValue(configSchema, config).success;

function configWith(segments: readonly string[], value: unknown): unknown {
	return segments.reduceRight((nested, segment) => ({ [segment]: nested }), value);
}

test("committed config-schema.json matches a fresh `bun run gen:config-schema`", async () => {
	expect(await Bun.file(CONFIG_SCHEMA_PATH).text()).toBe(generateConfigSchema());
});

test("the schema accepts every setting's default written out in config.yml", () => {
	const rejected = all()
		.filter(({ segments, definition }) => !accepts(configWith(segments, definition.default ?? null)))
		.map(setting => setting.id);
	expect(rejected).toEqual([]);
});

it.each([
	["a plain rule", { match: "make *", approval: "allow" }, true],
	["a rule scoped to a directory", { path: "~/work", match: "make *", approval: "allow" }, true],
	["nested rules in a scope", { paths: ["~/a"], patterns: [{ match: "x", approval: "deny" }] }, true],
	["a rule without its approval", { match: "make *" }, false],
	["a rule whose scope is left empty", { path: null, match: "x", approval: "deny" }, true],
	["nested rules without a scope", { patterns: [{ match: "x", approval: "deny" }] }, false],
	["a malformed nested rule", { path: "~/a", patterns: [{ match: "x" }] }, false],
	["an unknown key", { match: "x", approval: "allow", aproval: "deny" }, false],
])("bash.patterns: %s", (_name, rule, accepted) => {
	expect(accepts({ bash: { patterns: [rule] } })).toBe(accepted);
});

test("the schema accepts a file that holds only comments", () => {
	expect(accepts(Bun.YAML.parse("# yaml-language-server: $schema=x\n"))).toBe(true);
});

test("a new config file links its schema, and later saves keep the link", () => {
	const created = reconcileYamlConfig("config.yml", "", { modelRoles: { smol: "a/b" } });
	const header = created.slice(0, created.indexOf("\n"));
	expect(header).toBe(`# yaml-language-server: $schema=${configSchema.$id}`);
	const emptied = reconcileYamlConfig("config.yml", created, {});
	const refilled = reconcileYamlConfig("config.yml", emptied, { setupVersion: 3 });
	expect(refilled.split("\n")[0]).toBe(header);
	expect(Bun.YAML.parse(refilled)).toEqual({ setupVersion: 3 });
});
