import { afterEach, describe, expect, it, vi } from "bun:test";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/capability";
import { cfgDisabledProviders } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { refreshAgentDiscovery, TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { testAgent } from "../helpers/Ucodingagen10";

const initial = discoveryResult("General-purpose task agent");
const refreshed = discoveryResult("Refreshed task agent");

function discoveryResult(description: string): discoveryModule.DiscoveryResult {
	return { agents: [{ ...testAgent(), description }], projectAgentsDir: null };
}

function discoverySequence() {
	return vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValueOnce(initial).mockResolvedValueOnce(refreshed);
}

function createSession(cwd: string, extensions: readonly string[] = []): ToolSession {
	const settings = Settings.isolated({ extensions: [...extensions] });
	return {
		cwd,
		hasUI: false,
		settings,
		effectiveExtensionRoots: () => ({
			explicit: [],
			mode: "merge",
			configured: cfgExtensions.get(settings) ?? [],
			configuredLevel: "user",
		}),
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	} as unknown as ToolSession;
}

describe("TaskTool.create discovery memo", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		["/tmp", [], 1, "General-purpose task agent"],
		["/tmp/omp-memo-other", [], 2, "Refreshed task agent"],
		["/tmp", ["/extensions/other"], 2, "Refreshed task agent"],
	] as const)("keys discovery by cwd %s and extensions %j", async (cwd, extensions, scans, description) => {
		const spy = discoverySequence();
		const first = await TaskTool.create(createSession("/tmp"));
		const second = await TaskTool.create(createSession(cwd, extensions));
		expect(spy).toHaveBeenCalledTimes(scans);
		expect(first.description).toContain("General-purpose task agent");
		expect(second.description).toContain(description);
	});

	it("does not cache a rejected discovery", async () => {
		const spy = vi
			.spyOn(discoveryModule, "discoverAgents")
			.mockRejectedValueOnce(new Error("boom"))
			.mockResolvedValue(initial);

		await expect(TaskTool.create(createSession("/tmp"))).rejects.toThrow("boom");
		const tool = await TaskTool.create(createSession("/tmp"));

		expect(tool.description).toContain("General-purpose task agent");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("reflects a runtime settings override through the live provider (no stale snapshot)", async () => {
		const spy = discoverySequence();
		const session = createSession("/tmp/omp-memo-live");

		const before = await TaskTool.create(session);
		expect(before.description).toContain("General-purpose task agent");

		cfgExtensions.override(session.settings, ["/extensions/live"]);
		const after = await TaskTool.create(session);
		expect(after.description).toContain("Refreshed task agent");
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("does not advertise a pending scan's agents after the discovery provider settings change", async () => {
		const session = createSession("/tmp/omp-memo-provider-switch");
		const release = initializeWithSettings(session.settings);
		try {
			const earlier = Promise.withResolvers<discoveryModule.DiscoveryResult>();
			const spy = vi
				.spyOn(discoveryModule, "discoverAgents")
				.mockReturnValueOnce(earlier.promise)
				.mockResolvedValueOnce(refreshed);

			const startup = TaskTool.discoverAgents({
				cwd: session.cwd,
				effectiveExtensionRoots: session.effectiveExtensionRoots,
			});
			cfgDisabledProviders.override(session.settings, ["omp-plugins"]);
			const current = TaskTool.create(session);
			earlier.resolve(initial);
			const [, tool] = await Promise.all([startup, current]);

			expect(spy).toHaveBeenCalledTimes(2);
			expect(tool.description).toContain("Refreshed task agent");
			expect(tool.description).not.toContain("General-purpose task agent");
		} finally {
			release();
		}
	});

	it("publishes refreshed definitions to existing and future tools", async () => {
		const spy = discoverySequence();
		const session = createSession("/tmp/omp-memo-refresh");
		const existing = await TaskTool.create(session);

		expect(existing.description).toContain("General-purpose task agent");
		await refreshAgentDiscovery(session.cwd, session.effectiveExtensionRoots?.());

		expect(existing.description).toContain("Refreshed task agent");
		expect(existing.description).not.toContain("General-purpose task agent");
		const future = await TaskTool.create(session);
		expect(future.description).toContain("Refreshed task agent");
		expect(spy).toHaveBeenCalledTimes(2);
	});
});
