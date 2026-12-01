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
import { useTempHome, writeFiles } from "../helpers/tcodingagen30-discovery-plugins";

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
				["extension-module:hello", hello, "omp-plugins", "project", "active"],
			]);
		} finally {
			enableProvider("omp-plugins");
		}

		// The row id removes the module from the load set; the configured file path always loads (no row).
		const disabledIds = ["extension-module:hello"];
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
		expect(await discoverExtensionPaths([fleet], project, ["extension-module:guard"])).toContain(guard);
		expect(await moduleIds([])).toEqual([]);

		// With the hook disabled, only the package lane loads the file and the module id gates it.
		const hookOff = ["hook:pre:guard:guard.ts"];
		expect(await moduleIds(hookOff)).toEqual(["extension-module:guard"]);
		expect(await discoverExtensionPaths([fleet], project, [...hookOff, "extension-module:guard"])).not.toContain(
			guard,
		);
	});
});
