import { afterEach, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { persistedHeadOf } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { BUILTIN_TOOLS } from "@oh-my-pi/pi-coding-agent/tools";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

afterEach(() => {
	vi.restoreAllMocks();
});

/** `ast_grep`'s line in the system prompt's command catalog. */
const LISTED_COMMAND = "- `ast_grep` ";

/** Starts sessions whose replies leave the prompt cache warm, and records each system prompt they send. */
function sessionStarter(kit: LeanSessionKit) {
	const sentPrompts: string[] = [];
	const start = async (astGrep: boolean, options: Partial<CreateAgentSessionOptions> = {}) => {
		const session = await kit.start({
			settings: Settings.isolated({ "compaction.enabled": false, "astGrep.enabled": astGrep }),
			...options,
		});
		// Replies name the session's model, so they count as its cache observations.
		const mock = createMockModel({
			provider: "openai",
			id: "gpt-4o-mini",
			handler: context => {
				sentPrompts.push((context.systemPrompt ?? []).join("\n"));
				return { content: ["ok"], usage: { input: 10, cacheWrite: 100 } };
			},
		});
		session.agent.streamFn = mock.stream;
		return session;
	};
	return { sentPrompts, start };
}

/** Makes the heads saved in `sessionManager` another omp version's, whose prompt also ended in `wording`. */
function markSavedByOtherVersion(sessionManager: SessionManager, wording = ""): void {
	for (const entry of sessionManager.getEntries()) {
		if (entry.type !== "custom" || entry.customType !== COMMITTED_HEAD_CUSTOM_TYPE) continue;
		const head = persistedHeadOf(entry.data);
		if (!head) throw new Error("malformed saved head");
		const systemPrompt = head.systemPrompt.with(-1, `${head.systemPrompt.at(-1)}${wording}`);
		Object.assign(entry.data as object, { version: "0.0.1", systemPrompt });
	}
}

it.each<[string, (parent: AgentSession) => Partial<CreateAgentSessionOptions>, boolean]>([
	["rendered at startup", () => ({}), false],
	["extended by a subagent", () => ({ systemPrompt: blocks => [...blocks, "Your assignment."] }), false],
	[
		"copied to a /tan fork",
		parent => ({
			systemPrompt: [...parent.systemPrompt],
			systemPromptToolCommands: parent.promptToolCommands,
		}),
		true,
	],
])("folds a warm saved head %s once an update drops a built-in command it lists", async (_, promptOptions, fork) => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, start } = sessionStarter(kit);
	const parent = await start(true);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager, ...promptOptions(parent) });
	if (fork) live.adoptWireTools(parent.agent.wireTools!);
	await live.prompt("first");
	expect(sentPrompts.at(-1)).toContain(LISTED_COMMAND);
	markSavedByOtherVersion(sessionManager);

	const resumed = await start(false, { sessionManager });
	await resumed.prompt("second");

	expect(sentPrompts).toHaveLength(2);
	expect(sentPrompts[1]).not.toContain(LISTED_COMMAND);
});

it("folds a warm saved head once an update turns a tool it declares into a bash command", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	// Naming a tool pins it top-level; the resume below presents it as a command.
	const live = await start(true, { sessionManager, toolNames: ["read", "bash", "ast_grep"] });
	expect(live.getActiveToolNames()).toContain("ast_grep");
	await live.prompt("first");
	expect(sentPrompts.at(-1)).not.toContain(LISTED_COMMAND);
	markSavedByOtherVersion(sessionManager);

	const resumed = await start(true, { sessionManager });
	expect(resumed.getMountedToolCommandNames()).toContain("ast_grep");
	await resumed.prompt("second");

	expect(sentPrompts).toHaveLength(2);
	expect(sentPrompts[1]).toContain(LISTED_COMMAND);
});

it.each([
	["folds", "reshapes a built-in command whose help it inlines", "inline", true, false],
	["keeps", "leaves the built-in commands whose help it inlines alone", "inline", false, true],
	["keeps", "reshapes a built-in command it lists without help", "catalog", true, true],
] as const)("%s a warm saved head when an update %s", async (_, __, commandDocs, reshaped, kept) => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const settings = () =>
		Settings.isolated({
			"compaction.enabled": false,
			"astGrep.enabled": true,
			"tools.commandDocs": commandDocs,
		});
	const live = await start(true, { sessionManager, settings: settings() });
	await live.prompt("first");
	expect(sentPrompts[0]?.includes("## ast_grep\n")).toBe(commandDocs === "inline");
	markSavedByOtherVersion(sessionManager, "\nold wording");

	if (reshaped) {
		const createAstGrep = BUILTIN_TOOLS.ast_grep;
		vi.spyOn(BUILTIN_TOOLS, "ast_grep").mockImplementation(async session => {
			const tool = await createAstGrep(session);
			return tool && Object.assign(tool, { parameters: type({ renamed_pattern: "string" }) });
		});
	}
	const resumed = await start(true, { sessionManager, settings: settings() });
	await resumed.prompt("second");

	expect(sentPrompts).toHaveLength(2);
	if (kept) expect(sentPrompts[1]).toBe(`${sentPrompts[0]}\nold wording`);
	else {
		expect(sentPrompts[1]).not.toContain("old wording");
		expect(sentPrompts[1]).toContain("renamed_pattern");
	}
});

it.each([
	["still has every command it lists", true],
	["adds a built-in command", false],
])("keeps a warm saved head when an update %s", async (_, listed) => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(listed, { sessionManager });
	await live.prompt("first");
	const listedCommands = [...live.promptToolCommands.keys()];
	expect(listedCommands.includes("ast_grep")).toBe(listed);
	expect(listedCommands).not.toHaveLength(0);
	markSavedByOtherVersion(sessionManager, "\nold wording");

	const resumed = await start(true, { sessionManager });
	await resumed.prompt("second");

	expect(sentPrompts).toHaveLength(2);
	expect(sentPrompts[1]).toBe(`${sentPrompts[0]}\nold wording`);
	// A fork that copies this prompt records the commands it lists, not those of the new version's render.
	expect([...resumed.promptToolCommands.keys()]).toEqual(listedCommands);
});
