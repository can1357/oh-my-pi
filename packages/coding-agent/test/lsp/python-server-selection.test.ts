// Python LSP server mutual exclusion (#23726): keep at most one built-in primary Python type
// checker per project while keeping linter-only `ruff` active and preserving order-independent
// per-root selection across mixed-root monorepos.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getServersForFile, loadConfig, resolvedServerConfigs } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const ALL_PYTHON_BINS = ["ty", "basedpyright-langserver", "pyright-langserver", "pylsp", "ruff"] as const;

function writeExecutable(binDir: string, name: string): string {
	const file = path.join(binDir, name);
	fs.writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	return file;
}

describe("Python LSP server selection", () => {
	let tempDir: TempDir;
	let binDir: string;
	let homeDir: string;
	let prevPath: string | undefined;
	let prevHome: string | undefined;
	let prevAgentDir: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("omp-lsp-python-select-");
		binDir = path.join(tempDir.path(), "bin");
		homeDir = path.join(tempDir.path(), "home");
		fs.mkdirSync(binDir, { recursive: true });
		fs.mkdirSync(homeDir, { recursive: true });
		prevPath = process.env.PATH;
		prevHome = process.env.HOME;
		prevAgentDir = getAgentDir();
		process.env.PATH = binDir;
		process.env.HOME = homeDir;
		setAgentDir(path.join(homeDir, ".omp", "agent"));
	});

	afterEach(() => {
		setAgentDir(prevAgentDir);
		if (prevPath === undefined) delete process.env.PATH;
		else process.env.PATH = prevPath;
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		tempDir.removeSync();
	});

	function installBins(names: readonly string[]): void {
		for (const name of names) writeExecutable(binDir, name);
	}

	function makeProject(rel = "workspace"): string {
		const dir = path.join(tempDir.path(), rel);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	}

	test("selects only ty by default when all Python type checkers are installed, keeping ruff", async () => {
		installBins(ALL_PYTHON_BINS);
		const root = makeProject();
		await Bun.write(path.join(root, "pyproject.toml"), "[project]\nname = 'demo'\n");
		const file = path.join(root, "app.py");
		await Bun.write(file, "");

		const config = loadConfig(root);
		const names = getServersForFile(config, file).map(([name]) => name);
		expect(names).toEqual(["ty", "ruff"]);
		expect(config.servers.basedpyright).toBeUndefined();
		expect(config.servers.pyright).toBeUndefined();
		expect(config.servers.pylsp).toBeUndefined();
	});

	test("falls back along ty > basedpyright > pyright > pylsp while keeping ruff", async () => {
		const root = makeProject();
		await Bun.write(path.join(root, "pyproject.toml"), "[project]\nname = 'demo'\n");
		const file = path.join(root, "app.py");
		await Bun.write(file, "");

		installBins(["basedpyright-langserver", "pyright-langserver", "pylsp", "ruff"]);
		expect(getServersForFile(loadConfig(root), file).map(([n]) => n)).toEqual(["basedpyright", "ruff"]);

		fs.rmSync(path.join(binDir, "basedpyright-langserver"));
		expect(getServersForFile(loadConfig(root), file).map(([n]) => n)).toEqual(["pyright", "ruff"]);

		fs.rmSync(path.join(binDir, "pyright-langserver"));
		expect(getServersForFile(loadConfig(root), file).map(([n]) => n)).toEqual(["pylsp", "ruff"]);
	});

	test("honors project config signals ([tool.basedpyright], [tool.pyright], pyrightconfig.json, ty.toml)", async () => {
		installBins(ALL_PYTHON_BINS);

		const bpRoot = makeProject("bp");
		await Bun.write(path.join(bpRoot, "pyproject.toml"), "[tool.basedpyright]\ntypeCheckingMode = 'strict'\n");
		expect(getServersForFile(loadConfig(bpRoot), path.join(bpRoot, "a.py")).map(([n]) => n)).toEqual([
			"basedpyright",
			"ruff",
		]);

		const prRoot = makeProject("pr");
		await Bun.write(path.join(prRoot, "pyproject.toml"), "[project]\nname = 'pr'\n");
		await Bun.write(path.join(prRoot, "pyrightconfig.json"), "{}");
		expect(getServersForFile(loadConfig(prRoot), path.join(prRoot, "a.py")).map(([n]) => n)).toEqual([
			"pyright",
			"ruff",
		]);

		const tyRoot = makeProject("typroj");
		await Bun.write(path.join(tyRoot, "pyproject.toml"), "[project]\nname = 'typroj'\n");
		await Bun.write(path.join(tyRoot, "ty.toml"), "");
		expect(getServersForFile(loadConfig(tyRoot), path.join(tyRoot, "a.py")).map(([n]) => n)).toEqual(["ty", "ruff"]);
	});

	test("falls back to basedpyright for pyrightconfig.json when pyright binary is not installed", async () => {
		installBins(["ty", "basedpyright-langserver", "ruff"]);
		const root = makeProject("pr-fallback");
		await Bun.write(path.join(root, "pyproject.toml"), "[project]\nname = 'pr'\n");
		await Bun.write(path.join(root, "pyrightconfig.json"), "{}");
		expect(getServersForFile(loadConfig(root), path.join(root, "a.py")).map(([n]) => n)).toEqual([
			"basedpyright",
			"ruff",
		]);
	});

	test("honors explicit lsp.json selection and preserves custom non-builtin Python servers", async () => {
		installBins(ALL_PYTHON_BINS);
		const root = makeProject("explicit");
		await Bun.write(path.join(root, "pyproject.toml"), "[project]\nname = 'explicit'\n");
		await Bun.write(
			path.join(root, ".omp", "lsp.json"),
			JSON.stringify({
				servers: {
					pyright: { args: ["--stdio"] },
					"custom-py-ls": {
						command: process.execPath,
						fileTypes: [".py"],
						rootMarkers: ["pyproject.toml"],
					},
				},
			}),
		);
		const names = getServersForFile(loadConfig(root), path.join(root, "a.py")).map(([n]) => n);
		expect(names).toEqual(["pyright", "custom-py-ls", "ruff"]);
	});

	test("mixed-root monorepo selects identical primaries regardless of file open order and keeps ruff in both roots", async () => {
		installBins(ALL_PYTHON_BINS);
		const root = makeProject("monorepo");
		await Bun.write(path.join(root, "pyproject.toml"), "[project]\nname = 'root'\n");
		const nested = path.join(root, "packages", "legacy");
		fs.mkdirSync(nested, { recursive: true });
		await Bun.write(path.join(nested, "pyproject.toml"), "[tool.basedpyright]\ntypeCheckingMode = 'basic'\n");
		const rootFile = path.join(root, "main.py");
		const nestedFile = path.join(nested, "service.py");
		await Bun.write(rootFile, "");
		await Bun.write(nestedFile, "");

		// Run A: workspace root file first, then nested project file, then root file again.
		const cfgA = loadConfig(root);
		const rootFirstA = getServersForFile(cfgA, rootFile).map(([n]) => n);
		const nestedSecondA = getServersForFile(cfgA, nestedFile).map(([n]) => n);
		const rootAgainA = getServersForFile(cfgA, rootFile).map(([n]) => n);

		// Run B: nested project file first, then workspace root file, then nested file again.
		const cfgB = loadConfig(root);
		const nestedFirstB = getServersForFile(cfgB, nestedFile).map(([n]) => n);
		const rootSecondB = getServersForFile(cfgB, rootFile).map(([n]) => n);
		const nestedAgainB = getServersForFile(cfgB, nestedFile).map(([n]) => n);

		expect(rootFirstA).toEqual(["ty", "ruff"]);
		expect(nestedSecondA).toEqual(["basedpyright", "ruff"]);
		expect(rootAgainA).toEqual(["ty", "ruff"]);

		expect(nestedFirstB).toEqual(nestedSecondA);
		expect(rootSecondB).toEqual(rootFirstA);
		expect(nestedAgainB).toEqual(nestedSecondA);

		// resolvedServerConfigs exposes both active project primaries for reload/shutdown tracking.
		const resolvedNames = new Set(resolvedServerConfigs(cfgA).map(s => s.command));
		expect(resolvedNames.has("ty")).toBe(true);
		expect(resolvedNames.has("basedpyright-langserver")).toBe(true);
		expect(resolvedNames.has("ruff")).toBe(true);
	});

	test("mixed-root monorepo with nested .omp/lsp.json is order-independent and respects projectConfig policy", async () => {
		installBins(ALL_PYTHON_BINS);
		const root = makeProject("monorepo-lspjson");
		await Bun.write(path.join(root, "ty.toml"), "");
		await Bun.write(path.join(root, "ruff.toml"), "");
		const nested = path.join(root, "sub");
		fs.mkdirSync(path.join(nested, ".omp"), { recursive: true });
		await Bun.write(path.join(nested, "pyproject.toml"), "[project]\nname = 'sub'\n");
		await Bun.write(
			path.join(nested, ".omp", "lsp.json"),
			JSON.stringify({ servers: { basedpyright: { args: ["--stdio"] } } }),
		);
		const rootFile = path.join(root, "root.py");
		const nestedFile = path.join(nested, "mod.py");
		await Bun.write(rootFile, "");
		await Bun.write(nestedFile, "");

		const cfgA = loadConfig(root);
		const aRoot = getServersForFile(cfgA, rootFile).map(([n]) => n);
		const aNested = getServersForFile(cfgA, nestedFile).map(([n]) => n);
		const aRootAfter = getServersForFile(cfgA, rootFile).map(([n]) => n);

		const cfgB = loadConfig(root);
		const bNested = getServersForFile(cfgB, nestedFile).map(([n]) => n);
		const bRoot = getServersForFile(cfgB, rootFile).map(([n]) => n);

		expect(aRoot).toEqual(["ty", "ruff"]);
		expect(aNested).toEqual(["basedpyright", "ruff"]);
		expect(aRootAfter).toEqual(["ty", "ruff"]);
		expect(bNested).toEqual(aNested);
		expect(bRoot).toEqual(aRoot);

		// When projectConfig is false, nested .omp/lsp.json is ignored and default precedence (ty) applies.
		const untrusted = loadConfig(root, { projectConfig: false, localBinaries: true });
		expect(getServersForFile(untrusted, nestedFile).map(([n]) => n)).toEqual(["ty", "ruff"]);
	});

	test("external project outside cwd also selects a single primary Python type checker plus ruff", async () => {
		installBins(ALL_PYTHON_BINS);
		const session = makeProject("session");
		const external = makeProject("external-py");
		await Bun.write(path.join(external, "pyproject.toml"), "[tool.basedpyright]\n");
		const extFile = path.join(external, "pkg.py");
		await Bun.write(extFile, "");

		const config = loadConfig(session);
		expect(getServersForFile(config, extFile).map(([n]) => n)).toEqual(["basedpyright", "ruff"]);
	});
});
