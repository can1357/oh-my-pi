import { afterEach, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionExperimentalContextManagement } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { headlessToolSession as toolSession } from "../helpers/ucodingagen7";

const CONTEXT_TOOLS = ["context_notes", "new_context"];

function createSession(enabled: boolean, { restricted = false, idSuffix = "" } = {}): ToolSession {
	const sessionManager = SessionManager.inMemory();
	return toolSession({
		cwd: process.cwd(),
		settings: Settings.isolated({ "compaction.experimentalContextManagement": enabled, "tools.commands": false }),
		sessionManager,
		getSessionId: () => `${sessionManager.getSessionId()}${idSuffix}`,
		getSessionSpawns: () => null,
		restrictToolNames: restricted,
	});
}

const toolNames = async (session: ToolSession, requested: string[]) =>
	(await createTools(session, requested)).map(tool => tool.name);

afterEach(() => {
	vi.restoreAllMocks();
});

test("enabling the experiment adds notes and rollover to an unrestricted set", async () => {
	expect(await toolNames(createSession(true), ["read", "grep"])).toEqual(expect.arrayContaining(CONTEXT_TOOLS));
});

test.each([
	["a disabled session, even by explicit name", () => createSession(false), ["read", ...CONTEXT_TOOLS]],
	["a restricted read-only session", () => createSession(true, { restricted: true }), ["read", "grep"]],
	["an advisor identity", () => createSession(true, { idSuffix: "-advisor" }), CONTEXT_TOOLS],
])("withholds context tools from %s", async (_label, create, requested) => {
	const names = await toolNames(create(), requested);
	for (const name of CONTEXT_TOOLS) expect(names).not.toContain(name);
});

test("SDK preserves the notes pair in an explicit runtime tool set and stores notes on the branch", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in registration test"));
	await using kit = new LeanSessionKit("omp-context-tools-sdk-");
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const session = await kit.start({
		sessionManager,
		settings: Settings.isolated({ "compaction.experimentalContextManagement": true }),
		toolNames: ["read", "grep"],
	});
	expect(session.getEnabledToolNames()).toEqual(expect.arrayContaining(CONTEXT_TOOLS));
	await session.getToolByName("context_notes")?.execute("store", { text: "stored through SDK" });
	expect(sessionManager.getBranch()).toContainEqual(
		expect.objectContaining({
			type: "custom",
			customType: "experimental_context_notes",
			data: { version: 1, text: "stored through SDK" },
		}),
	);
});

test("a session keeps its context mode over a config edit until another session or a write in this one changes it", async () => {
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in registration test"));
	await using kit = new LeanSessionKit("omp-context-mode-held-");
	const cwd = kit.dir.join("project");
	const agentDir = kit.dir.join("agent");
	const writeMode = (experimentalContextManagement: boolean, temperature: number) =>
		Bun.write(
			path.join(agentDir, "config.yml"),
			JSON.stringify({ compaction: { experimentalContextManagement }, temperature }),
		);
	await writeMode(true, 0.1);
	const settings = await Settings.loadIsolated({ cwd, agentDir });
	const earlier = SessionManager.create(cwd, kit.dir.join("sessions"));
	earlier.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
	await earlier.ensureOnDisk();
	await earlier.close();
	const session = await kit.start({
		cwd,
		settings,
		sessionManager: SessionManager.create(cwd, kit.dir.join("sessions")),
		toolNames: ["read", "grep"],
	});
	const activeContextTools = async () => {
		await session.reconcileBuiltinTools();
		return session.getEnabledToolNames().filter(name => CONTEXT_TOOLS.includes(name));
	};
	const subagent = createSubagentSettings(settings);

	// A save merges the outside edit. It runs before any reload, which would already hold the mode.
	await writeMode(false, 0.2);
	cfgTemperature.set(settings, 0.3);
	await settings.flush();
	expect(await activeContextTools()).toEqual(CONTEXT_TOOLS);
	// An independent session starts from the file.
	expect(cfgCompactionExperimentalContextManagement.get(await settings.cloneForCwd(cwd))).toBe(false);

	vi.spyOn(session.sessionManager, "commitSessionClaim").mockImplementationOnce(() => {
		throw new Error("late failure");
	});
	await expect(session.switchSession(earlier.getSessionFile()!)).rejects.toThrow("late failure");
	expect(await activeContextTools()).toEqual(CONTEXT_TOOLS);
	expect(await session.switchSession(earlier.getSessionFile()!)).toBe(true);
	expect(await activeContextTools()).toEqual([]);
	await writeMode(true, 0.3);
	await settings.reloadFromDisk();
	expect(await activeContextTools()).toEqual([]);
	expect(await session.newSession()).toBe(true);
	expect(await activeContextTools()).toEqual(CONTEXT_TOOLS);

	// A starting subagent reloads its parent: other settings move, the mode stays for both.
	await writeMode(false, 0.2);
	await subagent.reloadFromDisk({ includeParents: true });
	expect(cfgTemperature.get(settings)).toBe(0.2);
	expect(await activeContextTools()).toEqual(CONTEXT_TOOLS);
	expect(cfgCompactionExperimentalContextManagement.get(subagent)).toBe(true);
	cfgCompactionExperimentalContextManagement.set(settings, false);
	expect(await activeContextTools()).toEqual([]);

	// A move keeps the held mode unless the new project sets its own.
	await writeMode(true, 0.3);
	await settings.reloadFromDisk();
	await settings.reloadForCwd(kit.dir.join("silent"));
	expect(await activeContextTools()).toEqual([]);
	const enabling = kit.dir.join("enabling");
	await Bun.write(
		path.join(getProjectAgentDir(enabling), "config.yml"),
		"compaction: { experimentalContextManagement: true }",
	);
	await settings.reloadForCwd(enabling);
	expect(await activeContextTools()).toEqual(CONTEXT_TOOLS);
});
