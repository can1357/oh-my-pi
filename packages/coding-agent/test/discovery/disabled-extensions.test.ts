import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	disableProvider,
	enableProvider,
	initializeWithSettings,
	loadCapability,
} from "@oh-my-pi/pi-coding-agent/discovery";
import { discoverExtensionPaths } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { type ExtensionState, isShadowedExtension } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/types";
import { loadAllExtensions } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/state-manager";
import { clearDiscoveryCaches, useTempHome, writeFiles } from "../helpers/tcodingagen30-discovery-plugins";

describe("disabledExtensions runtime filtering", () => {
	const ctx = useTempHome("omp-disabled-ext-home-");
	let project = "";
	const loadContextFiles = (includeDisabled?: boolean) =>
		loadCapability<ContextFile>(contextFileCapability.id, { cwd: project, includeDisabled });
	/** Dashboard states of the project AGENTS.md (at `agentsRel`) and .claude/CLAUDE.md rows. */
	const dashboardStates = async (disabledIds: string[] | undefined, agentsRel = "AGENTS.md") => {
		const dashboard = await loadAllExtensions(project, disabledIds);
		const agents = dashboard.find(row => row.path === path.join(project, agentsRel));
		const claude = dashboard.find(row => row.path === path.join(project, ".claude", "CLAUDE.md"));
		return { agents, claude, states: [agents?.state, claude?.state] };
	};
	/** Replaces .omp/AGENTS.md with a lower-priority root AGENTS.md competing against .claude/CLAUDE.md. */
	const useClaudeCompetitor = async () => {
		await fs.rm(path.join(project, ".omp", "AGENTS.md"));
		await writeFiles(project, { "AGENTS.md": "# agents\n", ".claude/CLAUDE.md": "# claude\n" });
	};

	beforeEach(async () => {
		resetSettingsForTest();
		project = path.join(ctx.home, "project");
		await Bun.write(path.join(project, ".omp", "AGENTS.md"), "# project instructions\n");
		const overrides = { disabledExtensions: ["context-file:project:AGENTS.md"] };
		initializeWithSettings(await Settings.init({ inMemory: true, cwd: project, overrides }));
	});
	afterEach(resetSettingsForTest);

	test("hides disabled context files from runtime loads unless includeDisabled", async () => {
		expect((await loadContextFiles()).items).toHaveLength(0);
		const dashboard = await loadContextFiles(true);
		expect(dashboard.items.map(file => path.basename(file.path))).toEqual(["AGENTS.md"]);
	});

	test("keeps the runtime context winner active in the dashboard when its competitor is disabled", async () => {
		await useClaudeCompetitor();
		const disabledIds = ["context-file:project:CLAUDE.md", "context-file:user:CLAUDE.md"];
		initializeWithSettings(Settings.isolated({ disabledExtensions: disabledIds }));

		expect((await loadContextFiles()).items.map(file => path.basename(file.path))).toContain("AGENTS.md");
		expect((await dashboardStates(disabledIds)).states).toEqual(["active", "disabled"]);
	});

	test.each<[string[], string[] | undefined, ExtensionState[]]>([
		// The caller's session-local list wins over process-global settings that disable nothing.
		[[], ["context-file:project:CLAUDE.md", "context-file:user:CLAUDE.md"], ["active", "disabled"]],
		// Omitted caller IDs mean an empty snapshot, not the global disabled list.
		[["context-file:project:CLAUDE.md"], undefined, ["shadowed", "active"]],
	])("global %j + caller %j dashboard states %j", async (globalIds, callerIds, expected) => {
		await useClaudeCompetitor();
		initializeWithSettings(Settings.isolated({ disabledExtensions: globalIds }));
		expect((await dashboardStates(callerIds)).states).toEqual(expected);
	});

	test("marks a disabled lower-priority row shadowed when an enabled higher-priority item owns the key", async () => {
		// Enabled .omp/AGENTS.md (priority 100) owns project depth 0; disable a lower-priority CLAUDE.md there.
		await Bun.write(path.join(project, ".claude", "CLAUDE.md"), "# disabled lower-priority instructions\n");
		const disabledIds = ["context-file:project:CLAUDE.md"];
		initializeWithSettings(Settings.isolated({ disabledExtensions: disabledIds }));

		const { claude, states } = await dashboardStates(disabledIds, path.join(".omp", "AGENTS.md"));
		expect(states).toEqual(["active", "disabled"]);
		// Stays shadowed so the dashboard does not offer it as an independently toggleable row.
		expect(claude && isShadowedExtension(claude)).toBe(true);
	});

	test("lists configured package modules exactly as the loader gates them (#17736)", async () => {
		const fleet = path.join(project, "fleet");
		const hello = path.join(fleet, "extensions", "hello.ts");
		const loose = path.join(project, "loose.ts");
		await writeFiles(project, {
			"fleet/package.json": JSON.stringify({ omp: { extensions: ["./extensions/hello.ts"] } }),
			"fleet/extensions/hello.ts": "export default function hello() {}\n",
			"loose.ts": "export default function loose() {}\n",
		});
		const roots: EffectiveExtensionRoots = {
			explicit: [],
			mode: "merge",
			configured: [fleet, loose],
			configuredLevel: "project",
		};
		const moduleRows = async (disabledIds: string[]) =>
			(await loadAllExtensions(project, disabledIds, roots)).filter(row => row.kind === "extension-module");

		// The provider switch does not stop the loader importing configured modules, so rows stay active.
		disableProvider("omp-plugins");
		try {
			const rows = await moduleRows([]);
			expect(rows.map(row => [row.id, row.path, row.source.provider, row.source.level, row.state])).toEqual([
				["extension-module:fleet", hello, "omp-plugins", "project", "active"],
			]);
		} finally {
			enableProvider("omp-plugins");
		}

		// The row id removes the module from the load set; the configured file path always loads (no row).
		const disabledIds = ["extension-module:fleet"];
		const [disabledRow] = await moduleRows(disabledIds);
		expect([disabledRow?.state, disabledRow?.disabledReason]).toEqual(["disabled", "item-disabled"]);
		const loaded = await discoverExtensionPaths([...roots.configured], project, disabledIds);
		expect(loaded).not.toContain(hello);
		expect(loaded).toContain(loose);
	});

	test("omits a package module the package's hook factory already loads", async () => {
		const fleet = path.join(project, "fleet");
		const guard = path.join(fleet, "hooks", "pre", "guard.ts");
		await writeFiles(project, {
			"fleet/package.json": JSON.stringify({ omp: { extensions: ["./hooks/pre/guard.ts"] } }),
			"fleet/hooks/pre/guard.ts": "export default function guard() {}\n",
		});
		// The loader's hook discovery reads configured package roots from disk.
		await Bun.write(path.join(ctx.home, ".omp", "agent", "config.yml"), `extensions:\n  - ${fleet}\n`);
		const roots: EffectiveExtensionRoots = {
			explicit: [],
			mode: "merge",
			configured: [fleet],
			configuredLevel: "user",
		};
		const moduleIds = async (disabledIds: string[]) =>
			(await loadAllExtensions(project, disabledIds, roots))
				.filter(row => row.kind === "extension-module")
				.map(row => row.id);

		// Hook discovery adds the file first, so the module id cannot unload it: no row.
		expect(await discoverExtensionPaths([fleet], project, ["extension-module:fleet"])).toContain(guard);
		expect(await moduleIds([])).toEqual([]);

		// With the hook disabled, only the package lane loads the file and the module id gates it.
		const hookOff = ["hook:pre:guard:guard.ts"];
		expect(await moduleIds(hookOff)).toEqual(["extension-module:fleet"]);
		expect(await discoverExtensionPaths([fleet], project, [...hookOff, "extension-module:fleet"])).not.toContain(
			guard,
		);
	});

	test("names installed plugin modules after their package so same-named entries toggle apart (#23139)", async () => {
		// The project plugin root keeps the fixture under the temp home, whatever XDG says.
		const pluginRoot = path.join(project, ".omp", "plugins");
		const modules = path.join(pluginRoot, "node_modules");
		const caveman = path.join(modules, "omp-caveman", "src", "index.ts");
		const tips = path.join(modules, "omp-you-should-know", "src", "index.ts");
		const multi = ["extension/index.ts", "extra.ts"].map(entry => path.join(modules, "multi", entry));
		const manifest = (name: string, omp: Record<string, unknown>) => JSON.stringify({ name, version: "1.0.0", omp });
		await writeFiles(pluginRoot, {
			"package.json": JSON.stringify({
				dependencies: { "omp-caveman": "1.0.0", "omp-you-should-know": "1.0.0", multi: "1.0.0" },
			}),
			"node_modules/omp-caveman/package.json": manifest("omp-caveman", { extensions: ["./src/index.ts"] }),
			"node_modules/omp-you-should-know/package.json": manifest("omp-you-should-know", {
				name: "ysk",
				description: "Shortcut tips",
				extensions: ["./src/index.ts"],
			}),
			"node_modules/multi/package.json": manifest("multi", { extensions: ["./extension/index.ts", "./extra.ts"] }),
			...Object.fromEntries(
				[caveman, tips, ...multi].map(file => [path.relative(pluginRoot, file), "export default () => {};\n"]),
			),
		});
		const roots: EffectiveExtensionRoots = { explicit: [], mode: "merge", configured: [], configuredLevel: "user" };

		const disabledIds = ["extension-module:omp-caveman"];
		const rows = (await loadAllExtensions(project, disabledIds, roots)).filter(
			row => row.kind === "extension-module",
		);
		expect(rows.map(row => [row.id, row.description, row.state])).toEqual([
			["extension-module:omp-caveman", undefined, "disabled"],
			["extension-module:ysk", "Shortcut tips", "active"],
			["extension-module:multi/extension", undefined, "active"],
			["extension-module:multi/extra", undefined, "active"],
		]);

		const loaded = await discoverExtensionPaths([], project, disabledIds);
		expect(loaded).not.toContain(caveman);
		expect(loaded).toEqual(expect.arrayContaining([tips, ...multi]));
	});

	test("keeps a plugin module's id when an optional feature adds a sibling entry", async () => {
		const pluginRoot = path.join(project, ".omp", "plugins");
		const extra = path.join(pluginRoot, "node_modules", "feat", "extra.ts");
		const omp = { extensions: ["./base.ts"], features: { extra: { extensions: ["./extra.ts"] } } };
		await writeFiles(pluginRoot, {
			"package.json": JSON.stringify({ dependencies: { feat: "1.0.0" } }),
			"node_modules/feat/package.json": JSON.stringify({ name: "feat", version: "1.0.0", omp }),
			"node_modules/feat/base.ts": "export default () => {};\n",
			"node_modules/feat/extra.ts": "export default () => {};\n",
		});
		const roots: EffectiveExtensionRoots = { explicit: [], mode: "merge", configured: [], configuredLevel: "user" };
		const disabledIds = ["extension-module:feat/base"];
		const state = async () => ({
			rows: (await loadAllExtensions(project, disabledIds, roots))
				.filter(row => row.kind === "extension-module")
				.map(row => [row.id, row.state]),
			loaded: (await discoverExtensionPaths([], project, disabledIds)).filter(file => file.includes("feat")),
		});

		// Feature off: the base entry alone still carries the stem, so the id survives enabling it.
		expect(await state()).toEqual({ rows: [["extension-module:feat/base", "disabled"]], loaded: [] });

		await Bun.write(
			path.join(pluginRoot, "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: { feat: { version: "1.0.0", enabled: true, enabledFeatures: ["extra"] } },
				settings: {},
			}),
		);
		clearDiscoveryCaches();
		expect(await state()).toEqual({
			rows: [
				["extension-module:feat/base", "disabled"],
				["extension-module:feat/extra", "active"],
			],
			loaded: [extra],
		});
	});
});
