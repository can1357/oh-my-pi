/**
 * Bun cannot load a module from a path containing `?` (it reads the path cut at the `?`), and
 * through a `?`-free link the failure was an unhelpful "ENOENT reading …" — or, after an earlier
 * hook load through the same link, a command loaded anyway. Every place that imports user code
 * refuses such a path up front with an error naming the path and the limit; these pin that message.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadCustomCommands } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/loader";
import { loadCustomTools } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/loader";
import { importExtensionModule } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { loadHooks } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/loader";
import { assertBunCanImport } from "@oh-my-pi/pi-coding-agent/extensibility/module-path";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { loadLegacy, rewrite, useFixtureDirs } from "../helpers/tcodingagen27";

const LIMIT =
	'Bun cannot load a module from a path that contains "?". Move the files to a directory whose path has no "?".';
const DEFAULT_MODULE = "export default function () {}\n";
const mkdtemp = useFixtureDirs("omp-module-path-q-");

/** A new root by its real path (macOS's tmpdir is a link), holding a `q?x` directory and optionally a `?`-free link to it. */
async function makeRoot(files: Record<string, string> = {}) {
	const root = await fs.realpath(await mkdtemp());
	const questionDir = path.join(root, "q?x");
	await fs.mkdir(questionDir);
	for (const rel in files) await Bun.write(path.join(questionDir, rel), files[rel]);
	const link = path.join(root, "plain-link");
	await fs.symlink(questionDir, link);
	return { root, questionDir, link };
}

function message(modulePath: string, realPath = modulePath): string {
	const via = realPath === modulePath ? "" : ` (its real path ${realPath})`;
	return `Cannot load ${modulePath}${via}: ${LIMIT}`;
}

/** Runs `source` in a fresh Bun process from the package dir; returns its trimmed stdout. */
async function runProbe(source: string, env: Record<string, string>): Promise<string> {
	const child = Bun.spawn([process.execPath, "-e", source], {
		cwd: path.join(import.meta.dir, "../.."),
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, stderr).toBe(0);
	return stdout.trim();
}

// Windows file names cannot hold `?`.
describe.skipIf(process.platform === "win32")("a module under a path that contains ?", () => {
	it("is refused by loadLegacyPiModule directly and through a ?-free symbolic link", async () => {
		const { questionDir, link } = await makeRoot({ "index.ts": DEFAULT_MODULE });
		const entry = path.join(questionDir, "index.ts");
		await expect(loadLegacyPiModule(entry)).rejects.toThrow(message(entry));
		await expect(loadLegacyPiModule(path.join(link, "index.ts"))).rejects.toThrow(message(entry));
		await expect(assertBunCanImport(path.join(link, "index.ts"))).rejects.toThrow(
			message(path.join(link, "index.ts"), entry),
		);
	});

	// The loader's own hooks serve the entry graph's sources, so Bun never opens the `?` path.
	it("is not refused when only a module the entry imports has one", async () => {
		const { root, questionDir } = await makeRoot({ "helper.ts": "export const helper = 41;\n" });
		await fs.symlink(questionDir, path.join(root, "lib"));
		await Bun.write(
			path.join(root, "ext/index.ts"),
			'import { helper } from "../lib/helper.ts";\nexport const value = helper + 1;\n',
		);
		expect((await loadLegacy(root, "ext/index.ts")).value).toBe(42);
		await rewrite(path.join(questionDir, "helper.ts"), "export const helper = 99;\n");
		expect((await loadLegacy(root, "ext/index.ts")).value).toBe(100);
	});

	it.each([
		{
			loader: "an extension",
			rel: "ext/index.ts",
			run: async (file: string) => [(await importExtensionModule(file, path.dirname(file))).error],
			prefix: "Failed to load extension",
		},
		{
			loader: "a custom tool",
			rel: "tool.ts",
			run: async (file: string, dir: string) =>
				(await loadCustomTools([{ path: file }], dir, [])).errors.map(e => e.error),
			prefix: "Failed to load tool",
		},
		{
			loader: "a hook",
			rel: "hook.ts",
			run: async (file: string, dir: string) =>
				(await loadHooks([file], dir)).errors.map(e => `${e.path}|${e.error}`),
			prefix: "Failed to load hook",
			withPath: true,
		},
		{
			loader: "a custom command",
			rel: "agent/commands/probe/index.ts",
			run: async (_file: string, dir: string) =>
				(await loadCustomCommands({ cwd: dir, agentDir: path.join(dir, "agent") })).errors.map(
					e => `${e.path}|${e.error}`,
				),
			prefix: "Failed to load command",
			withPath: true,
		},
	])("is reported by $loader's load", async ({ rel, run, prefix, withPath }) => {
		const { questionDir } = await makeRoot({ [rel]: DEFAULT_MODULE });
		const file = path.join(questionDir, rel);
		expect(await run(file, questionDir)).toEqual([`${withPath ? `${file}|` : ""}${prefix}: ${message(file)}`]);
	});

	// The commands loader follows a linked command directory: the real path holds the `?`.
	it("is refused for a custom command whose directory is a link into it", async () => {
		const { root, questionDir } = await makeRoot({ "pkg/index.ts": DEFAULT_MODULE });
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(agentDir, "commands"), { recursive: true });
		await fs.symlink(path.join(questionDir, "pkg"), path.join(agentDir, "commands/probe"));
		const loaded = await loadCustomCommands({ cwd: root, agentDir });
		const linked = path.join(agentDir, "commands/probe/index.ts");
		expect(loaded.errors).toEqual([
			{ path: linked, error: `Failed to load command: ${message(linked, path.join(questionDir, "pkg/index.ts"))}` },
		]);
	});

	// Before the check, a hook load through the link followed by writing and loading the command
	// through it loaded the command. A fresh process makes this order the loaders' only history.
	it("is refused for a custom command through a link, also when a hook load through the link ran first", async () => {
		const { questionDir, link } = await makeRoot();
		const probe = [
			'import * as fs from "node:fs/promises";',
			'import { loadCustomCommands } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/loader";',
			'import { loadHooks } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/loader";',
			"const { PROBE_LINK: link } = process.env;",
			'await fs.writeFile(link + "/hook.ts", "export default function () {}\\n");',
			'await loadHooks([link + "/hook.ts"], link);',
			'await fs.mkdir(link + "/agent/commands/probe", { recursive: true });',
			'await fs.writeFile(link + "/agent/commands/probe/index.ts",',
			'  \'export default () => ({ name: "probe-link", description: "probe", execute: async () => {} });\\n\');',
			'const loaded = await loadCustomCommands({ cwd: link, agentDir: link + "/agent" });',
			"const loadedProbe = loaded.commands.some(entry => entry.command.name === 'probe-link');",
			"console.log(JSON.stringify({ loadedProbe, errors: loaded.errors }));",
		].join("\n");
		const linked = path.join(link, "agent/commands/probe/index.ts");
		const real = path.join(questionDir, "agent/commands/probe/index.ts");
		expect(JSON.parse(await runProbe(probe, { PROBE_LINK: link }))).toEqual({
			loadedProbe: false,
			errors: [{ path: linked, error: `Failed to load command: ${message(linked, real)}` }],
		});
	}, 60_000);

	it("is reported by the custom share script's load", async () => {
		const { questionDir } = await makeRoot({ "agent/share.ts": DEFAULT_MODULE });
		const probe = [
			'import { loadCustomShare } from "@oh-my-pi/pi-coding-agent/export/custom-share";',
			"try { await loadCustomShare(); console.log('loaded'); }",
			"catch (error) { console.log(error instanceof Error ? error.message : String(error)); }",
		].join("\n");
		expect(await runProbe(probe, { PI_CODING_AGENT_DIR: path.join(questionDir, "agent") })).toBe(
			`Failed to load share script: ${message(path.join(questionDir, "agent/share.ts"))}`,
		);
	}, 60_000);
});

describe("a module under a path with no ?", () => {
	it("passes the check, also for a path that does not exist", async () => {
		const root = await fs.realpath(await mkdtemp({ "#%' x/index.ts": DEFAULT_MODULE }));
		await assertBunCanImport(path.join(root, "#%' x/index.ts"));
		await assertBunCanImport(path.join(root, "missing/index.ts"));
	});

	// The `?` of the `\\?\` prefix is not part of the path Bun reads.
	it.skipIf(process.platform !== "win32")("passes a Windows extended-length path", async () => {
		const root = await fs.realpath(await mkdtemp({ "ext/index.ts": DEFAULT_MODULE }));
		await assertBunCanImport(`\\\\?\\${path.join(root, "ext", "index.ts")}`);
	});
});
