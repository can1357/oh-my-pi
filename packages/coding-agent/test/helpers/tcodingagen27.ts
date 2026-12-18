import { afterAll } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

export type Files = Record<string, string>;

/** Returns a writer that materializes `files` into a fresh temp dir; every dir is removed after the file's tests. */
export function useFixtureDirs(prefix: string): (files?: Files) => Promise<string> {
	const dirs: string[] = [];
	afterAll(async () => {
		for (const dir of dirs.splice(0)) await removeWithRetries(dir);
	});
	return async (files = {}) => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
		dirs.push(dir);
		for (const rel in files) await Bun.write(path.join(dir, rel), files[rel]);
		return dir;
	};
}

/** `package.json` body with a default version. */
export const pkgJson = (name: string, fields: Record<string, unknown> = {}): string =>
	JSON.stringify({ name, version: "1.0.0", ...fields });

/** Files of package `name` under `root`: its package.json plus `files` relative to the package dir. */
export function dep(name: string, fields: Record<string, unknown>, files: Files = {}, root = "node_modules"): Files {
	const out: Files = { [`${root}/${name}/package.json`]: pkgJson(name, fields) };
	for (const rel in files) out[`${root}/${name}/${rel}`] = files[rel];
	return out;
}

/** Package `name` whose `main` is `index.js` holding `index` (an ES module when `esm`). */
export function mainDep(name: string, index: string, { esm = false, root = "node_modules" } = {}): Files {
	return dep(name, esm ? { type: "module", main: "index.js" } : { main: "index.js" }, { "index.js": index }, root);
}

/** Joins source lines. */
export const src = (...lines: string[]): string => lines.join("\n");

/** Extension entry source: `lines` plus a no-op default factory. */
export const extEntry = (...lines: string[]): string => src(...lines, "export default function (pi) { void pi; }");

/** Rewrites `file` and moves its mtime 2s past the previous one so mtime-keyed reloads observe the edit. */
export async function rewrite(file: string, content: string): Promise<void> {
	const before = await fs.stat(file).catch(() => undefined);
	await Bun.write(file, content);
	const mtime = new Date(Math.ceil(before?.mtimeMs ?? Date.now()) + 2_000);
	await fs.utimes(file, mtime, mtime);
}

/** Loads `rel` inside `dir` through the legacy loader, typed as `T`. */
export async function loadLegacy<T = Record<string, unknown>>(dir: string, rel = "index.ts"): Promise<T> {
	return (await loadLegacyPiModule(path.join(dir, rel))) as T;
}
