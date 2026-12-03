import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const fixture = (name: string) => path.resolve(import.meta.dir, "fixtures", name);
const probePath = fixture("legacy-pi-extension-cache-probe.ts");
const healthProbePath = fixture("legacy-pi-extension-cache-health-probe.ts");
const tempDirs: TempDir[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await dir.remove();
});

/** A temp dir with an `<root>/cache/omp` cache layout; returns both paths and the parse-cache db path. */
async function cacheFixture() {
	const tempDir = TempDir.createSync("@legacy-pi-extension-cache-");
	tempDirs.push(tempDir);
	const cacheRoot = path.join(tempDir.path(), "cache");
	const cachePath = path.join(cacheRoot, "omp", "cache", "legacy-pi-extension-cache.db");
	await fs.mkdir(path.dirname(cachePath), { recursive: true });
	return { dir: tempDir.path(), cacheRoot, cachePath };
}

async function runProbe(
	cacheRoot: string,
	script = probePath,
	args: string[] = [],
	extraEnv: Record<string, string> = {},
) {
	const env: Record<string, string | undefined> = { ...process.env, XDG_CACHE_HOME: cacheRoot, ...extraEnv };
	for (const key of ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_CONFIG_DIR"]) delete env[key];
	// XDG is honored only on Linux/macOS; elsewhere point the config root at the same `<cacheRoot>/omp` layout.
	if (process.platform === "win32") {
		env.HOME = cacheRoot;
		env.USERPROFILE = cacheRoot;
		env.PI_CONFIG_DIR = "omp";
	}
	const proc = Bun.spawn([process.execPath, script, ...args], {
		cwd: path.resolve(import.meta.dir, "../.."),
		env,
		stderr: "pipe",
		stdout: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return stdout;
}

function seedCache(cachePath: string, columns: string, version: number): Database {
	const db = new Database(cachePath, { create: true });
	db.run(`CREATE TABLE extension_parse_cache (cache_key TEXT PRIMARY KEY, source_type TEXT NOT NULL, ${columns})`);
	db.run(`PRAGMA user_version = ${version}`);
	return db;
}
const CURRENT_COLUMNS =
	"[references] TEXT NOT NULL, jsx_import_sources TEXT NOT NULL, commonjs_syntax INTEGER NOT NULL";

test("warm extension analysis preserves import rewriting without reparsing, in WAL mode (#9549)", async () => {
	const { cacheRoot, cachePath } = await cacheFixture();
	expect(await runProbe(cacheRoot)).toBe('import value from "./dependency.js?mtime=7";\n');
	// A same-process reload uses a fresh tag; the warm run must still hit the cache.
	expect(await runProbe(cacheRoot, probePath, ["--expect-cache-hit", "--tag=8"])).toBe(
		'import value from "./dependency.js?mtime=8";\n',
	);
	// WAL persists in the db header; delete-journal mode blocked startup for ~20s under concurrent omp processes.
	const db = new Database(cachePath);
	try {
		expect(db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
	} finally {
		db.close();
	}
});

test("warm CommonJS classification of type-less script dependencies does not reparse", async () => {
	const { dir, cacheRoot } = await cacheFixture();
	// No `type` in package.json forces the source-level CommonJS syntax check every type-less npm dependency takes.
	const extensionDir = path.join(dir, "extension");
	await Bun.write(path.join(extensionDir, "package.json"), '{"name":"cjs-cache-probe"}\n');
	await Bun.write(path.join(extensionDir, "dep.js"), "module.exports = { value: 42 };\n");
	const entry = path.join(extensionDir, "index.mjs");
	await Bun.write(entry, 'import dep from "./dep.js";\nexport const result = dep.value;\n');
	const cjsProbe = fixture("legacy-pi-extension-cjs-cache-probe.ts");
	expect(await runProbe(cacheRoot, cjsProbe, [entry])).toBe("42\n");
	expect(await runProbe(cacheRoot, cjsProbe, [entry, "--expect-cache-hit"])).toBe("42\n");
});

test("legacy extension parse cache drops obsolete CommonJS export-analysis columns", async () => {
	const { cacheRoot, cachePath } = await cacheFixture();
	seedCache(
		cachePath,
		"[references] TEXT NOT NULL, commonjs_named_exports TEXT NOT NULL, commonjs_reexport_specifiers TEXT NOT NULL",
		1,
	).close();
	expect((await runProbe(cacheRoot, healthProbePath)).trim()).toBe("AVAILABLE");
	const migrated = new Database(cachePath);
	try {
		const columns = migrated.query<{ name: string }, []>("PRAGMA table_info(extension_parse_cache)").all();
		expect(columns.map(column => column.name)).toEqual([
			"cache_key",
			"source_type",
			"references",
			"jsx_import_sources",
			"commonjs_syntax",
		]);
		expect(migrated.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(4);
	} finally {
		migrated.close();
	}
});

test("oversized-cache eviction keeps the parse cache usable when a concurrent process holds the WAL (#9549)", async () => {
	const { cacheRoot, cachePath } = await cacheFixture();
	// Seed a main db file over the 8 MiB eviction cap.
	const seed = seedCache(cachePath, CURRENT_COLUMNS, 4);
	seed.run("INSERT INTO extension_parse_cache VALUES ('big', 'module', ?, '[]', 0)", ["x".repeat(9 * 1024 * 1024)]);
	seed.close();
	// A concurrent omp holds the cache open in WAL mode with uncheckpointed frames in its `-wal`.
	const concurrent = new Database(cachePath, { create: true });
	try {
		concurrent.run("PRAGMA busy_timeout = 5000");
		concurrent.run("PRAGMA journal_mode=WAL");
		const insert = concurrent.prepare(
			"INSERT OR REPLACE INTO extension_parse_cache VALUES (?, 'module', ?, '[]', 0)",
		);
		for (let i = 0; i < 500; i++) insert.run(`live-${i}`, "y".repeat(4096));
		// Removing only the main db would leave the held `-wal`/`-shm` and make the fresh connection's
		// `journal_mode=WAL` fail with SQLITE_IOERR; full WAL-set eviction keeps the cache usable.
		expect((await runProbe(cacheRoot, healthProbePath)).trim()).toBe("AVAILABLE");
	} finally {
		concurrent.close();
	}
});

test("relaunching with an unchanged extension adds no Bun transpiler cache entries", async () => {
	const { dir, cacheRoot } = await cacheFixture();
	const transpilerCache = path.join(dir, "transpiler-cache");
	await fs.mkdir(transpilerCache, { recursive: true });
	const entry = path.join(dir, "extension", "index.ts");
	// Bun caches only sources above a size floor; the entry's relative import is what the loader tags.
	const padding = `// ${"x".repeat(1021)}\n`.repeat(64);
	await Bun.write(entry, `import { value } from "./helper";\nexport const loaded = value;\n${padding}`);
	await Bun.write(path.join(path.dirname(entry), "helper.ts"), 'export const value = "loaded";\n');
	const launch = () =>
		runProbe(cacheRoot, fixture("legacy-pi-transpiler-cache-probe.ts"), [entry], {
			BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpilerCache,
		});

	expect(await launch()).toBe("loaded\n");
	const firstLaunch = (await fs.readdir(transpilerCache)).sort();
	// The cache must be active, or the comparison below proves nothing.
	expect(firstLaunch.length).toBeGreaterThan(0);
	expect(await launch()).toBe("loaded\n");
	expect((await fs.readdir(transpilerCache)).sort()).toEqual(firstLaunch);
});
