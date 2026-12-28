import { getProjectDir, logger, pluralize } from "@oh-my-pi/pi-utils";
import { PREVIEW_LIMITS, sanitizeDisplayWarning, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { truncateToWidth } from "../../utils/text-width";

type MarketplaceAutoUpdateMode = "off" | "notify" | "auto";

/** Options for the startup marketplace refresh. */
export interface MarketplaceAutoUpdateOptions {
	autoUpdate: MarketplaceAutoUpdateMode;
	resolveActiveProjectRegistryPath: (cwd: string) => Promise<string | null>;
	clearPluginRootsCache: () => void;
}

/**
 * Refresh stale marketplaces and check installed plugins for updates, installing them in `auto` mode.
 *
 * Resolves to the notice an interactive session shows in `notify` mode when updates are available,
 * otherwise to `undefined`. Never rejects: a failed check (offline, corrupt data) stays silent.
 */
export async function runMarketplaceAutoUpdate(options: MarketplaceAutoUpdateOptions): Promise<string | undefined> {
	if (options.autoUpdate === "off") return undefined;
	try {
		// Startup perf: marketplace manager pulls scraper/fetch/cache code; keep it out of the initial TUI graph.
		const {
			MarketplaceManager,
			getInstalledPluginsRegistryPath,
			getMarketplacesCacheDir,
			getMarketplacesRegistryPath,
			getPluginsCacheDir,
		} = await import("./marketplace");
		const mgr = new MarketplaceManager({
			marketplacesRegistryPath: getMarketplacesRegistryPath(),
			installedRegistryPath: getInstalledPluginsRegistryPath(),
			projectInstalledRegistryPath: (await options.resolveActiveProjectRegistryPath(getProjectDir())) ?? undefined,
			marketplacesCacheDir: getMarketplacesCacheDir(),
			pluginsCacheDir: getPluginsCacheDir(),
			clearPluginRootsCache: options.clearPluginRootsCache,
		});
		await mgr.refreshStaleMarketplaces();
		if (options.autoUpdate === "auto") {
			const upgraded = await mgr.upgradeAllPlugins();
			if (upgraded.length > 0) logger.debug(`Auto-upgraded ${upgraded.length} marketplace plugin(s)`);
			return undefined;
		}
		// The preview leaves out updates `/marketplace upgrade` would skip, so the notice never asks for a no-op.
		const updates = await mgr.previewUpgradeAllPlugins();
		if (updates.length === 0) return undefined;
		logger.debug(`${updates.length} marketplace plugin update(s) available — /marketplace upgrade`);
		const shown = updates.slice(0, PREVIEW_LIMITS.COLLAPSED_ITEMS).map(({ pluginId, scope, from, to }) => {
			const label = scope === "project" ? `${pluginId} (project)` : pluginId;
			return truncateToWidth(sanitizeDisplayWarning(`${label} ${from} → ${to}`), TRUNCATE_LENGTHS.CONTENT);
		});
		const hidden = updates.length - shown.length;
		if (hidden > 0) shown.push(`… ${hidden} more`);
		return `${updates.length} plugin ${pluralize("update", updates.length)} available: ${shown.join(", ")}. Run /marketplace upgrade`;
	} catch {
		// Silently ignore — network failure, corrupt data, offline.
		return undefined;
	}
}
