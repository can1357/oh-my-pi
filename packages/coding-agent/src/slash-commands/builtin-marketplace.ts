import { errorMessage } from "@oh-my-pi/pi-utils";
import { reset as resetCapabilities } from "../capability";
import {
	clearPluginRootsAndCaches,
	resolveActiveProjectRegistryPath,
	resolveOrDefaultProjectRegistryPath,
} from "../discovery/helpers.js";
import type { ExtensionReloadResult } from "../extensibility/extensions/runner";
import type { MarketplaceManager } from "../extensibility/plugins/marketplace/manager";
import type { InteractiveModeContext } from "../modes/types";
import { setExtensionTerminalTitle } from "../utils/title-generator";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import { clearThen, subcommands, thenClear } from "./helpers/spec-handlers";
import { parseMarketplaceInstallArgs, parsePluginScopeArgs } from "./marketplace-install-parser";
import type { SlashCommandSpec } from "./types";

// Lazy loaders: keep marketplace/plugin/MCP-controller modules off interactive-mode startup
// until the user actually invokes `/marketplace`, `/plugins`, or `/reload-plugins`.
async function loadMarketplaceHelper() {
	return await import("./helpers/marketplace-manager");
}
async function loadPluginManager() {
	return (await import("../extensibility/plugins")).PluginManager;
}

/** Refresh plugin discovery. Restart extension instances only when explicitly requested. */
export async function reloadTuiPluginState(
	ctx: InteractiveModeContext,
	restartExtensions = false,
): Promise<ExtensionReloadResult | null> {
	const projectPath = await resolveActiveProjectRegistryPath(ctx.sessionManager.getCwd());
	clearPluginRootsAndCaches(projectPath ? [projectPath] : undefined);
	const { refreshAgentDiscovery } = await import("../task");
	await refreshAgentDiscovery(ctx.sessionManager.getCwd(), ctx.session.effectiveExtensionRoots);
	await ctx.refreshSkillState();
	if (!restartExtensions) await ctx.refreshSlashCommandState();
	resetCapabilities();
	if (ctx.mcpManager) {
		const { MCPCommandController } = await import("../modes/controllers/mcp-command-controller");
		await new MCPCommandController(ctx).reloadServers();
	}
	const result = restartExtensions
		? await ctx.session.extensionRunner?.reloadExtensions(() => setExtensionTerminalTitle(""))
		: null;
	if (restartExtensions) await ctx.refreshSlashCommandState();
	return result ?? null;
}

function extensionReloadFailure(result: ExtensionReloadResult | null | void): string | undefined {
	if (!result?.errors.length) return;
	const paths = result.errors.map(({ path }) => path).join(", ");
	return `Plugin reload completed with errors. Check the log for details: ${paths}`;
}

const QUICK_START = "/marketplace add anthropics/claude-plugins-official";

function marketplaceHelp(tui: boolean): string {
	return [
		"Marketplace commands:",
		`  /marketplace                              ${tui ? "Browse and install plugins" : "List configured marketplaces"}`,
		"  /marketplace add <source>                  Add a marketplace (e.g. owner/repo)",
		"  /marketplace remove <name>                 Remove a marketplace",
		"  /marketplace update [name]                 Re-fetch catalog(s)",
		"  /marketplace list                          List configured marketplaces",
		"  /marketplace discover [marketplace]        Browse available plugins",
		"  /marketplace install <name@marketplace>    Install a plugin",
		"  /marketplace uninstall <name@marketplace>  Uninstall a plugin",
		"  /marketplace installed                     List installed plugins",
		"  /marketplace upgrade [name@marketplace]    Upgrade plugin(s)",
		"",
		"Quick start:",
		`  ${QUICK_START}`,
		...(tui ? ["  /marketplace                               (opens interactive browser)"] : []),
	].join("\n");
}

/** Where a `/marketplace` subcommand reports, and how its output differs between the TUI and ACP. */
interface MarketplaceIo {
	tui: boolean;
	output: (text: string) => Promise<void> | void;
	/** Reload plugin state after install, uninstall, or upgrade (ACP only). */
	reload?: (() => Promise<unknown>) | undefined;
}

/** Run one `/marketplace` subcommand; returns false when it was rejected (the reason is already reported). */
async function runMarketplaceVerb(
	verb: string,
	rest: string,
	mgr: MarketplaceManager,
	io: MarketplaceIo,
): Promise<boolean> {
	const { output } = io;
	const reject = async (text: string) => {
		await output(text);
		return false;
	};
	const listMarketplaces = async (short: boolean) => {
		const marketplaces = await mgr.listMarketplaces();
		const lines = marketplaces.map(m => `  ${m.name}  ${m.sourceUri}`).join("\n");
		if (short) await output(marketplaces.length === 0 ? "No marketplaces configured." : `Marketplaces:\n${lines}`);
		else if (marketplaces.length > 0) {
			await output(
				`Marketplaces:\n${lines}\n\nUse /marketplace discover to browse plugins, or /marketplace help for all commands`,
			);
		} else {
			const browse = io.tui
				? "browse plugins with /marketplace or /marketplace discover"
				: "browse with /marketplace discover";
			await output(`No marketplaces configured.\n\nGet started:\n  ${QUICK_START}\n\nThen ${browse}`);
		}
		return true;
	};
	switch (verb) {
		case "add": {
			if (!rest) return reject("Usage: /marketplace add <source>");
			const entry = await mgr.addMarketplace(rest);
			await output(`Added marketplace: ${entry.name}`);
			return true;
		}
		case "remove":
		case "rm":
			if (!rest) return reject("Usage: /marketplace remove <name>");
			await mgr.removeMarketplace(rest);
			await output(`Removed marketplace: ${rest}`);
			return true;
		case "update":
			if (rest) {
				await mgr.updateMarketplace(rest);
				await output(`Updated marketplace: ${rest}`);
			} else {
				await output(`Updated ${(await mgr.updateAllMarketplaces()).length} marketplace(s)`);
			}
			return true;
		case "discover": {
			const plugins = await mgr.listAvailablePlugins(rest || undefined);
			if (plugins.length === 0) {
				const marketplaces = await mgr.listMarketplaces();
				await output(
					marketplaces.length === 0
						? `No marketplaces configured. Try:\n  ${QUICK_START}`
						: "No plugins available in configured marketplaces",
				);
				return true;
			}
			const lines = ["Available plugins:"];
			for (const plugin of plugins) {
				const name = `${plugin.name}${plugin.version ? `@${plugin.version}` : ""}`;
				if (io.tui) lines.push(`  ${name}${plugin.description ? ` - ${plugin.description}` : ""}`);
				else {
					lines.push(`  - ${name}`);
					if (plugin.description) lines.push(`      ${plugin.description}`);
				}
			}
			await output(lines.join("\n"));
			return true;
		}
		case "install": {
			const parsed = parseMarketplaceInstallArgs(rest);
			if ("error" in parsed) return reject(parsed.error);
			const atIndex = parsed.installSpec.lastIndexOf("@");
			const pluginName = parsed.installSpec.slice(0, atIndex);
			const marketplace = parsed.installSpec.slice(atIndex + 1);
			await mgr.installPlugin(pluginName, marketplace, { force: parsed.force, scope: parsed.scope });
			await io.reload?.();
			await output(`Installed ${pluginName} from ${marketplace}`);
			return true;
		}
		case "uninstall": {
			const parsed = parsePluginScopeArgs(
				rest,
				"Usage: /marketplace uninstall [--scope user|project] <name@marketplace>",
			);
			if ("error" in parsed) return reject(parsed.error);
			await mgr.uninstallPlugin(parsed.pluginId, parsed.scope);
			await io.reload?.();
			await output(`Uninstalled ${parsed.pluginId}`);
			return true;
		}
		case "installed": {
			const installed = await mgr.listInstalledPlugins();
			const lines = installed.map(
				p => `  ${p.id} [${p.scope}]${p.shadowedBy ? " [shadowed]" : ""} (${p.entries.length} entry)`,
			);
			await output(
				installed.length === 0 ? "No marketplace plugins installed" : `Installed plugins:\n${lines.join("\n")}`,
			);
			return true;
		}
		case "upgrade": {
			if (rest) {
				const parsed = parsePluginScopeArgs(
					rest,
					"Usage: /marketplace upgrade [--scope user|project] <name@marketplace>",
				);
				if ("error" in parsed) return reject(parsed.error);
				const result = await mgr.upgradePlugin(parsed.pluginId, parsed.scope);
				await io.reload?.();
				await output(`Upgraded ${parsed.pluginId} to ${result.version}`);
				return true;
			}
			const results = await mgr.upgradeAllPlugins();
			if (results.length === 0) {
				await output("All marketplace plugins are up to date");
				return true;
			}
			await io.reload?.();
			const lines = results.map(r => `  ${r.pluginId}: ${r.from} -> ${r.to}`);
			await output(`Upgraded ${results.length} plugin(s):\n${lines.join("\n")}`);
			return true;
		}
		case "help":
			await output(marketplaceHelp(io.tui));
			return true;
		case "list":
			return listMarketplaces(!io.tui);
		case "":
			return listMarketplaces(false);
		default:
			// The TUI lists marketplaces for anything it does not recognize.
			if (io.tui) return listMarketplaces(false);
			return reject(`Unknown /marketplace subcommand: ${verb}. Use /marketplace help for available commands.`);
	}
}

export const BUILTIN_MARKETPLACE_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "marketplace",
		icon: "cart",
		description: "Manage marketplace plugin sources and installed plugins",
		acpDescription: "Manage plugins from marketplaces",
		acpInputHint: "<subcommand>",
		subcommands: subcommands({
			add: ["Add a marketplace source", "<source>"],
			remove: ["Remove a marketplace source", "<name>"],
			update: ["Update marketplace catalog(s)", "[name]"],
			list: "List configured marketplaces",
			discover: ["Browse available plugins", "[marketplace]"],
			install: ["Install a plugin (interactive browser if no args)", "[--force] [name@marketplace]"],
			uninstall: ["Uninstall a plugin (selector if no args)", "[name@marketplace]"],
			installed: "List installed marketplace plugins",
			upgrade: ["Upgrade outdated plugins", "[name@marketplace]"],
			help: "Show usage guide",
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "help") {
				await runtime.output(marketplaceHelp(false));
				return;
			}
			if ((verb === "install" || verb === "uninstall") && !rest) {
				return usage(
					"Interactive plugin pickers are TUI-only. Pass an explicit name@marketplace argument.",
					runtime,
				);
			}
			try {
				const { createMarketplaceManager } = await loadMarketplaceHelper();
				const io: MarketplaceIo = {
					tui: false,
					output: text => runtime.output(text),
					reload: () => runtime.reloadPlugins?.(),
				};
				const ok = await runMarketplaceVerb(verb, rest, await createMarketplaceManager(runtime), io);
				if (!ok) return commandConsumed({ failed: true });
			} catch (err) {
				return usage(`Marketplace error: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: clearThen(async (ctx, command) => {
			const [verb = "", ...restTokens] = command.args.trim().split(/\s+/);
			const rest = restTokens.join(" ").trim();
			// Bare /marketplace or /marketplace install → interactive browser.
			if (!verb || (verb === "install" && !rest)) {
				try {
					await ctx.showPluginSelector("install");
				} catch (err) {
					ctx.showStatus(`Marketplace error: ${errorMessage(err)}`);
				}
				return;
			}
			const {
				getInstalledPluginsRegistryPath,
				getMarketplacesCacheDir,
				getMarketplacesRegistryPath,
				getPluginsCacheDir,
				MarketplaceManager,
			} = await import("../extensibility/plugins/marketplace");
			const mgr = new MarketplaceManager({
				marketplacesRegistryPath: getMarketplacesRegistryPath(),
				installedRegistryPath: getInstalledPluginsRegistryPath(),
				projectInstalledRegistryPath: await resolveOrDefaultProjectRegistryPath(ctx.sessionManager.getCwd()),
				marketplacesCacheDir: getMarketplacesCacheDir(),
				pluginsCacheDir: getPluginsCacheDir(),
				clearPluginRootsCache: clearPluginRootsAndCaches,
			});
			try {
				if (verb === "uninstall" && !rest) await ctx.showPluginSelector("uninstall");
				else await runMarketplaceVerb(verb, rest, mgr, { tui: true, output: text => ctx.showStatus(text) });
			} catch (err) {
				ctx.showStatus(`Marketplace error: ${errorMessage(err)}`);
			}
		}),
	},
	{
		name: "plugins",
		aliases: ["plugin"],
		icon: "package",
		description: "View and manage installed plugins",
		acpDescription: "Manage plugins",
		acpInputHint: "[list|enable|disable]",
		subcommands: subcommands({
			list: "List all installed plugins (npm + marketplace)",
			enable: ["Enable an installed plugin", "<plugin>"],
			disable: ["Disable an installed plugin", "<plugin>"],
		}),
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			try {
				const [{ createMarketplaceManager }, PluginManager] = await Promise.all([
					loadMarketplaceHelper(),
					loadPluginManager(),
				]);
				if (verb === "enable" || verb === "disable") {
					const parsed = parsePluginScopeArgs(rest, `Usage: /plugins ${verb} [--scope user|project] <plugin>`);
					if ("error" in parsed) return usage(parsed.error, runtime);
					const { setInstalledPluginEnabled } = await import("../extensibility/plugins/toggle");
					const marketplace = await createMarketplaceManager(runtime);
					const marketplaceIds = new Set((await marketplace.listInstalledPlugins()).map(plugin => plugin.id));
					await setInstalledPluginEnabled(parsed.pluginId, {
						enabled: verb === "enable",
						scope: parsed.scope,
						marketplaceIds,
						marketplace,
						npm: new PluginManager(),
					});
					await runtime.reloadPlugins();
					await runtime.output(`${verb === "enable" ? "Enabled" : "Disabled"} ${parsed.pluginId}`);
					return;
				}
				// Default: list
				const lines: string[] = [];
				const npmPlugins = await new PluginManager().list();
				if (npmPlugins.length > 0) {
					lines.push("npm plugins:");
					for (const plugin of npmPlugins) {
						lines.push(`  ${plugin.name}@${plugin.version}${plugin.enabled === false ? " (disabled)" : ""}`);
					}
				}
				const marketplacePlugins = await (await createMarketplaceManager(runtime)).listInstalledPlugins();
				if (marketplacePlugins.length > 0) {
					if (lines.length > 0) lines.push("");
					lines.push("marketplace plugins:");
					for (const plugin of marketplacePlugins) {
						const entry = plugin.entries[0];
						const status = entry?.enabled === false ? " (disabled)" : "";
						const shadowed = plugin.shadowedBy ? " [shadowed]" : "";
						lines.push(`  ${plugin.id} v${entry?.version ?? "?"}${status} [${plugin.scope}]${shadowed}`);
					}
				}
				if (lines.length === 0) await runtime.output("No plugins installed");
				else if (runtime.report) runtime.report("Installed Plugins", lines.join("\n"));
				else await runtime.output(lines.join("\n"));
			} catch (err) {
				return usage(`Plugin error: ${errorMessage(err)}`, runtime);
			}
		},
	},
	{
		name: "reload-plugins",
		icon: "restart",
		description: "Reload plugin skills, commands, agents, MCP servers and extensions",
		acpDescription: "Reload plugin skills, commands, agents and extensions",
		handle: async (_command, runtime) => {
			try {
				const failure = extensionReloadFailure(await runtime.reloadPlugins(true));
				if (failure) return usage(failure, runtime);
				await runtime.output("Plugins reloaded.");
			} catch (error) {
				return usage(`Plugin reload failed: ${errorMessage(error)}`, runtime);
			}
		},
		handleTui: thenClear(async ctx => {
			try {
				const failure = extensionReloadFailure(await reloadTuiPluginState(ctx, true));
				if (failure) ctx.showError(failure);
				else ctx.showStatus("Plugins reloaded.");
			} catch (error) {
				ctx.showError(`Plugin reload failed: ${errorMessage(error)}`);
			}
		}),
	},
];
