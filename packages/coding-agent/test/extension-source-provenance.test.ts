import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	bindPreparedExtensions,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionAPI, LoadedSourceProvenance } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	__collectLegacyPiExtensionSourcesForTests,
	loadLegacyPiModuleWithSourceSnapshot,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { TempDir } from "@oh-my-pi/pi-utils";

const SOURCE_SENTINEL = "omp-provenance-source-sentinel-6d3f1c";
const LAZY_SENTINEL = "omp-provenance-lazy-sentinel-9a4b2e";

function sha256(text: string): string {
	return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

interface Binding {
	api: ExtensionAPI;
}

describe("extension loaded-source provenance", () => {
	let tempDir: TempDir;
	let cwd: string;
	let extDir: string;
	let entryPath: string;
	let memoryPath: string;
	let guardPath: string;
	let lazyPath: string;
	let bindingKey: string;
	let entryContent: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-ext-provenance-");
		cwd = tempDir.absolute();
		extDir = path.join(cwd, "ext");
		fs.mkdirSync(path.join(extDir, "hooks"), { recursive: true });
		entryPath = path.join(extDir, "index.ts");
		memoryPath = path.join(extDir, "native-memory.ts");
		guardPath = path.join(extDir, "hooks", "memory_guard.ts");
		lazyPath = path.join(extDir, "lazy.ts");
		bindingKey = `__omp_source_provenance_${crypto.randomUUID().replaceAll("-", "")}`;

		entryContent =
			`import { memory } from "./native-memory.ts";\n` +
			`import { guard } from "./hooks/memory_guard.ts";\n` +
			`export const entryLoaded = true;\n` +
			`export default function provenanceExtension(api) {\n` +
			`  Reflect.set(globalThis, ${JSON.stringify(bindingKey)}, { api, loadLazy: () => import("./lazy.ts") });\n` +
			`}\n`;
		fs.writeFileSync(entryPath, entryContent, "utf-8");
		fs.writeFileSync(memoryPath, `export const memory = ${JSON.stringify(SOURCE_SENTINEL)};\n`, "utf-8");
		fs.writeFileSync(guardPath, `export const guard = "guard-a";\n`, "utf-8");
		fs.writeFileSync(lazyPath, `export const lazy = ${JSON.stringify(LAZY_SENTINEL)};\n`, "utf-8");
	});

	afterEach(() => {
		Reflect.deleteProperty(globalThis, bindingKey);
		tempDir.removeSync();
	});

	function binding(): Binding {
		const value = Reflect.get(globalThis, bindingKey) as Binding | undefined;
		if (!value) throw new Error("extension factory did not expose its ExtensionAPI");
		return value;
	}

	function modulesOf(result: LoadedSourceProvenance) {
		return new Map(result.modules.map(module => [module.id, module]));
	}

	it("fingerprints the sources the import delivered, without paths or source text", async () => {
		const loaded = await loadExtensions([entryPath], cwd);
		expect(loaded.errors).toHaveLength(0);

		const result = binding().api.getLoadedSourceProvenance([
			"index.ts",
			"native-memory.ts",
			"hooks/memory_guard.ts",
			"lazy.ts",
			"missing.ts",
		]);

		expect(result.schemaVersion).toBe(1);
		expect(result.algorithm).toBe("sha256");
		expect(result.coverage).toBe("requested-modules");
		expect(typeof result.generation).toBe("string");
		expect(result.generation.length).toBeGreaterThan(0);

		const modules = modulesOf(result);
		expect(modules.get("index.ts")).toEqual({ id: "index.ts", status: "loaded", sha256: sha256(entryContent) });
		expect(modules.get("native-memory.ts")).toEqual({
			id: "native-memory.ts",
			status: "loaded",
			sha256: sha256(fs.readFileSync(memoryPath, "utf-8")),
		});
		expect(modules.get("hooks/memory_guard.ts")).toEqual({
			id: "hooks/memory_guard.ts",
			status: "loaded",
			sha256: sha256(fs.readFileSync(guardPath, "utf-8")),
		});

		// The lazy module is discovered by the graph walk but never evaluated by this import.
		const graph = await __collectLegacyPiExtensionSourcesForTests(entryPath);
		expect(graph.has(lazyPath)).toBe(true);
		expect(modules.get("lazy.ts")).toEqual({ id: "lazy.ts", status: "unknown" });
		expect(modules.get("missing.ts")).toEqual({ id: "missing.ts", status: "unknown" });

		const serialized = JSON.stringify(result);
		expect(serialized).not.toContain(SOURCE_SENTINEL);
		expect(serialized).not.toContain(LAZY_SENTINEL);
		expect(serialized).not.toContain(extDir);
	});

	it("keeps the import-time snapshot when disk changes before binding, and a real reload changes generation", async () => {
		const first = await loadExtensions([entryPath], cwd);
		expect(first.errors).toHaveLength(0);
		const apiA = binding().api;
		const a = apiA.getLoadedSourceProvenance(["native-memory.ts", "hooks/memory_guard.ts"]);
		const aModules = modulesOf(a);
		const generationA = a.generation;

		// Change the source on disk without re-importing: the prepared factory still
		// owns the bytes its import evaluated.
		const mutated = `export const memory = "memory-generation-b";\n`;
		fs.writeFileSync(memoryPath, mutated, "utf-8");

		await bindPreparedExtensions(first.preparedExtensions ?? [], cwd);
		const rebound = binding().api.getLoadedSourceProvenance(["native-memory.ts", "hooks/memory_guard.ts"]);
		expect(rebound.generation).toBe(generationA);
		expect(modulesOf(rebound)).toEqual(aModules);

		// The old binding keeps its own immutable snapshot after the disk edit.
		expect(modulesOf(apiA.getLoadedSourceProvenance(["native-memory.ts"])).get("native-memory.ts")).toEqual(
			aModules.get("native-memory.ts"),
		);

		// A real reload evaluates generation B and is distinguishable.
		const second = await loadExtensions([entryPath], cwd);
		expect(second.errors).toHaveLength(0);
		const b = binding().api.getLoadedSourceProvenance(["native-memory.ts", "hooks/memory_guard.ts"]);
		const bModules = modulesOf(b);
		expect(b.generation).not.toBe(generationA);
		expect(bModules.get("native-memory.ts")).toEqual({
			id: "native-memory.ts",
			status: "loaded",
			sha256: sha256(mutated),
		});
		expect(bModules.get("hooks/memory_guard.ts")).toEqual(aModules.get("hooks/memory_guard.ts"));

		// And the first API still answers generation A, not the live registry.
		expect(apiA.getLoadedSourceProvenance(["native-memory.ts"]).generation).toBe(generationA);
		expect(modulesOf(apiA.getLoadedSourceProvenance(["native-memory.ts"])).get("native-memory.ts")).toEqual(
			aModules.get("native-memory.ts"),
		);
	});

	it("does not relabel a shared cached module identity on a second non-reloading load", async () => {
		const first = await loadLegacyPiModuleWithSourceSnapshot(entryPath, { reload: false });
		const second = await loadLegacyPiModuleWithSourceSnapshot(entryPath, { reload: false });

		expect(second.sourceSnapshot.generation).toBe(first.sourceSnapshot.generation);
		expect(new Map(second.sourceSnapshot.modules)).toEqual(new Map(first.sourceSnapshot.modules));
	});

	it("rejects more than 16 ids and absolute or traversing ids", async () => {
		await loadExtensions([entryPath], cwd);
		const api = binding().api;

		expect(() =>
			api.getLoadedSourceProvenance(Array.from({ length: 17 }, (_, index) => `module-${index}.ts`)),
		).toThrow(RangeError);
		expect(() => api.getLoadedSourceProvenance(["/etc/passwd"])).toThrow(TypeError);
		expect(() => api.getLoadedSourceProvenance(["../outside.ts"])).toThrow(TypeError);
		expect(() => api.getLoadedSourceProvenance(["hooks/../../outside.ts"])).toThrow(TypeError);
		expect(api.getLoadedSourceProvenance(Array.from({ length: 16 }, (_, index) => `module-${index}.ts`)).modules).toHaveLength(16);
	});
});
