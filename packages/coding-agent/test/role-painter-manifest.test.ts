import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	readPluginRolePainterDeclarations,
	rolePainterDeclarationsFromManifest,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/role-painter-manifest";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("rolePainterDeclarationsFromManifest", () => {
	it("reads valid omp/pi entries and drops malformed ones", () => {
		expect(
			rolePainterDeclarationsFromManifest({
				rolePainters: [
					{ kind: "card", role: "omp.welcome" },
					{ kind: "card", role: "group", prefix: true },
					{ kind: "", role: "empty-kind" },
					{ kind: "card", role: "  " },
					"nope",
					null,
				],
			}),
		).toEqual([
			{ kind: "card", role: "omp.welcome", prefix: false },
			{ kind: "card", role: "group", prefix: true },
		]);
		expect(rolePainterDeclarationsFromManifest(undefined)).toEqual([]);
		expect(rolePainterDeclarationsFromManifest({ rolePainters: "card" })).toEqual([]);
	});
});

describe("readPluginRolePainterDeclarations", () => {
	it("reads enabled installed plugin manifests and skips disabled or scoped-broken ones", async () => {
		using dir = TempDir.createSync("omp-role-painter-manifest-");
		const write = async (file: string, body: unknown) => {
			const target = path.join(dir.path(), file);
			await Bun.write(target, JSON.stringify(body));
		};
		await write("node_modules/plugin-a/package.json", {
			name: "plugin-a",
			version: "1.0.0",
			omp: { rolePainters: [{ kind: "card", role: "omp.welcome" }] },
		});
		await write("node_modules/disabled/package.json", {
			name: "disabled",
			version: "1.0.0",
			pi: { rolePainters: [{ kind: "card", role: "omp.welcome" }] },
		});
		await write("node_modules/@scope/plugin-b/package.json", {
			name: "@scope/plugin-b",
			version: "1.0.0",
			omp: { rolePainters: [{ kind: "card", role: "demo", prefix: true }] },
		});
		await write("omp-plugins.lock.json", { plugins: { disabled: { version: "1.0.0", enabled: false } } });

		const declarations = readPluginRolePainterDeclarations({ cwd: dir.path(), roots: [dir.path()] });
		expect(declarations).toEqual([
			{ kind: "card", role: "omp.welcome", prefix: false },
			{ kind: "card", role: "demo", prefix: true },
		]);
	});

	it("finds the project's nearest .omp/plugins root without an explicit roots list", async () => {
		using dir = TempDir.createSync("omp-role-painter-project-");
		const projectRoot = path.join(dir.path(), ".omp", "plugins");
		const project = path.join(dir.path(), "packages", "app");
		const write = async (file: string, body: unknown) => {
			const target = path.join(projectRoot, file);
			await Bun.write(target, JSON.stringify(body));
		};
		await write("node_modules/plugin-a/package.json", {
			name: "plugin-a",
			version: "1.0.0",
			omp: { rolePainters: [{ kind: "card", role: "omp.welcome" }] },
		});
		// `Bun.write` is async; sweep file creation through the event loop before reading.
		await Bun.write(
			path.join(projectRoot, "node_modules", "plugin-a", "package.json"),
			JSON.stringify({
				name: "plugin-a",
				version: "1.0.0",
				omp: { rolePainters: [{ kind: "card", role: "omp.welcome" }] },
			}),
		);
		const declarations = readPluginRolePainterDeclarations({ cwd: project });
		expect(declarations).toContainEqual({ kind: "card", role: "omp.welcome", prefix: false });
	});
});
