import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { runPluginCommand } from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import type { InstalledPluginSummary } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { initTheme } from "../src/ui/theme/service";

describe("plugin uninstall dry-run and name resolution (#8178)", () => {
	beforeEach(() => {
		initTheme();
		spyOn(console, "log").mockImplementation(() => undefined);
		spyOn(console, "error").mockImplementation(() => undefined);
	});
	afterEach(() => mock.restore());

	function setup(...ids: string[]) {
		const plugins: InstalledPluginSummary[] = ids.map(id => ({ id, scope: "user", entries: [] }));
		spyOn(MarketplaceManager.prototype, "listInstalledPlugins").mockResolvedValue(plugins);
		return {
			npm: spyOn(PluginManager.prototype, "uninstall").mockResolvedValue(undefined),
			market: spyOn(MarketplaceManager.prototype, "uninstallPlugin").mockResolvedValue(undefined),
		};
	}

	function uninstall(name: string, dryRun?: boolean) {
		return runPluginCommand({ action: "uninstall", args: [name], flags: { dryRun, json: true } });
	}

	test.each([false, true])("npm uninstall mutates only without dry-run (%s)", async dryRun => {
		const { npm, market } = setup();
		spyOn(PluginManager.prototype, "list").mockResolvedValue([{ name: "zmarketplace" }] as never);
		await uninstall("zmarketplace", dryRun);
		expect(npm).toHaveBeenCalledTimes(dryRun ? 0 : 1);
		if (!dryRun) expect(npm.mock.calls[0]?.[0]).toBe("zmarketplace");
		expect(market).not.toHaveBeenCalled();
	});

	test.each([false, true])("resolves the marketplace plugin and preserves dry-run (%s)", async dryRun => {
		const { npm, market } = setup("hello@local");
		await uninstall(dryRun ? "hello@local" : "hello", dryRun);
		expect(market.mock.calls).toEqual(
			dryRun ? [["hello@local", undefined, { dryRun: true }]] : [["hello@local", undefined]],
		);
		expect(npm).not.toHaveBeenCalled();
	});

	test.each([
		["not-installed", [], "not-installed is not installed"],
		["hello", ["hello@one", "hello@two"], "hello@one, hello@two"],
	] as const)("does not uninstall an unknown or ambiguous name: %s", async (name, ids, diagnostic) => {
		const { npm, market } = setup(...ids);
		spyOn(PluginManager.prototype, "list").mockResolvedValue([]);
		const exit = spyOn(process, "exit").mockImplementation(() => {
			throw new Error("process.exit");
		});
		await expect(uninstall(name)).rejects.toThrow("process.exit");
		expect(exit).toHaveBeenCalledWith(1);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining(diagnostic));
		expect(npm).not.toHaveBeenCalled();
		expect(market).not.toHaveBeenCalled();
	});
});
