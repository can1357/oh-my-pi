import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { clearPluginRootsAndCaches } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { discoverAndLoadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { getAllPluginToolPaths } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import { __closeExtensionParseCacheForTests } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { getAgentDir, getPluginsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const currentPiCodingAgentPath = Bun.resolveSync("@oh-my-pi/pi-coding-agent", import.meta.dir);
const currentPiExtensionsPath = Bun.resolveSync("@oh-my-pi/pi-coding-agent/extensibility/extensions", import.meta.dir);

const command = (name: string) => `export default pi => pi.registerCommand(${name}, { handler: async () => {} });`;
const commandFrom = (specifier: string) =>
	`import { commandName } from ${JSON.stringify(specifier)};\n${command("commandName")}`;
const named = (name: string) => command(JSON.stringify(name));
const legacyExtensions = (scope: string) => `
	import { isToolCallEventType as legacy } from "${scope}/pi-coding-agent/extensibility/extensions";
	import { isToolCallEventType as modern } from ${JSON.stringify(currentPiExtensionsPath)};
	if (legacy !== modern) throw new Error("legacy extension import did not remap");
`;

describe("plugin extension discovery", () => {
	let project: TempDir;
	let home: TempDir;
	let homedir: { mockRestore(): void };
	const originalAgentDir = getAgentDir();
	const originalXdg = new Map<string, string | undefined>();

	beforeEach(() => {
		project = TempDir.createSync("pi-plugin-project-");
		home = TempDir.createSync("pi-plugin-home-");
		for (const key of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
			originalXdg.set(key, process.env[key]);
			delete process.env[key];
		}
		homedir = spyOn(os, "homedir").mockReturnValue(home.path());
		setAgentDir(path.join(home.path(), ".omp", "agent"));
	});

	afterEach(() => {
		homedir.mockRestore();
		for (const [key, value] of originalXdg) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		setAgentDir(originalAgentDir);
		__closeExtensionParseCacheForTests(); // Release the temp home's cache DB before deleting it on Windows.
		project.removeSync();
		home.removeSync();
	});

	async function install(
		name: string,
		key: "pi" | "omp",
		entry: string,
		files: Record<string, string>,
		imports?: Record<string, unknown>,
	) {
		const root = getPluginsDir();
		if (!root.startsWith(home.path() + path.sep))
			throw new Error(`Plugin fixture escaped its temporary home: ${root}`);
		const dir = path.join(root, "node_modules", name);
		await Bun.write(path.join(root, "package.json"), JSON.stringify({ dependencies: { [name]: "1.0.0" } }));
		await Bun.write(
			path.join(dir, "package.json"),
			JSON.stringify({ name, version: "1.0.0", imports, [key]: { extensions: [entry] } }),
		);
		for (const file in files) await Bun.write(path.join(dir, file), files[file]);
		return dir;
	}

	async function discover(file: string) {
		const { extensions, errors } = await discoverAndLoadExtensions([], project.path());
		return { errors, extensions, extension: extensions.find(ext => ext.path === file) };
	}

	async function expectCommand(dir: string, file: string, name: string) {
		const { errors, extensions, extension } = await discover(path.join(dir, file));
		expect(errors).toEqual([]);
		expect(extension?.commands.has(name)).toBe(true);
		return extensions;
	}

	it("refreshes module and tool admission when an installed AP manifest changes at the same path", async () => {
		const entry = "dist/extension.ts";
		const dir = await install("@demo/plugin", "omp", `./${entry}`, {
			[entry]: named("plugin-ext"),
			"dist/tool.ts": "export default () => [];\n",
		});
		const toolPath = path.join(dir, "dist", "tool.ts");
		await Bun.write(
			path.join(dir, "package.json"),
			JSON.stringify({
				name: "@demo/plugin",
				version: "1.0.0",
				omp: { extensions: ["./dist/extension.ts"], tools: "./dist/tool.ts" },
			}),
		);
		const manifestPath = path.join(dir, "plugin.json");
		const validManifest = JSON.stringify({
			$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
			name: "demo-plugin",
		});
		await Bun.write(manifestPath, validManifest);
		const initial = await discoverAndLoadExtensions([], project.path());
		expect(initial.extensions.some(ext => ext.commands.has("plugin-ext"))).toBe(true);
		expect(await getAllPluginToolPaths(project.path())).toContain(toolPath);

		await Bun.write(
			path.join(dir, "plugin.json"),
			JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "Bad--Name" }),
		);
		clearPluginRootsAndCaches();

		const result = await discoverAndLoadExtensions([], project.path());

		expect(result.extensions.find(ext => ext.path.endsWith(path.join("dist", "extension.ts")))).toBeUndefined();
		expect(await getAllPluginToolPaths(project.path())).not.toContain(toolPath);

		await Bun.write(manifestPath, validManifest);
		clearPluginRootsAndCaches();
		const repaired = await discoverAndLoadExtensions([], project.path());
		expect(repaired.extensions.some(ext => ext.commands.has("plugin-ext"))).toBe(true);
		expect(await getAllPluginToolPaths(project.path())).toContain(toolPath);
	});

	// `-e`/settings paths are filtered by the loader; legacy `.omp/settings.json#extensions`
	// is expanded separately by the native provider, so each source must reject on its own.
	it.each(["configured", "settings.json"] as const)(
		"loads a %s extension directory only when its Agent Plugins manifest is valid (§5.2)",
		async source => {
			const writePackage = async (dirName: string, pluginName: string, cmdName: string): Promise<string> => {
				const dir = path.join(project.path(), dirName);
				await Bun.write(
					path.join(dir, "plugin.json"),
					JSON.stringify({
						$schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
						name: pluginName,
					}),
				);
				await Bun.write(path.join(dir, "index.ts"), named(cmdName));
				return dir;
			};
			const valid = await writePackage("valid-pkg", "valid-pkg", "valid-ext");
			const invalid = await writePackage("invalid-pkg", "Bad--Name", "invalid-ext");
			let configuredPaths = [valid, invalid];
			if (source === "settings.json") {
				await Bun.write(
					path.join(project.path(), ".omp", "settings.json"),
					JSON.stringify({ extensions: configuredPaths }),
				);
				configuredPaths = [];
			}

			const result = await discoverAndLoadExtensions(configuredPaths, project.path());

			expect(result.extensions.some(ext => ext.commands.has("valid-ext"))).toBe(true);
			expect(result.extensions.some(ext => ext.commands.has("invalid-ext"))).toBe(false);
		},
	);

	it("loads an installed omp extension whose detached API methods retain their receiver", async () => {
		const entry = "dist/extension.ts";
		const dir = await install("@demo/plugin", "omp", `./${entry}`, {
			[entry]: `export default function(pi) {
				const { on, events: { on: listen, emit, clear } } = pi;
				on("auto_compaction_start", () => {});
				let received;
				listen("pi:model-adapter/register", value => { received = value; });
				emit("pi:model-adapter/register", "gemini-acp");
				if (received !== "gemini-acp") throw new Error("detached emit/on did not deliver payload");
				clear();
				emit("pi:model-adapter/register", "after-clear");
				if (received !== "gemini-acp") throw new Error("detached clear did not clear listeners");
			}`,
		});
		const { errors, extension } = await discover(path.join(dir, entry));
		expect(errors).toEqual([]);
		expect(extension?.handlers.get("auto_compaction_start")).toHaveLength(1);
	});

	it("loads legacy Pi package extensions, including from Windows drive-letter paths", async () => {
		const entry = "dist/extension.ts";
		const dir = await install("legacy-pi-plugin", "pi", `./${entry}`, {
			[entry]: `${legacyExtensions("@mariozechner")}
				import * as nodePath from "path";
				if (false) import("./optional-missing.js");
				import { isToolCallEventType as legacyRoot } from "@mariozechner/pi-coding-agent";
				import { isToolCallEventType as modernRoot } from ${JSON.stringify(currentPiCodingAgentPath)};
				if (legacyRoot !== modernRoot) throw new Error("legacy root import did not remap");
				if (nodePath.join("a", "b") !== ${JSON.stringify(path.join("a", "b"))}) throw new Error("node builtin failed");
				export default function(pi) {
					pi.registerTool({
						name: "legacy-pi-ext", description: "Legacy tool", parameters: pi.typebox.Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
					});
				}`,
		});
		const file = path.join(dir, entry);
		if (process.platform === "win32") expect(file).toMatch(/^[A-Za-z]:\\/);
		const { errors, extension } = await discover(file);
		expect(errors).toEqual([]);
		expect(extension?.tools.has("legacy-pi-ext")).toBe(true);
	});

	const index = "src/index.ts";
	it("resolves wildcard aliases and remaps legacy imports in their targets", async () => {
		const dir = await install(
			"package-import-plugin",
			"pi",
			`./${index}`,
			{
				[index]: commandFrom("#src/feature/command"),
				"src/feature/command.ts": `${legacyExtensions("@earendil-works")} export const commandName = "aliased";`,
			},
			{ "#src/*": "./src/*" },
		);
		await expectCommand(dir, index, "aliased");
	});

	it("honors package import conditional object order", async () => {
		const dir = await install(
			"conditional-import-plugin",
			"pi",
			`./${index}`,
			{
				[index]: commandFrom("#src/command"),
				"node/command.ts": 'export const commandName = "node";',
				"import/command.ts": 'export const commandName = "import";',
			},
			{ "#src/*": { node: "./node/*", import: "./import/*" } },
		);
		const extensions = await expectCommand(dir, index, "node");
		expect(extensions.some(ext => ext.commands.has("import"))).toBe(false);
	});

	it("leaves non-source aliases for Bun's native loaders", async () => {
		const dir = await install(
			"json-import-plugin",
			"pi",
			`./${index}`,
			{
				[index]: `import schema from "#schema" with { type: "json" };\n${command("schema.commandName")}`,
				"src/schema.json": JSON.stringify({ commandName: "json-schema-ext" }),
			},
			{ "#schema": "./src/schema.json" },
		);
		await expectCommand(dir, index, "json-schema-ext");
	});

	it.each([
		{ label: "exact null alias before a wildcard", imports: { "#src/*": "./src/*", "#src/blocked": null } },
		{
			label: "active null condition before a default",
			imports: { "#src/blocked": { node: null, default: "./src/blocked.ts" } },
		},
	])("enforces $label", async ({ imports }) => {
		const dir = await install(
			"null-import-plugin",
			"pi",
			`./${index}`,
			{
				[index]: commandFrom("#src/blocked"),
				"src/blocked.ts": 'export const commandName = "must-not-load";',
			},
			imports,
		);
		const file = path.join(dir, index);
		const { errors, extension } = await discover(file);
		expect(errors.find(err => err.path === file)?.error).toContain("#src/blocked");
		expect(extension).toBeUndefined();
	});

	it("rewrites side-effect imports of package aliases and relative siblings", async () => {
		const marker = "__pluginDiscoverySideEffects";
		const global = globalThis as typeof globalThis & Record<string, unknown>;
		const dir = await install(
			"side-effect-plugin",
			"pi",
			`./${index}`,
			{
				[index]: `import "#src/register";\nimport "./marker";\n${named("side-effect-ext")}`,
				"src/register.ts": `${legacyExtensions("@earendil-works")} globalThis.${marker} = ["alias"];`,
				"src/marker.ts": `globalThis.${marker}.push("relative");`,
			},
			{ "#src/*": "./src/*" },
		);
		try {
			await expectCommand(dir, index, "side-effect-ext");
			expect(global[marker]).toEqual(["alias", "relative"]);
		} finally {
			delete global[marker];
		}
	});

	it.each([
		[".pi/extensions/dir-entry", ".pi/extensions/dir-entry/index.ts"],
		["./extensions", "extensions/feature/index.ts"],
	])("resolves directory entry %s", async (entry, file) => {
		const dir = await install("dir-entry-plugin", "pi", entry, { [file]: named("directory") });
		await expectCommand(dir, file, "directory");
	});

	it.each([true, false])(
		"always favors a nested manifest over a decoy index (declared file exists: %s)",
		async exists => {
			const feature = "extensions/feature";
			const real = `${feature}/dist/real-ext.ts`;
			const dir = await install("nested-manifest-plugin", "pi", "./extensions", {
				[`${feature}/package.json`]: JSON.stringify({
					name: "feature-ext",
					version: "1.0.0",
					omp: { extensions: ["./dist/real-ext.ts"] },
				}),
				[`${feature}/index.ts`]: named("decoy"),
				...(exists ? { [real]: named("manifest") } : {}),
			});
			const extensions = exists
				? await expectCommand(dir, real, "manifest")
				: (await discover(path.join(dir, real))).extensions;
			expect(extensions.some(ext => ext.commands.has("decoy"))).toBe(false);
		},
	);

	it("skips .d.ts files while scanning a flat extensions directory", async () => {
		const file = "extensions/ext.js";
		const dir = await install("dts-plugin", "omp", "./extensions", {
			[file]: named("javascript"),
			"extensions/ext.d.ts": "export default function (pi: unknown): void;",
		});
		const extensions = await expectCommand(dir, file, "javascript");
		expect(extensions.some(ext => ext.path.endsWith("ext.d.ts"))).toBe(false);
	});
});
