import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings, reset as resetDiscoveryCache } from "@oh-my-pi/pi-coding-agent/discovery";
import { readMCPConfigFile, setMcpServerEnabled, setServerDisabled } from "@oh-my-pi/pi-coding-agent/mcp/config-writer";
import { loadAllExtensions } from "@oh-my-pi/pi-coding-agent/modes/components/extensions/state-manager";
import { __resetDirsFromEnvForTests, getMCPConfigPath, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

// #3827: the dashboard must honor the same disabled inputs as the MCP runtime.
describe("MCP dashboard state", () => {
	let fixture: TempDir;
	let cwd: string;
	const userPath = () => getMCPConfigPath("user", cwd);
	const projectPath = () => getMCPConfigPath("project", cwd);
	const readUser = () => readMCPConfigFile(userPath());
	const server = (name: string) => ({ command: "echo", args: [name] });

	beforeEach(async () => {
		resetSettingsForTest();
		fixture = TempDir.createSync("@omp-mcp-dashboard-");
		cwd = fixture.join("project");
		setAgentDir(fixture.join("agent"));
		await Bun.write(
			projectPath(),
			JSON.stringify({
				mcpServers: {
					denylisted: server("denylisted"),
					flagged: { ...server("flagged"), enabled: false },
					active: server("active"),
				},
			}),
		);
		await Bun.write(userPath(), JSON.stringify({ mcpServers: {}, disabledServers: ["denylisted"] }));
		initializeWithSettings(await Settings.init({ inMemory: true, cwd }));
	});

	afterEach(async () => {
		resetSettingsForTest();
		__resetDirsFromEnvForTests();
		await fixture.remove();
	});

	async function row(name: string, dropped = false) {
		const source = { provider: "native", providerName: "OMP", path: cwd, level: "project" } as const;
		const drops = dropped
			? new Map([[name, { kind: "builtin" as const, reason: "replaced by a built-in", source }]])
			: undefined;
		const extensions = await loadAllExtensions(cwd, [], undefined, drops);
		return extensions.find(entry => entry.id === `mcp:${name}`);
	}
	const toggle = (name: string, enabled: boolean, sourcePath?: string) =>
		setMcpServerEnabled({ userPath: userPath(), projectPath: projectPath(), name, enabled, sourcePath });
	const enabledIn = async (file: string, name: string) => (await readMCPConfigFile(file)).mcpServers?.[name]?.enabled;

	test("reflects denylist and flag changes and built-in transforms", async () => {
		const disabled = { state: "disabled", disabledReason: "item-disabled" };
		for (const name of ["denylisted", "flagged"]) expect(await row(name)).toMatchObject(disabled);
		const active = await row("active");
		expect(active?.state).toBe("active");
		expect(active?.disabledReason).toBeUndefined();
		expect(await row("active", true)).toMatchObject(disabled);
		await setServerDisabled(userPath(), "denylisted", false);
		expect((await row("denylisted"))?.state).toBe("active");
		await setServerDisabled(userPath(), "active", true);
		expect(await row("active")).toMatchObject(disabled);
	});

	test.each(["primary", "also denylisted", "alternate"])("updates the writable %s source (PR #3829)", async kind => {
		const name = kind === "alternate" ? "alternate" : "flagged";
		const sourcePath = kind === "alternate" ? path.join(cwd, ".omp", ".mcp.json") : undefined;
		if (sourcePath)
			await Bun.write(sourcePath, JSON.stringify({ mcpServers: { [name]: { ...server(name), enabled: false } } }));
		if (kind === "also denylisted") await setServerDisabled(userPath(), name, true);
		expect((await row(name))?.state).toBe("disabled");
		await toggle(name, true, sourcePath);
		const file = sourcePath ?? projectPath();
		expect(await enabledIn(file, name)).toBe(true);
		expect((await readUser()).disabledServers ?? []).not.toContain(name);
		expect((await row(name))?.state).toBe("active");
		await toggle(name, false, sourcePath);
		expect(await enabledIn(file, name)).toBe(false);
		expect((await readUser()).disabledServers ?? []).not.toContain(name);
		expect((await row(name))?.state).toBe("disabled");
	});

	test("force-enables a tool-owned server without writing its source", async () => {
		const file = path.join(cwd, "opencode.json");
		const original = JSON.stringify({
			mcp: { external: { type: "local", command: ["echo", "external"], enabled: false } },
		});
		await Bun.write(file, original);
		resetDiscoveryCache(); // Settings.init cached an absent opencode.json.
		expect(await row("external")).toMatchObject({ state: "disabled", source: { provider: "opencode" } });
		await toggle("external", true);
		expect(await Bun.file(file).text()).toBe(original);
		expect((await readUser()).enabledServers).toContain("external");
		expect((await row("external"))?.state).toBe("active");
		await toggle("external", false);
		const user = await readUser();
		expect(user.enabledServers ?? []).not.toContain("external");
		expect(user.disabledServers).toContain("external");
		expect((await row("external"))?.state).toBe("disabled");
	});

	test("round-trips a config-less server through the denylist", async () => {
		await toggle("discovered", false);
		expect((await readUser()).disabledServers).toContain("discovered");
		await toggle("discovered", true);
		expect((await readUser()).disabledServers ?? []).not.toContain("discovered");
	});
});
