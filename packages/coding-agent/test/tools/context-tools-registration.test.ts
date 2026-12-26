import { afterEach, expect, test, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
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
