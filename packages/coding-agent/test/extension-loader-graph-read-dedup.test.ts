import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	__collectLegacyPiExtensionSourcesForTests,
	loadLegacyPiModule,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";

describe("Extension Loader Graph Read Dedup", () => {
	let tempDir: TempDir;
	let reads: Map<string, number>;
	let fileSpy: Mock<typeof Bun.file>;
	let editAfterRead: { file: string; source: string } | undefined;

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-ext-dedup-");
		reads = new Map<string, number>();
		editAfterRead = undefined;

		const realBunFile = Bun.file.bind(Bun);
		fileSpy = spyOn(Bun, "file").mockImplementation(((file: string | URL, options?: BlobPropertyBag): BunFile => {
			const handle = realBunFile(file, options);
			if (typeof file !== "string") return handle;
			return new Proxy(handle, {
				get(target, prop, recv) {
					const original: unknown = Reflect.get(target, prop, recv);
					if (!["text", "arrayBuffer", "bytes", "json"].includes(String(prop)) || typeof original !== "function")
						return original;
					return (...args: unknown[]) => {
						const key = fs.existsSync(file) ? fs.realpathSync(file) : file;
						reads.set(key, (reads.get(key) ?? 0) + 1);
						const result: unknown = Reflect.apply(original, target, args);
						if (prop !== "text" || editAfterRead?.file !== key) return result;
						const { source } = editAfterRead;
						editAfterRead = undefined;
						return (result as Promise<string>).then(async text => {
							await Bun.write(key, source);
							return text;
						});
					};
				},
			});
		}) as typeof Bun.file);
	});

	afterEach(() => {
		fileSpy?.mockRestore();
		tempDir?.removeSync();
	});

	it("should read each extension module from disk exactly once", async () => {
		const cwd = fs.realpathSync(tempDir.absolute());
		const modules = Array.from({ length: 8 }, (_, i) => `mod-${i}.ts`);
		for (const [index, file] of modules.entries()) {
			const next = modules[index + 1];
			await Bun.write(path.join(cwd, file), next ? `import "./${next}";` : "export const leaf = 1;");
		}
		const entry = path.join(cwd, "index.ts");
		await Bun.write(
			entry,
			`import "./mod-0.ts";
			export default pi => pi.registerCommand("dedup", { handler: async () => {} });`,
		);

		const result = await loadExtensions([entry], cwd);
		expect(result.errors).toEqual([]);
		expect(result.extensions[0].commands.has("dedup")).toBe(true);
		for (const file of ["index.ts", ...modules]) expect(reads.get(path.join(cwd, file))).toBe(1);
	});

	it("resolves shared imports once per directory and reuses the CommonJS native-addon scan's source", async () => {
		const root = fs.realpathSync(tempDir.absolute());
		const nested = path.join(root, "nested");
		fs.mkdirSync(nested);
		fs.writeFileSync(path.join(root, "package.json"), "{}");
		fs.writeFileSync(path.join(root, "shared.ts"), "export const value = 2;");
		fs.writeFileSync(path.join(nested, "shared.ts"), "export const value = 5;");
		for (const name of ["first.ts", "second.ts", "nested/third.ts"]) {
			fs.writeFileSync(path.join(root, name), `export { value } from "./shared";`);
		}
		const bridge = path.join(root, "bridge.js");
		fs.writeFileSync(bridge, "module.exports = 3;");
		const entry = path.join(root, "entry.ts");
		fs.writeFileSync(
			entry,
			`import { value as first } from "./first";
			 import { value as second } from "./second";
			 import { value as third } from "./nested/third";
			 export const total = first + second + third + require("./bridge.js");`,
		);

		const resolve = spyOn(Bun, "resolveSync");
		try {
			const mod = (await loadLegacyPiModule(entry)) as { total: number };
			expect(mod.total).toBe(12);
			expect(reads.get(bridge)).toBe(1);
			const sharedDirs = resolve.mock.calls.filter(([specifier]) => specifier === "./shared").map(([, dir]) => dir);
			expect(sharedDirs.sort()).toEqual([root, nested].sort());
		} finally {
			resolve.mockRestore();
		}
	});

	it("reuses the canonical path already found for a symlinked bare dependency", async () => {
		const root = fs.realpathSync(tempDir.absolute());
		const packageRoot = path.join(root, "dependency");
		const nodeModules = path.join(root, "node_modules");
		fs.mkdirSync(packageRoot);
		fs.mkdirSync(nodeModules);
		fs.writeFileSync(path.join(packageRoot, "package.json"), '{"main":"index.ts"}');
		const target = path.join(packageRoot, "index.ts");
		fs.writeFileSync(target, "export default 1;");
		const link = path.join(nodeModules, "test-dep");
		fs.symlinkSync(packageRoot, link, "junction");
		const entry = path.join(root, "entry.ts");
		fs.writeFileSync(entry, 'export { default } from "test-dep";');

		const realpath = spyOn(fs.promises, "realpath");
		try {
			const graph = await __collectLegacyPiExtensionSourcesForTests(entry);
			expect(graph.has(target)).toBe(true);
			expect(realpath.mock.calls.filter(([probe]) => probe === path.join(link, "index.ts"))).toHaveLength(1);
			expect(realpath.mock.calls.filter(([probe]) => probe === target)).toHaveLength(0);
		} finally {
			realpath.mockRestore();
		}
	});

	it("should read graph modules skipped by the initial import from disk at import time", async () => {
		const lazy = tempDir.join("lazy.ts");
		const entry = tempDir.join("index.ts");
		await Bun.write(lazy, 'export const value = "before";');
		await Bun.write(entry, 'export const readLazy = async () => (await import("./lazy.ts")).value;');
		const ns = (await loadLegacyPiModule(entry)) as { readLazy(): Promise<string> };

		await Bun.write(lazy, 'export const value = "after";');
		expect(await ns.readLazy()).toBe("after");
	});

	it("should read each extension module from disk exactly once on a reload", async () => {
		const dep = tempDir.join("dep.ts");
		const entry = tempDir.join("index.ts");
		await Bun.write(dep, 'export const value = "v1";');
		await Bun.write(entry, 'export { value } from "./dep.ts";');
		await loadLegacyPiModule(entry);

		reads.clear();
		const reloaded = (await loadLegacyPiModule(entry)) as { value: string };

		expect(reloaded.value).toBe("v1");
		for (const file of [entry, dep]) expect(reads.get(fs.realpathSync(file))).toBe(1);
	});

	it("should compile the source its reload's graph walk read", async () => {
		const dep = tempDir.join("dep.ts");
		const entry = tempDir.join("index.ts");
		await Bun.write(dep, 'export const value = "v0";');
		await Bun.write(entry, 'export { value } from "./dep.ts";');
		expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "v0" });
		await Bun.write(dep, 'export const value = "v1";');

		editAfterRead = { file: fs.realpathSync(dep), source: 'export const value = "v2";' };
		const reloaded = (await loadLegacyPiModule(entry)) as { value: string };
		expect(reloaded.value).toBe("v1");
		expect(await Bun.file(dep).text()).toBe('export const value = "v2";');
	});

	it("should discard walk sources when preparation timing fails after the walk", async () => {
		const entry = tempDir.join("index.ts");
		const dep = tempDir.join("dep.ts");
		const writeVersion = async (version: string) => {
			await Bun.write(
				entry,
				`export const entryValue = ${JSON.stringify(version)}, url = import.meta.url;
				export { depValue } from "./dep.ts";`,
			);
			await Bun.write(dep, `export const depValue = ${JSON.stringify(version)};`);
		};
		await writeVersion("v0");
		const warm = (await loadLegacyPiModule(entry)) as { url: string };
		// The next import of this new fixture would have used load count 2.
		const failedQuery = new URL(warm.url).search.replace(/1$/, "2");
		expect(failedQuery).toMatch(/^\?mtime=\d+2$/);

		await writeVersion("v1");
		const failure = new Error("prepareModule timing failed");
		const time = logger.time as (op: string, fn?: (...args: unknown[]) => unknown, ...args: unknown[]) => unknown;
		const timer = spyOn(logger, "time").mockImplementation(((op, fn, ...args) => {
			const result = time(op, fn, ...args);
			if (op !== "prepareModule") return result;
			return Promise.resolve(result).then(() => {
				throw failure;
			});
		}) as typeof time as typeof logger.time);
		try {
			await expect(loadLegacyPiModule(entry)).rejects.toBe(failure);
		} finally {
			timer.mockRestore();
		}

		await writeVersion("v2");
		expect(await loadLegacyPiModule(entry)).toMatchObject({ entryValue: "v2", depValue: "v2" });
		// The rejected load never imported this module identity. Both sources must come from disk now.
		const abandoned = (await import(`${fs.realpathSync(entry)}${failedQuery}`)) as {
			entryValue: string;
			depValue: string;
		};
		expect([abandoned.entryValue, abandoned.depValue]).toEqual(["v2", "v2"]);
	});

	type InnerModule = { value: string; url: string };

	async function writeQueryFreeReloadFixture() {
		const root = fs.realpathSync(tempDir.absolute());
		const outer = path.join(root, "node_modules/outer/index.js");
		const inner = path.join(root, "node_modules/inner/index.js");
		for (const file of [outer, inner]) {
			await Bun.write(path.join(path.dirname(file), "package.json"), '{"type":"module","exports":"./index.js"}');
		}
		await Bun.write(outer, 'export const readInner = () => import("inner");');
		const writeInner = (value: string) =>
			Bun.write(inner, `export const value = ${JSON.stringify(value)}, url = import.meta.url;`);
		await writeInner("v1");

		const gatePath = path.join(root, "gate.ts");
		await Bun.write(
			gatePath,
			`const started = Promise.withResolvers();
			 const gate = Promise.withResolvers();
			 let paused = false;
			 export const entered = started.promise, release = gate.resolve;
			 export function pause() {
				 if (paused) return;
				 paused = true;
				 started.resolve();
				 return gate.promise;
			 }`,
		);
		const gateUrl = pathToFileURL(gatePath).href;
		// The test and extension import the same gate outside the extension graph.
		const gate = (await import(gateUrl)) as { entered: Promise<void>; release(): void };
		const reloadSource = `import { pause } from ${JSON.stringify(gateUrl)};
			import { readInner } from "outer";
			await pause();
			export const loaded = await readInner();`;
		return { inner, gate, reloadSource, writeInner };
	}

	it("reads a late query-free import from disk while another extension reloads", async () => {
		const { inner, gate, reloadSource, writeInner } = await writeQueryFreeReloadFixture();
		const entry = tempDir.join("index.ts");
		const other = tempDir.join("other.ts");
		await Bun.write(entry, 'export { readInner } from "outer";');
		const settled = (await loadLegacyPiModule(entry)) as { readInner(): Promise<InnerModule> };
		await Bun.write(other, 'export { readInner } from "outer";');
		await loadLegacyPiModule(other);

		await Bun.write(other, reloadSource);
		reads.clear();
		const reloading = loadLegacyPiModule(other) as Promise<{ loaded: InnerModule }>;
		try {
			await Promise.race([gate.entered, reloading]);
			expect(reads.get(inner)).toBe(1);
			await writeInner("v2");
			const loaded = await settled.readInner();
			expect([loaded.value, reads.get(inner)]).toEqual(["v2", 2]);
			expect(loaded.url).toBe(pathToFileURL(inner).href);
			gate.release();
			expect((await reloading).loaded).toBe(loaded);
		} finally {
			gate.release();
			await reloading;
		}
	});

	it("reads the current query-free dependency when overlapping reloads import it out of order", async () => {
		const { inner, gate, reloadSource, writeInner } = await writeQueryFreeReloadFixture();
		const entry = tempDir.join("index.ts");
		await Bun.write(entry, 'export { readInner } from "outer";');
		await loadLegacyPiModule(entry);

		await Bun.write(entry, reloadSource);
		reads.clear();
		const first = loadLegacyPiModule(entry) as Promise<{ loaded: InnerModule }>;
		try {
			await Promise.race([gate.entered, first]);
			expect(reads.get(inner)).toBe(1);
			await writeInner("v2");
			reads.clear();
			const second = (await loadLegacyPiModule(entry)) as { loaded: InnerModule };
			expect([second.loaded.value, reads.get(inner)]).toEqual(["v2", 2]);
			expect(second.loaded.url).toBe(pathToFileURL(inner).href);
			gate.release();
			expect((await first).loaded).toBe(second.loaded);
		} finally {
			gate.release();
			await first;
		}
	});

	it("should serve a different loader instance's walk sources through the installed hook", async () => {
		const dep = tempDir.join("dep.ts");
		const entry = tempDir.join("index.ts");
		await Bun.write(dep, 'export const value = "v0";');
		await Bun.write(entry, 'export { value } from "./dep.ts";');
		expect(await loadLegacyPiModule(entry)).toMatchObject({ value: "v0" });

		const loaderPath = Bun.resolveSync(
			"@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat",
			import.meta.dir,
		);
		// A second Bun module identity models the loader in a source-linked extension.
		const second = (await import(`${loaderPath}?mtime=1`)) as { loadLegacyPiModule: typeof loadLegacyPiModule };
		expect(second.loadLegacyPiModule).not.toBe(loadLegacyPiModule);

		const depPath = fs.realpathSync(dep);
		await Bun.write(dep, 'export const value = "v1";');
		editAfterRead = { file: depPath, source: 'export const value = "v2";' };
		reads.clear();
		const reloaded = (await second.loadLegacyPiModule(entry)) as { value: string };
		expect([reloaded.value, reads.get(depPath)]).toEqual(["v1", 1]);
		expect(await Bun.file(dep).text()).toBe('export const value = "v2";');
	});
});
