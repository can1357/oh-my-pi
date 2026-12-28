import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { EffectiveExtensionRoots } from "@oh-my-pi/pi-coding-agent/capability/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import {
	MarketplaceManager,
	writeInstalledPluginsRegistry,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { loadSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { printRows } from "@oh-my-pi/pi-coding-agent/ui/print-rows";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import * as piUtils from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { tuiSlash } from "../helpers/codingagen-29";

// A session refreshes skills with its own effective roots, never the process-wide CLI injection
// (`--no-extensions` in an earlier in-process `runRootCommand` leaves it at explicit-only).
const ROOTS: EffectiveExtensionRoots = { explicit: [], mode: "merge", configured: [], configuredLevel: "user" };

const harness = (cwd: string, refreshSkillsAndCommands: () => Promise<void>, extra: object = {}) => {
	const sessionManager = { getCwd: () => cwd };
	const settings = Settings.isolated({});
	return tuiSlash({
		session: {
			effectiveExtensionRoots: ROOTS,
			sessionManager,
			settings,
			refreshSkillsAndCommands,
			reloadSources: AgentSession.prototype.reloadSources,
		},
		sessionManager,
		settings,
		refreshSlashCommandState: async () => {},
		...extra,
	});
};

const skill = (name: string) => `---\nname: ${name}\ndescription: Fixture\n---\nSkill body\n`;

afterEach(() => {
	vi.restoreAllMocks();
});

describe("/plugins live enable and disable", () => {
	let root: string;
	let pluginsDir: string;
	let lockPath: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-plugins-slash-"));
		pluginsDir = path.join(root, "plugins");
		lockPath = path.join(pluginsDir, "omp-plugins.lock.json");
		spyOn(piUtils, "getPluginsDir").mockReturnValue(pluginsDir);
		spyOn(piUtils, "getPluginsLockfile").mockReturnValue(lockPath);
		spyOn(piUtils, "getMarketplacesRegistryPath").mockReturnValue(path.join(root, "marketplaces.json"));
	});

	afterEach(async () => {
		await removeWithRetries(root);
	});

	const disabledInLock = (name: string) =>
		Bun.write(
			lockPath,
			JSON.stringify({
				version: 1,
				plugins: { [name]: { version: "1.0.0", enabled: false, enabledFeatures: null } },
			}),
		);

	const installers = {
		marketplace: async () => {
			const installPath = path.join(root, "example");
			await Bun.write(path.join(installPath, "package.json"), JSON.stringify({ name: "example", version: "1.0.0" }));
			await Bun.write(path.join(installPath, "skills", "plugin-skill", "SKILL.md"), skill("plugin-skill"));
			const entry = {
				scope: "user" as const,
				installPath,
				version: "1.0.0",
				installedAt: "2026-01-01",
				lastUpdated: "2026-01-01",
				enabled: false,
			};
			await writeInstalledPluginsRegistry(path.join(pluginsDir, "installed_plugins.json"), {
				version: 2,
				plugins: { "example@local": [entry] },
			});
			await disabledInLock("example");
			return "example@local";
		},
		npm: async () => {
			const packageDir = path.join(pluginsDir, "node_modules", "example-npm");
			await disabledInLock("example-npm");
			await Bun.write(
				path.join(packageDir, "package.json"),
				JSON.stringify({ name: "example-npm", version: "1.0.0", omp: {} }),
			);
			await Bun.write(path.join(packageDir, "skills", "plugin-skill", "SKILL.md"), skill("plugin-skill"));
			return "example-npm";
		},
	};

	test.each(["marketplace", "npm"] as const)(
		"%s toggle changes the discovered skills in the running TUI session",
		async kind => {
			const id = await installers[kind]();
			let visibleSkills = 0;
			const h = harness(root, async () => {
				const { skills } = await loadSkills({ cwd: root, extensionRoots: ROOTS });
				visibleSkills = skills.filter(entry => entry.name === "plugin-skill").length;
			});
			await h.run(`/plugins enable ${id}`);
			expect(visibleSkills).toBe(1);
			await h.run(`/plugins disable ${id}`);
			expect(visibleSkills).toBe(0);
		},
	);
});

describe("/plugins list in the TUI", () => {
	// #20653: the listing went to a status toast, which natively is one row, so its lines ran together.
	test("shows the installed plugins as a report, one plugin per line", async () => {
		spyOn(PluginManager.prototype, "list").mockResolvedValue([
			{ name: "plugin-a", version: "0.1.1" },
			{ name: "plugin-c", version: "0.8.2", enabled: false },
		] as never);
		spyOn(MarketplaceManager.prototype, "listInstalledPlugins").mockResolvedValue([
			{ id: "foo@some-marketplace", scope: "user", entries: [{ version: "1.3.0" }] },
		] as never);
		const reports: { title: string; rows: string[] }[] = [];
		const h = harness(os.tmpdir(), async () => {}, {
			showCommandReport: (options: { title: string; body: () => JSXNode }) => {
				const rows = printRows(options.body, 100).map(row => stripVTControlCharacters(row).trimEnd());
				reports.push({ title: options.title, rows });
			},
		});

		await h.run("/plugins");

		expect(h.showStatus).not.toHaveBeenCalled();
		expect(reports).toEqual([
			{
				title: "Installed Plugins",
				rows: [
					"npm plugins:",
					"  plugin-a@0.1.1",
					"  plugin-c@0.8.2 (disabled)",
					"",
					"marketplace plugins:",
					"  foo@some-marketplace v1.3.0 [user]",
				],
			},
		]);
	});
});
