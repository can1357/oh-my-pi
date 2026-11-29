/**
 * #9106: validate marketplace packages omitted from the runtime list.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { runPluginCommand } from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import type { InstalledPluginSummary } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import type { InstalledPlugin } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";

describe("plugin config validate", () => {
	function plugin(path: string, values: string[]): InstalledPlugin {
		return {
			name: "omp-commit",
			version: "2.0.0",
			path,
			manifest: { version: "2.0.0", settings: { splitMode: { type: "enum", values, default: values[0] } } },
			enabledFeatures: null,
			enabled: true,
		};
	}

	afterEach(() => mock.restore());

	test.each([
		["user", "bogus"],
		["project", "legacy"],
	] as const)("reports invalid values against the active %s marketplace schema", async (scope, splitMode) => {
		const active = plugin(`/cache/${scope}/omp-commit`, ["auto", "manual"]);
		const summary: InstalledPluginSummary = {
			id: "omp-commit@market",
			scope,
			entries: [
				{
					scope,
					installPath: active.path,
					version: active.version,
					installedAt: "2026-08-20T00:00:00.000Z",
					lastUpdated: "2026-08-20T00:00:00.000Z",
				},
			],
		};
		const log = spyOn(console, "log").mockImplementation(() => {});
		spyOn(console, "error").mockImplementation(() => {});
		const legacy = plugin("/user/omp-commit", ["legacy"]);
		spyOn(PluginManager.prototype, "list").mockResolvedValue(scope === "project" ? [legacy] : []);
		spyOn(MarketplaceManager.prototype, "listInstalledPlugins").mockResolvedValue([summary]);
		spyOn(PluginManager.prototype, "getPlugin").mockImplementation(async (_name, options) => {
			if (options?.path === active.path) return scope === "project" ? legacy : active;
			return !options?.path && scope === "project" ? active : undefined;
		});
		spyOn(PluginManager.prototype, "getPluginSettings").mockResolvedValue({ splitMode });

		await runPluginCommand({ action: "config", args: ["validate"], flags: { json: true } });
		expect(JSON.parse(log.mock.calls.flat().map(String).join("\n"))).toMatchObject({
			valid: false,
			errors: [expect.objectContaining({ plugin: "omp-commit", key: "splitMode" })],
		});
	});
});
