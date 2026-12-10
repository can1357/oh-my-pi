import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgBrowserHostBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/settings";
import { openTernPage } from "@oh-my-pi/pi-coding-agent/tools/browser/tern/user-page";

const DASHBOARD_URL = "https://example.test/dashboard";

describe("openTernPage with browser.hostBrowser", () => {
	const saved = {
		socket: Bun.env.TERN_PANE_SOCKET,
		pane: Bun.env.TERN_PANE,
		flag: Bun.env.PI_BROWSER_HOST_BROWSER,
	};
	let dir = "";
	let server: net.Server;
	let connections = 0;

	beforeEach(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "tern-pages-"));
		connections = 0;
		// Accept and drop every connection: a Tern that is there but answers nothing useful.
		server = net.createServer(socket => {
			connections++;
			socket.destroy();
		});
		const listening = Promise.withResolvers<void>();
		server.listen(path.join(dir, "daemon.sock"), () => listening.resolve());
		await listening.promise;
		Bun.env.TERN_PANE_SOCKET = path.join(dir, "daemon.sock");
		Bun.env.TERN_PANE = "1";
		delete Bun.env.PI_BROWSER_HOST_BROWSER;
	});

	afterEach(async () => {
		const closed = Promise.withResolvers<void>();
		server.close(() => closed.resolve());
		await closed.promise;
		fs.rmSync(dir, { recursive: true, force: true });
		for (const [key, value] of [
			["TERN_PANE_SOCKET", saved.socket],
			["TERN_PANE", saved.pane],
			["PI_BROWSER_HOST_BROWSER", saved.flag],
		] as const) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
	});

	it("never contacts Tern when the setting is on", async () => {
		const settings = Settings.isolated();
		cfgBrowserHostBrowser.set(settings, true);

		expect(await openTernPage(DASHBOARD_URL, "beside", settings)).toBeNull();
		expect(connections).toBe(0);
	});

	it("never contacts Tern when PI_BROWSER_HOST_BROWSER=1 overrides a disabled setting", async () => {
		Bun.env.PI_BROWSER_HOST_BROWSER = "1";
		const settings = Settings.isolated();

		expect(await openTernPage(DASHBOARD_URL, "beside", settings)).toBeNull();
		expect(connections).toBe(0);
	});

	it("contacts Tern by default", async () => {
		const settings = Settings.isolated();

		expect(await openTernPage(DASHBOARD_URL, "beside", settings)).toBeNull();
		expect(connections).toBeGreaterThan(0);
	});
});
