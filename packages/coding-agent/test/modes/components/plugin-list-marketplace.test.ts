import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import * as os from "node:os";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import {
	type InstalledPluginSummary,
	MarketplaceManager,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { createPluginSettingsHost } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/settings-host";
import type { InstalledPlugin } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import type { PluginSettingsHost } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/plugin-settings";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import {
	createPluginSettings,
	type PluginSettingsCallbacks,
	type PluginStart,
} from "../../../src/ui/overlays/plugins/settings";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

const npm = (name: string, opts: Partial<InstalledPlugin> = {}): InstalledPlugin => ({
	name,
	version: "1.2.3",
	path: `/cache/npm/${name}`,
	manifest: { version: "1.2.3", description: `desc ${name}` },
	enabledFeatures: null,
	enabled: true,
	...opts,
});

const marketplace = (
	id: string,
	entry: Partial<InstalledPluginSummary["entries"][number]> = {},
): InstalledPluginSummary => ({
	id,
	scope: "user",
	entries: [
		{
			scope: "user",
			installPath: `/cache/marketplace/${id}`,
			version: "0.4.2",
			installedAt: "2026-01-02T03:04:05.000Z",
			lastUpdated: "2026-02-03T04:05:06.000Z",
			enabled: true,
			...entry,
		},
	],
});

/** Marketplace plugins with no installed runtime package. */
const noRuntime = () => spies.push(spyOn(PluginManager.prototype, "getPlugin").mockResolvedValue(undefined));

/** The plugin settings page on a terminal, fed keys the way the settings window feeds them; disposed after `run`. */
async function withPage(
	options: { callbacks?: Partial<PluginSettingsCallbacks>; start?: PluginStart; host?: PluginSettingsHost },
	run: (page: {
		press(id: string, text?: string): void;
		until(needle: string): Promise<string>;
	}) => Promise<void> | void,
): Promise<void> {
	const page = createPluginSettings(
		options.host ?? createPluginSettingsHost(process.cwd()),
		{ onClose: () => {}, onPluginChanged: () => {}, ...options.callbacks },
		options.start,
	);
	const term = createTestTerminal(() => ({ layer: page.view }), {
		columns: 120,
		rows: 40,
		theme: loadThemeSync("dark"),
	});
	const screen = () => {
		term.render();
		return term.screen().join("\n");
	};
	try {
		await run({
			press: (id, text) =>
				page.key({ id, kind: "press", raw: text ?? "", ...(text === undefined ? {} : { text }) } as KeyEvent),
			// Let the host's pending loads land until `needle` shows (bounded).
			until: async needle => {
				for (let i = 0; i < 50 && !screen().includes(needle); i++) await Promise.resolve();
				return screen();
			},
		});
	} finally {
		page.dispose();
		term.dispose();
	}
}

/** The real host whose listings answer `npmPlugins` and `marketplacePlugins`, without touching registries on disk. */
function listing(
	npmPlugins: InstalledPlugin[] | Promise<InstalledPlugin[]>,
	marketplacePlugins: InstalledPluginSummary[],
): PluginSettingsHost {
	const host = createPluginSettingsHost(process.cwd());
	const manager = Object.create(MarketplaceManager.prototype) as MarketplaceManager;
	spies.push(spyOn(host.manager, "list").mockImplementation(() => Promise.resolve(npmPlugins)));
	spies.push(spyOn(manager, "listInstalledPlugins").mockResolvedValue(marketplacePlugins));
	spies.push(spyOn(host, "createMarketplaceManager").mockResolvedValue(manager));
	return host;
}

describe("plugin settings list", () => {
	it("opens a marketplace entry's detail on Enter", async () => {
		noRuntime();
		await withPage({ host: listing([npm("filler")], [marketplace("pick@mkt")]) }, async page => {
			await page.until("pick@mkt");
			page.press("down");
			page.press("enter");
			const detail = await page.until("Enabled");
			expect(detail).toContain("pick@mkt");
			expect(detail).toContain("/cache/marketplace/pick@mkt");
		});
	});

	it("disables a marketplace plugin from its detail, then awaits the plugin-change reload", async () => {
		noRuntime();
		const order: string[] = [];
		const reloaded = Promise.withResolvers<void>();
		spies.push(
			spyOn(MarketplaceManager.prototype, "setPluginEnabled").mockImplementation(async (id, enabled, scope) => {
				order.push(`set:${id}:${enabled}:${scope}`);
			}),
		);
		const onPluginChanged = async () => {
			order.push("reload");
			reloaded.resolve();
		};
		await withPage({ host: listing([], [marketplace("toggle@mkt")]), callbacks: { onPluginChanged } }, async page => {
			await page.until("toggle@mkt");
			page.press("enter");
			await page.until("Enabled");
			page.press("space", " ");
			await reloaded.promise;
			expect(order).toEqual(["set:toggle@mkt:false:user", "reload"]);
		});
	});

	it("closes on Escape while the plugin list is still loading, swallowing other keys", async () => {
		const pending = Promise.withResolvers<InstalledPlugin[]>();
		let closed = 0;
		await withPage({ host: listing(pending.promise, []), callbacks: { onClose: () => closed++ } }, page => {
			page.press("escape");
			expect(closed).toBe(1);
			page.press("enter");
			expect(closed).toBe(1);
		});
		pending.resolve([]);
	});

	it("still mounts the list when the npm plugin listing rejects", async () => {
		let closed = 0;
		const host = listing(Promise.reject(new Error("corrupt registry")), [marketplace("survivor@mkt")]);
		await withPage({ host, callbacks: { onClose: () => closed++ } }, async page => {
			expect(await page.until("survivor@mkt")).toContain("survivor@mkt");
			// Once mounted, Escape routes through the list view's cancel path.
			page.press("escape");
			expect(closed).toBe(1);
		});
	});
});

describe("marketplace plugin detail", () => {
	it("exposes the enable toggle and metadata, with home-relative paths shortened to ~", async () => {
		noRuntime();
		const home = os.homedir();
		const installPath = `${home}/.omp/cache/plugins/plugin@mkt`;
		const plugin = marketplace("plugin@mkt", { gitCommitSha: "abc1234", enabled: false, installPath });
		await withPage({ start: { kind: "mkt", plugin } }, async page => {
			const text = await page.until("~/.omp/cache/plugins/plugin@mkt");
			for (const shown of ["Enabled", "0.4.2", "abc1234", "user", "~/.omp/cache/plugins/plugin@mkt"]) {
				expect(text).toContain(shown);
			}
			expect(text).not.toContain(home);
		});
	});

	it("shortens the install path from the OS home directory when HOME is unset", async () => {
		noRuntime();
		const home = os.homedir();
		const previousHome = process.env.HOME;
		delete process.env.HOME;
		try {
			const installPath = `${home}/.omp/cache/plugins/plugin@mkt`;
			const plugin = marketplace("plugin@mkt", { installPath });
			await withPage({ start: { kind: "mkt", plugin } }, async page => {
				const text = await page.until("~/.omp/cache/plugins/plugin@mkt");
				expect(text).toContain("~/.omp/cache/plugins/plugin@mkt");
				expect(text).not.toContain(home);
			});
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});

	it("renders and updates settings from the marketplace runtime package", async () => {
		const runtime = npm("omp-commit", {
			manifest: { version: "1.0.0", settings: { mainBranchProtection: { type: "boolean", default: true } } },
		});
		spies.push(spyOn(PluginManager.prototype, "getPlugin").mockResolvedValue(runtime));
		spies.push(spyOn(PluginManager.prototype, "getPluginSettings").mockResolvedValue({}));
		const changes: [string, string, unknown][] = [];
		spies.push(
			spyOn(PluginManager.prototype, "setPluginSetting").mockImplementation(async (name, key, value) => {
				changes.push([name, key, value]);
			}),
		);
		await withPage({ start: { kind: "mkt", plugin: marketplace("omp-commit@market") } }, async page => {
			expect(await page.until("mainBranchProtection")).toContain("true");
			page.press("down");
			page.press("space", " ");
			await Promise.resolve();
			expect(changes).toEqual([["omp-commit", "mainBranchProtection", false]]);
		});
	});
});
