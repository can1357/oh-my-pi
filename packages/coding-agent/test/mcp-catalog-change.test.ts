import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { snapshotMcpRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/inventory/mcp-runtime";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { createExtensionDashboardRuntime } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/dashboard-runtime";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ExtensionDashboardModel } from "../src/ui/overlays/panels/extensions-dashboard-model";
import { PROMPT_NAME, RESOURCE_NAME, RESOURCE_URI, TOOL_NAME } from "./fixtures/delayed-catalog-mcp";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "delayed-catalog-mcp.ts");
const SERVER = "catalog";

// The subprocess fixture runs on its own real clock.
async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 8_000;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await Bun.sleep(15);
	}
}

describe("MCP catalog-change after connect", () => {
	let tmp: TempDir;
	let workDir = "";
	let gate = "";
	let manager: MCPManager;
	let lifecycle: string[];
	let catalogs: Array<{ kind: string; name: string }>;
	const connectedCount = () => lifecycle.filter(type => type === "connected").length;
	const connectFixture = () =>
		manager.connectServers(
			{
				[SERVER]: {
					type: "stdio",
					command: process.execPath,
					args: [FIXTURE_PATH],
					env: { DELAY_CATALOG_UNTIL: gate },
				},
			},
			{},
		);

	beforeEach(() => {
		resetSettingsForTest();
		tmp = TempDir.createSync("@omp-mcp-catalog-");
		workDir = tmp.path();
		gate = tmp.join("release-catalog");
		manager = new MCPManager(workDir);
		lifecycle = [];
		catalogs = [];
		manager.addConnectionStatusListener(event => lifecycle.push(event.type));
		manager.addCatalogChangeListener(event => catalogs.push({ kind: event.kind, name: event.serverName }));
	});

	afterEach(async () => {
		resetSettingsForTest();
		await manager.disconnectAll();
		tmp.removeSync();
	});

	it("emits catalog change after delayed resources and prompts, not as another connected", async () => {
		const connect = connectFixture();
		await waitUntil(() => lifecycle.includes("connected"), "connected");
		await connect;

		expect(manager.getConnectionStatus(SERVER)).toBe("connected");
		const connection = manager.getConnection(SERVER);
		expect(connection?.tools?.some(tool => tool.name === TOOL_NAME)).toBe(true);
		expect([connection?.resources, connection?.prompts, catalogs, connectedCount()]).toEqual([
			undefined,
			undefined,
			[],
			1,
		]);

		fs.writeFileSync(gate, "go");
		await waitUntil(() => catalogs.length >= 2, "both catalog kinds");

		expect(catalogs).toEqual(
			expect.arrayContaining([
				{ kind: "resources", name: SERVER },
				{ kind: "prompts", name: SERVER },
			]),
		);
		expect(manager.getServerResources(SERVER)?.resources.map(item => item.uri)).toEqual([RESOURCE_URI]);
		expect(manager.getServerPrompts(SERVER)?.map(item => item.name)).toEqual([PROMPT_NAME]);
		expect(connectedCount()).toBe(1);

		const snap = snapshotMcpRuntime(
			{
				name: SERVER,
				command: process.execPath,
				_source: { provider: "native", providerName: "OMP", level: "user", path: workDir },
			},
			manager,
		);
		expect(snap.health).toBe("connected");
		expect(snap.resources.map(item => item.name)).toContain(RESOURCE_NAME);
		expect(snap.prompts.map(item => item.name)).toContain(PROMPT_NAME);
	}, 20_000);

	it("repaints after reconnect catalogs finish, then stops after dashboard dispose", async () => {
		const settings = await Settings.init({ inMemory: true, cwd: workDir });
		const dashboard = await ExtensionDashboardModel.create({
			runtime: createExtensionDashboardRuntime({ cwd: workDir, settings, mcpManager: manager }),
			terminal: { theme: currentTheme, size: () => ({ columns: 120, rows: 40 }) },
		});
		// Every repaint the dashboard asks for bumps its revision.
		const start = dashboard.rev.peek();
		const paints = () => dashboard.rev.peek() - start;

		await connectFixture();
		await waitUntil(() => lifecycle.includes("connected"), "initial connected");
		const paintsAtConnected = paints();
		expect(paintsAtConnected).toBeGreaterThan(0);
		expect(manager.getConnection(SERVER)?.resources).toBeUndefined();

		fs.writeFileSync(gate, "go");
		await waitUntil(() => catalogs.length >= 2, "initial catalogs");
		expect(paints()).toBeGreaterThan(paintsAtConnected);
		expect(manager.getServerResources(SERVER)?.resources[0]?.uri).toBe(RESOURCE_URI);

		fs.unlinkSync(gate);
		const paintsBeforeReconnect = paints();
		const connectedBefore = connectedCount();
		// A manual reconnect restarts the server, so its catalogs are listed anew
		// rather than served from what the host remembers.
		void manager.reconnectServer(SERVER, { manual: true });
		await waitUntil(() => connectedCount() > connectedBefore, "reconnect connected");
		expect(lifecycle).toContain("connecting");
		expect(manager.getConnection(SERVER)?.resources).toBeUndefined();
		expect(manager.getConnection(SERVER)?.prompts).toBeUndefined();
		const catalogsBeforeRelease = catalogs.length;
		expect(paints()).toBeGreaterThan(paintsBeforeReconnect);

		fs.writeFileSync(gate, "go");
		await waitUntil(() => catalogs.length >= catalogsBeforeRelease + 2, "reconnect catalogs");
		expect(manager.getServerPrompts(SERVER)?.[0]?.name).toBe(PROMPT_NAME);
		const paintsAfterReconnectCatalogs = paints();
		expect(paintsAfterReconnectCatalogs).toBeGreaterThan(paintsBeforeReconnect);

		dashboard.dispose();
		const paintsAtDispose = paints();
		await manager.refreshServerResources(SERVER);
		expect(paints()).toBe(paintsAtDispose);
	}, 20_000);
});
