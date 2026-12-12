import { describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getProjectDir, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { disableStartupChrome } from "../helpers/Ucodingagen27";
import { createModeHarness } from "../helpers/tcodingagen19";
import { skillMd, useTempHome, writeFiles } from "../helpers/tcodingagen30-discovery-plugins";

const PLUGIN = "sample@live-market";
const SKILLS = ["market-retired", "market-fresh", "market-final"];
const SURFACES = ["explicit arguments", "picker"] as const;
const MCP_FIXTURE = path.join(import.meta.dir, "../fixtures/notifications-mcp.ts");

async function writeVersion(marketplace: string, version: string, skill: string): Promise<void> {
	await writeFiles(marketplace, {
		".claude-plugin/marketplace.json": JSON.stringify({
			name: "live-market",
			owner: { name: "Fixture" },
			plugins: [{ name: "sample", source: `./${version}`, version }],
		}),
		[`${version}/skills/${skill}/SKILL.md`]: skillMd(`name: ${skill}\ndescription: Skill from ${version}`),
		[`${version}/commands/${skill}.md`]: `Command from ${version}`,
		[`${version}/agents/${skill}.md`]: `---\nname: ${skill}\ndescription: Agent for ${skill}\n---\nAgent prompt.`,
	});
}

describe("interactive marketplace changes", () => {
	const home = useTempHome("omp-marketplace-tui-");

	async function open() {
		// Use a non-default agent dir so even an existing XDG app root cannot redirect plugin writes.
		setAgentDir(path.join(home.home, "agent"));
		const previousProject = getProjectDir();
		const h = await createModeHarness({
			session: () => ({ settings: Settings.isolated({ "spelling.autocomplete": "off" }) }),
		});
		const dispose = async () => {
			setProjectDir(previousProject);
			await h.dispose();
		};
		setProjectDir(h.dir);
		try {
			disableStartupChrome(h.session.settings);
			await writeFiles(h.dir, { ".omp/settings.json": "{}" });
			await h.mode.init({ suppressWelcomeIntro: true });
		} catch (err) {
			await dispose();
			throw err;
		}
		const run = async (command: string) => {
			expect(await executeBuiltinSlashCommand(command, { ctx: h.mode })).toBe(true);
		};
		const status = (...messages: string[]) =>
			h.term.waitFor(rows => messages.every(text => rows.some(row => row.includes(text))));
		const pick = async (verb: "install" | "uninstall") => {
			await run(`/marketplace ${verb}`);
			await h.term.waitFor(() => h.mode.editorAreaDialogOpen());
			h.term.press("enter");
			await h.term.waitFor(() => !h.mode.editorAreaDialogOpen());
		};
		return { h, dispose, run, status, pick, marketplace: path.join(home.home, "marketplace") };
	}

	it.each(SURFACES)("refreshes skills, commands, and agents without reconnecting MCP via %s", async surface => {
		const { h, dispose, run, status, pick, marketplace } = await open();
		const mcp = new MCPManager(h.dir, async () => ({
			configs: { fixture: { type: "stdio", command: process.execPath, args: [MCP_FIXTURE] } },
			sources: {},
			exaApiKeys: [],
		}));
		h.mode.mcpManager = mcp;
		try {
			expect((await mcp.discoverAndConnect({ startupTimeoutMs: 0 })).errors.size).toBe(0);
			const connection = mcp.getConnection("fixture");
			expect(connection).toBeDefined();
			const task = await TaskTool.create({
				cwd: h.dir,
				hasUI: false,
				settings: h.session.settings,
				effectiveExtensionRoots: () => h.session.effectiveExtensionRoots,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
			} as unknown as ToolSession);
			const expectLive = (expected: string[]) => {
				expect(h.session.skills.filter(skill => SKILLS.includes(skill.name)).map(skill => skill.name)).toEqual(
					expected,
				);
				expect(SKILLS.filter(skill => h.mode.skillCommands.has(`skill:${skill}`))).toEqual(expected);
				expect(
					SKILLS.filter(skill => h.session.slashCommands.some(command => command.name === `sample:${skill}`)),
				).toEqual(expected);
				const taskDescription = task.description;
				expect(SKILLS.filter(skill => taskDescription.includes(`Agent for ${skill}`))).toEqual(expected);
				expect(mcp.getConnection("fixture")).toBe(connection);
			};

			await writeVersion(marketplace, "1.0.0", "market-retired");
			await run(`/marketplace add ${marketplace}`);
			expectLive([]);
			if (surface === "picker") {
				await pick("install");
				await status("Installed sample from live-market");
			} else await run(`/marketplace install --scope project ${PLUGIN}`);
			expectLive(["market-retired"]);

			await writeVersion(marketplace, "2.0.0", "market-fresh");
			await run("/marketplace update live-market");
			if (surface === "picker") {
				await status("Updated marketplace: live-market");
				await pick("install");
				await status("Installed sample from live-market");
			} else await run(`/marketplace upgrade --scope project ${PLUGIN}`);
			expectLive(["market-fresh"]);

			if (surface === "picker") {
				await pick("uninstall");
				await status(`Uninstalled ${PLUGIN}`);
			} else {
				await writeVersion(marketplace, "3.0.0", "market-final");
				await run("/marketplace update live-market");
				await run("/marketplace upgrade");
				expectLive(["market-final"]);
				await run(`/marketplace uninstall --scope project ${PLUGIN}`);
			}
			expectLive([]);

			await run("/reload-plugins");
			await h.term.waitFor(() => {
				const reconnected = mcp.getConnection("fixture");
				return reconnected !== undefined && reconnected !== connection;
			});
		} finally {
			await mcp.disconnectAll();
			await dispose();
		}
	});

	it.each(SURFACES)("reports a committed change and the failed live refresh separately via %s", async surface => {
		const { h, dispose, run, status, pick, marketplace } = await open();
		const commands = () => h.session.slashCommands.map(command => command.name);
		const submit = (command: string) => {
			h.term.paste(command);
			h.term.press("enter");
		};
		try {
			await writeVersion(marketplace, "1.0.0", "market-retired");
			await run(`/marketplace add ${marketplace}`);
			void h.mode.getUserInput();

			const refresh = spyOn(h.mode, "refreshSlashCommandState");
			refresh.mockRejectedValueOnce(new Error("commands unavailable"));
			if (surface === "picker") await pick("install");
			else submit(`/marketplace install --scope project ${PLUGIN}`);
			await status(
				"Installed sample from live-market",
				"Plugin refresh failed: commands unavailable",
				"/reload-plugins to retry",
			);
			expect(h.session.skills.some(skill => skill.name === "market-retired")).toBe(true);
			expect(commands()).not.toContain("sample:market-retired");
			await run("/marketplace installed");
			await status("Installed plugins:", PLUGIN);
			await run("/reload-plugins");
			expect(commands()).toContain("sample:market-retired");

			refresh.mockRejectedValueOnce(new Error("commands unavailable after uninstall"));
			if (surface === "picker") await pick("uninstall");
			else submit(`/marketplace uninstall --scope project ${PLUGIN}`);
			await status(`Uninstalled ${PLUGIN}`, "Plugin refresh failed: commands unavailable after uninstall");
			await run("/marketplace installed");
			await status("No marketplace plugins installed");
			await run("/reload-plugins");
			expect(commands()).not.toContain("sample:market-retired");
		} finally {
			await dispose();
		}
	});
});
