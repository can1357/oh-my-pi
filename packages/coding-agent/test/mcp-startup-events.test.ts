import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import {
	formatMCPConnectingMessage,
	formatMCPConnectionStatusMessage,
	isMcpConnectionStatusEvent,
} from "@oh-my-pi/pi-coding-agent/mcp/startup-events";

describe("MCP startup status", () => {
	const format = formatMCPConnectionStatusMessage;
	const home = os.homedir();

	it("shows servers as they connect, fail or remain pending", () => {
		const broken = { serverName: "broken", error: "missing command" };
		expect(formatMCPConnectingMessage(["alpha", "beta"])).toContain("alpha, beta");
		expect(format({ pendingServers: [], connectedServers: ["alpha", "beta"], failedServers: [] })).toContain(
			"Connected to MCP servers: alpha, beta",
		);
		expect(format({ pendingServers: [], connectedServers: ["alpha"], failedServers: [broken] })).toContain(
			"broken: missing command",
		);
		expect(format({ pendingServers: ["slow"], connectedServers: ["alpha"], failedServers: [broken] })).toContain(
			"Still connecting: slow",
		);
	});

	it("redacts home paths and control characters without hiding source or transport errors", () => {
		const message = format({
			pendingServers: [`${home}/pending\n${"p".repeat(80)}`],
			connectedServers: [`${home}/connected\tserver`],
			failedServers: [
				{
					serverName: `${home}/broken\nserver`,
					sourcePath: `${home}/.omp/agent/mcp.json`,
					error: `ENOENT\tPYTHONPATH=${home}:/opt/lib; config \`${home}/cfg\`\n${"x".repeat(120)}`,
				},
			],
		});
		expect(message).not.toContain(home);
		expect(message).not.toMatch(/[\n\t]/);
		for (const fragment of [
			"~/pending",
			"~/connected",
			"~/broken server",
			"[config: ~/.omp/agent/mcp.json]: ENOENT",
			"PYTHONPATH=~:/opt/lib",
			"`~/cfg`",
			"…",
		]) {
			expect(message).toContain(fragment);
		}
	});

	it("shortens config sources when the home directory contains spaces", () => {
		const homeDir = "/tmp/OMP User";
		const moduleUrl = new URL("../src/mcp/startup-events.ts", import.meta.url).href;
		const script = `
			import os from "node:os";
			import { formatMCPConnectionStatusMessage } from ${JSON.stringify(moduleUrl)};
			const sourcePath = os.homedir() + "/.omp/agent/mcp.json";
			process.stdout.write(formatMCPConnectionStatusMessage({
				pendingServers: [],
				connectedServers: [],
				failedServers: [{ serverName: "broken", error: "ENOENT", sourcePath }],
			}));
		`;
		const result = Bun.spawnSync({
			cmd: [process.execPath, "-e", script],
			env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir },
		});
		const message = result.stdout.toString();

		expect(result.exitCode).toBe(0);
		expect(message).not.toContain(homeDir);
		expect(message).toContain("broken [config: ~/.omp/agent/mcp.json]: ENOENT");
	});

	it("accepts only valid payloads on the status channel", () => {
		const failed = { type: "failed", serverName: "a", error: "boom" };
		const valid = [
			{ type: "connecting", serverNames: ["a", "b"] },
			{ type: "connecting", serverNames: [] },
			{ type: "reconnecting", serverName: "a" },
			{ type: "connected", serverName: "a" },
			failed,
			{ ...failed, sourcePath: "/tmp/config.toml" },
		];
		const invalid = [
			null,
			"mcp:connection-status",
			{},
			{ type: "connecting", serverNames: "a" },
			{ type: "connecting", serverNames: ["a", 3] },
			{ type: "reconnecting", serverName: 1 },
			{ type: "connected", serverName: 1 },
			{ type: "failed", serverName: "a" },
			{ ...failed, sourcePath: 42 },
		];
		expect(valid.filter(value => !isMcpConnectionStatusEvent(value))).toEqual([]);
		expect(invalid.filter(isMcpConnectionStatusEvent)).toEqual([]);
	});
});
