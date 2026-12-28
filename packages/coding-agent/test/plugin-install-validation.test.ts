import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import {
	mockSpawn,
	simulateInstall,
	usePluginEnv,
	writeLock,
	writeManifest,
	writePackage,
} from "./helpers/tcodingagen39-plugin-install";

const okSource = (command: string) =>
	`export default function(pi) { pi.registerCommand("${command}", { handler: async () => {} }); }\n`;
const missingPeerSource =
	'import { missing } from "missing-peer";\nexport default function(pi) { pi.registerCommand(String(missing), { handler: async () => {} }); }\n';

/** `[manifest, files]` for a package whose single extension lives at dist/extension.ts. */
function extensionPackage(
	version: string,
	source: string,
	peerDependencies?: Record<string, string>,
): [Record<string, unknown>, Record<string, string>] {
	return [
		{ version, peerDependencies, omp: { extensions: ["./dist/extension.ts"] } },
		{ "dist/extension.ts": source },
	];
}
const brokenPackage = (version: string) => extensionPackage(version, missingPeerSource, { "missing-peer": "^1.0.0" });

describe("PluginManager.install load validation", () => {
	const env = usePluginEnv();
	const bunLock = () => path.join(env.dir, "bun.lock");
	const pluginFile = (name: string, file: string) => Bun.file(path.join(env.nodeModules, name, file));

	/** Asserts the manifest, package tree and plugin lock entry are back at v1.0.0 with the `marker` extension. */
	async function expectRestored(name: string, dependencies: Record<string, string>, marker: string) {
		expect((await Bun.file(env.pkgJson).json()).dependencies).toEqual(dependencies);
		expect((await pluginFile(name, "package.json").json()).version).toBe("1.0.0");
		const extension = await pluginFile(name, "dist/extension.ts").text();
		expect(extension).toContain(marker);
		expect(extension).not.toContain("missing-peer");
		const lock = await Bun.file(env.lockfile).json();
		expect(lock.plugins[name]).toEqual({ version: "1.0.0", enabledFeatures: null, enabled: true });
	}

	// #11634: bun caches the registry packument per its Cache-Control TTL, so the npm
	// branch must pass `--no-cache` for new versions to resolve; the spec, including
	// a version pin or npm: protocol, must survive unchanged.
	test.each([
		["npm:pi-figma-remote-auth", "pi-figma-remote-auth"],
		["welcome-plugin@0.1.9", "welcome-plugin"],
	])("installs %s with --no-cache under the resolved name %s", async (spec, name) => {
		const calls = mockSpawn(env, () =>
			simulateInstall(env, name, spec, ...extensionPackage("1.2.3", okSource("ok"))),
		);

		const result = await new PluginManager(env.root).install(spec);

		expect(calls).toEqual([[process.execPath, "install", "--no-cache", spec]]);
		expect(result).toMatchObject({ name, version: "1.2.3", path: path.join(env.nodeModules, name) });
	});

	test("forces bun to replace an existing scoped npm plugin", async () => {
		const name = "@scope/plugin";
		await writePackage(env, name, ...extensionPackage("1.0.3", okSource("scoped")));
		await writeManifest(env, { [name]: "^1.0.3" });
		let cwd: string | undefined;
		// The manager prunes the stale edge first; bun writes the resolved edge back.
		const calls = mockSpawn(env, (_cmd, spawnCwd) => {
			cwd = spawnCwd;
			return writeManifest(env, { [name]: "^1.0.3" });
		});

		const result = await new PluginManager(env.root).install(name, { force: true });

		expect(calls).toEqual([[process.execPath, "install", "--no-cache", "--force", name]]);
		expect(cwd).toBe(env.dir);
		expect(result.version).toBe("1.0.3");
		expect((await Bun.file(env.pkgJson).json()).dependencies).toEqual({ [name]: "^1.0.3" });
	});

	test.each([
		[
			"the extension factory throws",
			...extensionPackage("1.0.0", 'export default function() { throw new Error("factory-time failure"); }\n'),
			/factory-time failure/,
		],
		["the extension cannot resolve its dependencies", ...brokenPackage("1.0.0"), /missing-peer/],
		[
			"the manifest declares a missing extension entry",
			{ version: "1.0.0", omp: { extensions: ["./dist/valid.ts", "./dist/missing.ts"] } },
			{ "dist/valid.ts": okSource("valid-ext") },
			/dist\/missing\.ts/,
		],
	] as const)(
		"rolls back a first install when %s, removing the new bun.lock",
		async (_label, manifest, files, error) => {
			mockSpawn(env, async () => {
				await Bun.write(bunLock(), '# bun.lock\n"bad-plugin": "1.0.0"\n');
				await simulateInstall(env, "bad-plugin", "1.0.0", manifest, files);
			});

			await expect(new PluginManager(env.root).install("bad-plugin")).rejects.toThrow(error);

			expect((await Bun.file(env.pkgJson).json()).dependencies ?? {}).toEqual({});
			expect(await pluginFile("bad-plugin", "package.json").exists()).toBe(false);
			expect(await Bun.file(env.lockfile).exists()).toBe(false);
			expect(await Bun.file(bunLock()).exists()).toBe(false);
		},
	);

	test("restores the previous package tree when an npm reinstall fails validation", async () => {
		await writeManifest(env, { "broken-plugin": "1.0.0" });
		await writeLock(env, "broken-plugin", "1.0.0");
		await writePackage(env, "broken-plugin", ...extensionPackage("1.0.0", okSource("old-ok")));
		mockSpawn(env, () => simulateInstall(env, "broken-plugin", "2.0.0", ...brokenPackage("2.0.0")));

		await expect(new PluginManager(env.root).install("broken-plugin")).rejects.toThrow(/missing-peer/);

		await expectRestored("broken-plugin", { "broken-plugin": "1.0.0" }, "old-ok");
	});

	test("restores the git plugin tree and original bun.lock pin when a different-ref reinstall fails (#3069)", async () => {
		await writeManifest(env, { "git-plugin": "github:org/plugin#v1" });
		const originalLock = '# bun.lock\n"git-plugin": "github:org/plugin#sha-v1"\n';
		await Bun.write(bunLock(), originalLock);
		await writeLock(env, "git-plugin", "1.0.0");
		await writePackage(env, "git-plugin", ...extensionPackage("1.0.0", okSource("git-old-ok")));
		// Both `bun install` and the follow-up `bun update` rewrite the pin before validation.
		const calls = mockSpawn(env, async cmd => {
			await Bun.write(bunLock(), `# bun.lock\n"git-plugin": "github:org/plugin#sha-${cmd[1]}"\n`);
			if (cmd[1] === "install") {
				await simulateInstall(env, "git-plugin", "github:org/plugin#v2", ...brokenPackage("2.0.0"));
			}
		});

		await expect(new PluginManager(env.root).install("github:org/plugin#v2")).rejects.toThrow(/missing-peer/);

		expect(calls).toEqual([
			[process.execPath, "install", "github:org/plugin#v2"],
			[process.execPath, "pm", "cache"],
			[process.execPath, "update", "git-plugin"],
		]);
		expect(await Bun.file(bunLock()).text()).toBe(originalLock);
		await expectRestored("git-plugin", { "git-plugin": "github:org/plugin#v1" }, "git-old-ok");
	});

	test("rolls back when an unknown feature is requested after a git reinstall", async () => {
		// Feature validation runs between bun install/update and extension validation.
		await writeManifest(env, { "git-plugin": "github:org/plugin" });
		const originalLock = '# bun.lock\n"git-plugin": "github:org/plugin#sha-v1"\n';
		await Bun.write(bunLock(), originalLock);
		const [manifest, files] = extensionPackage("1.0.0", okSource("git-old-ok"));
		await writePackage(
			env,
			"git-plugin",
			{ ...manifest, omp: { extensions: ["./dist/extension.ts"], features: { keep: { description: "keep me" } } } },
			files,
		);
		mockSpawn(env, cmd => Bun.write(bunLock(), `# bun.lock\n"git-plugin": "github:org/plugin#sha-${cmd[1]}"\n`));

		await expect(new PluginManager(env.root).install("github:org/plugin[ghost]")).rejects.toThrow(/Unknown feature/);

		expect(await Bun.file(bunLock()).text()).toBe(originalLock);
		expect((await Bun.file(env.pkgJson).json()).dependencies).toEqual({ "git-plugin": "github:org/plugin" });
	});
});
