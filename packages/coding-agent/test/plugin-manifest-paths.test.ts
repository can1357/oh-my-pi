import { expect, it } from "bun:test";
import {
	resolvePluginExtensionPaths,
	resolvePluginManifestEntries,
	resolvePluginToolPaths,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import type { InstalledPlugin, PluginManifest } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import { TempDir } from "@oh-my-pi/pi-utils";

function plugin(dir: TempDir, entries: Partial<PluginManifest>): InstalledPlugin {
	const name = "fixture-plugin";
	const version = "1.0.0";
	return {
		name,
		version,
		path: dir.path(),
		manifest: { name, version, ...entries },
		enabledFeatures: null,
		enabled: true,
	};
}

it("uses a tools directory's index instead of the declared extension modules", async () => {
	using dir = TempDir.createSync("@omp-manifest-paths-");
	const entries = { extensions: ["./ext.ts"], tools: "." };
	await Bun.write(
		dir.join("package.json"),
		JSON.stringify({ name: "fixture-plugin", version: "1.0.0", omp: entries }),
	);
	await Bun.write(dir.join("index.ts"), "export default {};");
	await Bun.write(dir.join("ext.ts"), "export default function () {};");
	const installed = plugin(dir, entries);
	expect(resolvePluginToolPaths(installed)).toEqual([dir.join("index.ts")]);
	expect(resolvePluginExtensionPaths(installed)).toEqual([dir.join("ext.ts")]);
});

it("reports invalid manifest entries without aborting valid sibling resolution (#19569)", async () => {
	using dir = TempDir.createSync("@omp-manifest-paths-");
	await Bun.write(dir.join("index.js"), "export default function () {};");
	const installed = plugin(dir, { extensions: [{ path: "./index.js" }, null, "./index.js"] as unknown as string[] });
	expect(resolvePluginManifestEntries(installed, "extensions")).toEqual([
		{ entry: '{"path":"./index.js"}', resolvedPath: null },
		{ entry: "null", resolvedPath: null },
		{ entry: "./index.js", resolvedPath: dir.join("index.js") },
	]);
	expect(resolvePluginExtensionPaths(installed)).toEqual([dir.join("index.js")]);
});

it("does not fall back to an index when authoritative extension entries are missing", async () => {
	using dir = TempDir.createSync("@omp-manifest-paths-");
	await Bun.write(dir.join("extensions", "package.json"), JSON.stringify({ omp: { extensions: ["./missing.ts"] } }));
	await Bun.write(dir.join("extensions", "index.ts"), "export default function () {};");
	const installed = plugin(dir, { extensions: ["./extensions"] });
	expect(resolvePluginManifestEntries(installed, "extensions")).toEqual([
		{ entry: "./extensions", resolvedPath: null },
	]);
	expect(resolvePluginExtensionPaths(installed)).toEqual([]);
});
