/**
 * `PluginManager.install` must be idempotent for npm specs (issue #12296):
 * `bun install` appends a manifest edge rather than replacing it, so
 * reinstalling over a stale entry leaves duplicate keys and the next install
 * dies with DependencyLoop. The manager prunes the edge first; the mocked
 * `bun install` below faithfully appends, so a missing prune surfaces as two
 * keys in the raw manifest text.
 */
import { describe, expect, test } from "bun:test";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import { mockSpawn, usePluginEnv, writePackage } from "./helpers/tcodingagen39-plugin-install";

const manifestText = (edges: string[]) =>
	`{\n  "name": "omp-plugins",\n  "private": true,\n  "dependencies": {\n${edges.join(",\n")}\n  }\n}\n`;

describe("PluginManager.install npm idempotency", () => {
	const env = usePluginEnv();

	test.each([
		["a stale entry", [`    "pi-lens": "v4.1.6"`]],
		["a pre-duplicated manifest", [`    "pi-lens": "npm:pi-lens"`, `    "pi-lens": "v4.1.6"`]],
		// Malformed full-spec key left by an earlier upgrade.
		["a full-spec key", [`    "npm:pi-lens@4.1.6": "npm:pi-lens@4.1.6"`, `    "pi-lens": "npm:pi-lens@4.1.6"`]],
	])("reinstalling over %s leaves exactly one pi-lens edge", async (_label, edges) => {
		await Bun.write(env.pkgJson, manifestText(edges));
		// Faithful `bun install`: the new edge is appended; pre-existing keys survive verbatim.
		mockSpawn(env, async () => {
			const current = (await Bun.file(env.pkgJson).json()) as { dependencies?: Record<string, string> };
			const kept: string[] = [];
			for (const key in current.dependencies) {
				kept.push(`    ${JSON.stringify(key)}: ${JSON.stringify(current.dependencies[key])}`);
			}
			await Bun.write(env.pkgJson, manifestText([...kept, `    "pi-lens": "npm:pi-lens@4.2.0"`]));
			await writePackage(env, "pi-lens", { version: "4.2.0" });
		});

		const result = await new PluginManager(env.root).install("npm:pi-lens@4.2.0");

		expect(result.name).toBe("pi-lens");
		const raw = await Bun.file(env.pkgJson).text();
		expect(raw.split('"pi-lens":').length - 1).toBe(1);
		expect(JSON.parse(raw).dependencies).toEqual({ "pi-lens": "npm:pi-lens@4.2.0" });
	});
});
