import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const managerUrl = pathToFileURL(path.join(import.meta.dir, "../src/extensibility/plugins/manager.ts")).href;
const utilsUrl = pathToFileURL(Bun.resolveSync("@oh-my-pi/pi-utils", import.meta.dir)).href;

let root = "";

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-plugin-state-isolation-"));
});

afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

// A plugin test isolates PluginManager with spies on the pi-utils path functions. A body that
// outlives its test (a timeout) runs on after afterEach restored them. The child here is such
// a body: a `bun test` process writing through PluginManager with nothing mocked, under a HOME
// of its own that stands in for the developer's, which must stay untouched. As on a machine
// whose plugins live in a dotfiles checkout, its `~/.omp/plugins` is a symlink to a directory
// outside the home. Its temp dir is inside `root`, so whatever it writes there is removed with it.
// `bun test` runs a file named on its command line whatever the name, and keeps a `NODE_ENV` the
// caller set; neither may decide it.
test.each([
	["a test file", "unmocked-write.test.ts", {}],
	[
		"a test file under NODE_ENV=production",
		"unmocked-write.test.ts",
		{ NODE_ENV: "production", PI_TEST_RUNTIME: "1" },
	],
	["a file without a test suffix", "unmocked-write.ts", {}],
] as const)(
	"writes no plugin state under its HOME from %s with nothing mocked",
	async (_label, file, runnerEnv) => {
		const home = path.join(root, "home");
		const tmp = path.join(root, "tmp");
		const dotfilesPlugins = path.join(root, "dotfiles", "plugins");
		const project = path.join(root, "project");
		const sentinel = JSON.stringify({ plugins: {}, settings: { sentinel: { kept: true } } });
		fs.mkdirSync(path.join(home, ".omp"), { recursive: true });
		fs.mkdirSync(dotfilesPlugins, { recursive: true });
		fs.writeFileSync(path.join(dotfilesPlugins, "omp-plugins.lock.json"), sentinel);
		fs.symlinkSync(dotfilesPlugins, path.join(home, ".omp", "plugins"), "junction");
		fs.mkdirSync(project);
		fs.mkdirSync(tmp);
		fs.writeFileSync(
			path.join(root, file),
			`import { test } from "bun:test";
import * as fs from "node:fs";
import { PluginManager } from ${JSON.stringify(managerUrl)};
import { getPluginsLockfile } from ${JSON.stringify(utilsUrl)};

test("writes a plugin setting", async () => {
	await new PluginManager(${JSON.stringify(project)}).setPluginSetting("fixture-plugin", "fixture.key", "fixture-value");
	const lockfile = getPluginsLockfile();
	console.log("WRITTEN " + JSON.stringify({ lockfile, text: fs.readFileSync(lockfile, "utf8") }));
});
`,
		);

		const result = await $`${process.execPath} test ${`./${file}`}`
			.cwd(root)
			.env({
				...process.env,
				HOME: home,
				USERPROFILE: home,
				TMPDIR: tmp,
				TMP: tmp,
				TEMP: tmp,
				XDG_DATA_HOME: undefined,
				PI_CONFIG_DIR: undefined,
				PI_CODING_AGENT_DIR: undefined,
				OMP_PROFILE: undefined,
				PI_PROFILE: undefined,
				PI_TEST_RUNTIME: undefined,
				...runnerEnv,
			})
			.quiet()
			.nothrow();
		const output = result.stdout.toString() + result.stderr.toString();
		const line = output.split("\n").find(entry => entry.startsWith("WRITTEN "));
		if (result.exitCode !== 0 || !line) throw new Error(output);
		const written: { lockfile: string; text: string } = JSON.parse(line.slice("WRITTEN ".length));

		expect(JSON.parse(written.text).settings).toEqual({ "fixture-plugin": { "fixture.key": "fixture-value" } });
		expect(relativePathWithinNormalizedRoot(home, written.lockfile)).toBeNull();
		expect(fs.readdirSync(dotfilesPlugins)).toEqual(["omp-plugins.lock.json"]);
		expect(fs.readFileSync(path.join(dotfilesPlugins, "omp-plugins.lock.json"), "utf8")).toBe(sentinel);
	},
	30_000,
);
