import { afterEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionExperimentalContextManagement } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { rescopeSessionToCwd } from "@oh-my-pi/pi-coding-agent/session/cwd-rescope";
import { cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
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

describe("the context mode of a running session", () => {
	async function start(kit: LeanSessionKit) {
		vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network disabled in registration test"));
		const cwd = kit.dir.join("project");
		const agentDir = kit.dir.join("agent");
		const write = (dir: string, experimentalContextManagement: boolean) =>
			Bun.write(path.join(dir, "config.yml"), JSON.stringify({ compaction: { experimentalContextManagement } }));
		const transcript = async (dir: string) => {
			const manager = SessionManager.create(dir, kit.dir.join("sessions"));
			manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
			await manager.ensureOnDisk();
			await manager.close();
			return manager.getSessionFile()!;
		};
		await write(agentDir, true);
		const settings = await Settings.loadIsolated({ cwd, agentDir });
		const open = () =>
			kit.start({
				cwd,
				settings,
				sessionManager: SessionManager.create(cwd, kit.dir.join("sessions")),
				toolNames: ["read", "grep"],
			});
		return { cwd, settings, open, transcript, writeUser: (on: boolean) => write(agentDir, on), write };
	}

	async function contextTools(session: AgentSession) {
		await session.reconcileBuiltinTools();
		return session.getEnabledToolNames().filter(name => CONTEXT_TOOLS.includes(name));
	}

	test("outlasts a config edit until that session starts another transcript or writes the setting", async () => {
		await using kit = new LeanSessionKit("omp-context-mode-");
		const { cwd, settings, open, transcript, writeUser } = await start(kit);
		const earlier = await transcript(cwd);
		const session = await open();
		const neighbour = await open();

		await writeUser(false);
		cfgTemperature.set(settings, 0.3);
		await settings.flush();
		expect(await contextTools(session)).toEqual(CONTEXT_TOOLS);
		await settings.reloadFromDisk();
		expect(await contextTools(session)).toEqual(CONTEXT_TOOLS);

		expect(await session.newSession()).toBe(true);
		expect(await contextTools(session)).toEqual([]);
		expect(await contextTools(neighbour)).toEqual(CONTEXT_TOOLS);
		// The config already says off: the write still ends the mode the session kept.
		cfgCompactionExperimentalContextManagement.set(settings, false);
		expect(await contextTools(neighbour)).toEqual([]);

		// Nothing re-read the file since these edits.
		await writeUser(true);
		expect(await session.switchSession(earlier)).toBe(true);
		expect(await contextTools(session)).toEqual(CONTEXT_TOOLS);
		await writeUser(false);
		expect(await session.newSession()).toBe(true);
		expect(await contextTools(session)).toEqual([]);
	});

	test("ends when the setting is reset after its key left the config file", async () => {
		await using kit = new LeanSessionKit("omp-context-mode-reset-");
		const { settings, open } = await start(kit);
		const session = await open();

		await Bun.write(path.join(kit.dir.join("agent"), "config.yml"), "{}");
		await settings.reloadFromDisk();
		expect(await contextTools(session)).toEqual(CONTEXT_TOOLS);
		cfgCompactionExperimentalContextManagement.unset(settings);
		expect(await contextTools(session)).toEqual([]);
	});

	test("moves with the session unless the new project sets it, and comes back when a resume there fails", async () => {
		await using kit = new LeanSessionKit("omp-context-mode-move-");
		const { cwd, settings, open, transcript, writeUser, write } = await start(kit);
		const disabling = kit.dir.join("disabling");
		await write(getProjectAgentDir(disabling), false);
		const elsewhere = await transcript(disabling);
		const session = await open();
		const rescope = async (dir: string) => {
			await rescopeSessionToCwd(session, settings, dir, { restore: dir === cwd });
			return true;
		};

		await writeUser(false);
		await settings.reloadFromDisk();
		vi.spyOn(session.sessionManager, "commitSessionClaim").mockImplementationOnce(() => {
			throw new Error("late failure");
		});
		await expect(session.switchSession(elsewhere, { onCwdChange: rescope })).rejects.toThrow("late failure");
		expect(await contextTools(session)).toEqual(CONTEXT_TOOLS);

		// The source project sets the mode, the next one does not.
		await write(getProjectAgentDir(cwd), true);
		await settings.reloadFromDisk();
		await rescope(kit.dir.join("silent"));
		expect(await contextTools(session)).toEqual(CONTEXT_TOOLS);
		await rescope(disabling);
		expect(await contextTools(session)).toEqual([]);
	});
});
