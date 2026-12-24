import { afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { persistedHeadOf } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { cfgInlineToolDescriptors } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskSteps } from "@oh-my-pi/pi-coding-agent/task/settings";
import { BUILTIN_TOOLS } from "@oh-my-pi/pi-coding-agent/tools";
import { assistantMessage } from "./helpers/agent-session-9";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

afterEach(() => {
	vi.restoreAllMocks();
});

/** `ast_grep`'s line in the system prompt's command catalog. */
const LISTED_COMMAND = "- `ast_grep` ";

/** Starts sessions whose replies leave the prompt cache warm, and records each system prompt and tool list they send. */
function sessionStarter(kit: LeanSessionKit) {
	const sentPrompts: string[] = [];
	const sentTools: string[] = [];
	const start = async (astGrep: boolean, options: Partial<CreateAgentSessionOptions> = {}) => {
		const session = await kit.start({
			settings: Settings.isolated({ "compaction.enabled": false, "astGrep.enabled": astGrep }),
			...options,
		});
		// Replies name the session's model, so they count as its cache observations.
		const { provider, id } = session.model!;
		const mock = createMockModel({
			provider,
			id,
			handler: context => {
				sentPrompts.push((context.systemPrompt ?? []).join("\n"));
				sentTools.push(JSON.stringify(context.tools));
				return { content: ["ok"], usage: { input: 10, cacheWrite: 40_000 } };
			},
		});
		session.agent.streamFn = mock.stream;
		return session;
	};
	return { sentPrompts, sentTools, start };
}

const customMessages = (session: AgentSession, customType: string) =>
	session.agent.state.messages.filter(
		(message): message is CustomMessage => message.role === "custom" && message.customType === customType,
	);
const rosterNotices = (session: AgentSession) => customMessages(session, "tool-roster-notice");

/** Appends `text` to the description of `name` in sessions started from now on. */
function redescribe(name: "eval" | "ast_grep", text: string): void {
	const create = BUILTIN_TOOLS[name];
	vi.spyOn(BUILTIN_TOOLS, name).mockImplementation(async session => {
		const tool = await create(session);
		if (!tool) return tool;
		const { description } = tool;
		return Object.defineProperty(tool, "description", { get: () => `${description}\n\n${text}`, configurable: true });
	});
}

/** Gives `ast_grep` other parameters in sessions started from now on. */
function reshapeAstGrep(): void {
	const createAstGrep = BUILTIN_TOOLS.ast_grep;
	vi.spyOn(BUILTIN_TOOLS, "ast_grep").mockImplementation(async session => {
		const tool = await createAstGrep(session);
		return tool && Object.assign(tool, { parameters: type({ renamed_pattern: "string" }) });
	});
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
	if (fork) live.adoptWireTools(parent.committedHead!);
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

	if (reshaped) reshapeAstGrep();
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
	["a user prompt", (session: AgentSession) => session.prompt("second")],
	[
		"a turn the agent starts",
		(session: AgentSession) =>
			session.sendCustomMessage(
				{ customType: "job-done", content: "a job finished", display: false, attribution: "agent" },
				{ triggerTurn: true },
			),
	],
	[
		"a delivered job result",
		async (session: AgentSession) => {
			session.yieldQueue.register<string>("job-done", {
				isStale: () => false,
				build: () => ({ role: "custom", customType: "job-done", content: "done", display: false, timestamp: 0 }),
			});
			session.yieldQueue.enqueue("job-done", "done");
			await session.yieldQueue.flush("idle");
		},
	],
	[
		"a message from another agent",
		async (session: AgentSession) => {
			await session.deliverIrcMessage({ id: "m1", from: "Peer", to: "Main", body: "status?", ts: Date.now() });
			await session.waitForIdle();
		},
	],
])("keeps a warm saved head and spells out the helper API an update changed in eval with %s", async (_, second) => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, sentTools, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager });
	await live.prompt("first");
	markSavedByOtherVersion(sessionManager, "\nold wording");
	redescribe("eval", "sh(command, timeout?) takes no cwd.");

	const resumed = await start(true, { sessionManager });
	await second(resumed);

	expect(sentPrompts).toHaveLength(2);
	expect(sentPrompts[1]).toContain("old wording");
	expect(sentTools[1]).toBe(sentTools[0]!);
	const updates = customMessages(resumed, "tool-definitions-notice");
	expect(updates).toMatchObject([{ details: { tools: ["eval"] } }]);
	expect(updates[0]!.content).toContain("sh(command, timeout?) takes no cwd.");
});

it("keeps a warm saved head and spells out the change to the turn a restart cut off", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, sentTools, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager });
	await live.prompt("first");
	sessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
	markSavedByOtherVersion(sessionManager, "\nold wording");
	redescribe("eval", "sh(command, timeout?) takes no cwd.");

	const resumed = await start(true, { sessionManager });
	expect(await resumed.restoreInterruptedTurn()).toBe(true);
	await resumed.waitForIdle();

	expect(sentPrompts).toHaveLength(2);
	expect(sentPrompts[1]).toContain("old wording");
	expect(sentTools[1]).toBe(sentTools[0]!);
	expect(customMessages(resumed, "tool-definitions-notice")).toMatchObject([{ details: { tools: ["eval"] } }]);
});

it("names a tool an update removed right after the cut-off calls a restored turn runs again", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, sentTools, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager, toolNames: ["read", "bash", "ast_grep"] });
	await live.prompt("first");
	// The process died before the call it had just saved started.
	sessionManager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
	sessionManager.appendMessage(
		assistantMessage(live.model!, [
			{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "echo ran again" } },
		]),
	);
	markSavedByOtherVersion(sessionManager, "\nold wording");

	const resumed = await start(false, { sessionManager, toolNames: ["read", "bash"] });
	expect(await resumed.restoreInterruptedTurn()).toBe(true);
	await resumed.waitForIdle();

	expect(sentPrompts).toHaveLength(2);
	expect(sentPrompts[1]).toContain("old wording");
	expect(sentTools[1]).toBe(sentTools[0]!);
	expect(rosterNotices(resumed)).toMatchObject([{ details: { removed: ["ast_grep"] } }]);
	// The notice precedes the first reply and never splits the call from its result.
	expect(resumed.agent.state.messages.slice(-4)).toMatchObject([
		{ role: "assistant", content: [{ type: "toolCall", id: "call_1" }] },
		{ role: "toolResult", toolCallId: "call_1", isError: false },
		{ role: "custom", customType: "tool-roster-notice" },
		{ role: "assistant" },
	]);
});

it("spells out only what the update changed after descriptions are set to be inlined under a kept head", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, sentTools, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager });
	await live.prompt("first");
	markSavedByOtherVersion(sessionManager, "\nold wording");
	redescribe("eval", "sh(command, timeout?) takes no cwd.");

	const resumed = await start(true, { sessionManager });
	cfgInlineToolDescriptors.set(resumed.settings, "on");
	await resumed.proposeHeadRefresh();
	await resumed.prompt("second");

	expect(sentPrompts[1]).toContain("old wording");
	expect(sentTools[1]).toBe(sentTools[0]!);
	const updates = customMessages(resumed, "tool-definitions-notice");
	expect(updates).toMatchObject([{ details: { tools: ["eval"] } }]);
	expect(updates[0]!.content).toContain("sh(command, timeout?) takes no cwd.");
});

it("never calls the parameters of a tool unchanged once a setting reshaped it under a kept head", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentTools, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager });
	await live.prompt("first");
	markSavedByOtherVersion(sessionManager);

	const resumed = await start(true, { sessionManager });
	cfgTaskSteps.set(resumed.settings, true);
	await resumed.proposeHeadRefresh();
	await resumed.prompt("second");

	expect(sentTools[1]).toBe(sentTools[0]!);
	expect(rosterNotices(resumed)).toMatchObject([{ details: { changed: ["task"] } }]);
	expect(customMessages(resumed, "tool-definitions-notice")).toHaveLength(0);
});

it("folds a warm saved head whose system prompt inlines the tool descriptions an update changed", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const settings = () => Settings.isolated({ "compaction.enabled": false, inlineToolDescriptors: "on" });
	const live = await start(true, { sessionManager, settings: settings() });
	await live.prompt("first");
	expect(live.committedHead?.wire?.pruned).toBe(true);
	markSavedByOtherVersion(sessionManager, "\nold wording");
	redescribe("eval", "sh(command, timeout?) takes no cwd.");

	const resumed = await start(true, { sessionManager, settings: settings() });
	await resumed.prompt("second");

	expect(sentPrompts[1]).not.toContain("old wording");
	expect(sentPrompts[1]).toContain("sh(command, timeout?) takes no cwd.");
});

it("folds a warm saved head when descriptions were set to be inlined while the session was closed", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager });
	await live.prompt("first");
	markSavedByOtherVersion(sessionManager, "\nold wording");

	const settings = Settings.isolated({
		"compaction.enabled": false,
		"astGrep.enabled": true,
		inlineToolDescriptors: "on",
	});
	const resumed = await start(true, { sessionManager, settings });
	await resumed.prompt("second");

	expect(sentPrompts[1]).not.toContain("old wording");
	expect(resumed.committedHead?.wire?.pruned).toBe(true);
});

it("folds a warm saved head once an update rewords the help it inlines for a built-in command", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentPrompts, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const settings = () =>
		Settings.isolated({ "compaction.enabled": false, "astGrep.enabled": true, "tools.commandDocs": "inline" });
	const live = await start(true, { sessionManager, settings: settings() });
	await live.prompt("first");
	markSavedByOtherVersion(sessionManager, "\nold wording");
	redescribe("ast_grep", "Matches need a language.");

	const resumed = await start(true, { sessionManager, settings: settings() });
	await resumed.prompt("second");

	expect(sentPrompts[1]).not.toContain("old wording");
	expect(sentPrompts[1]).toContain("Matches need a language.");
});

it.each([
	["another version", true],
	["the same version", false],
])("tells the model about an eval prelude gone since %s saved the warm head", async (_, upgraded) => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { sentTools, start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const settings = (browser: boolean) =>
		Settings.isolated({ "compaction.enabled": false, "browser.enabled": browser });
	const live = await start(true, { sessionManager, settings: settings(true) });
	await live.prompt("first");
	expect(sentTools[0]).toContain("help://eval/browser");
	if (upgraded) markSavedByOtherVersion(sessionManager);

	const resumed = await start(true, { sessionManager, settings: settings(false) });
	await resumed.prompt("second");

	expect(sentTools[1]).toBe(sentTools[0]!);
	expect(customMessages(resumed, "eval-prelude-notice")).toMatchObject([
		{ details: { added: [], removed: ["browser"] } },
	]);
});

it("tells the model about an eval prelude added since another version saved the warm head", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const settings = (browser: boolean) =>
		Settings.isolated({ "compaction.enabled": false, "browser.enabled": browser });
	const live = await start(true, { sessionManager, settings: settings(false) });
	await live.prompt("first");
	markSavedByOtherVersion(sessionManager);

	const resumed = await start(true, { sessionManager, settings: settings(true) });
	await resumed.prompt("second");

	expect(customMessages(resumed, "eval-prelude-notice")).toMatchObject([
		{ details: { added: ["browser"], removed: [] } },
	]);
});

it("records on a fork which version wrote the wording it copied", async () => {
	await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
	const { start } = sessionStarter(kit);
	const sessionManager = SessionManager.inMemory(kit.dir.path());
	const live = await start(true, { sessionManager });
	await live.prompt("first");
	markSavedByOtherVersion(sessionManager);
	const parent = await start(true, { sessionManager });

	const fork = await start(true, {
		systemPrompt: [...parent.systemPrompt],
		systemPromptToolCommands: parent.promptToolCommands,
	});
	fork.adoptWireTools(parent.committedHead!);

	expect(fork.committedHead?.version).toBe("0.0.1");
	expect(fork.committedHead?.evalPreludes).toEqual(parent.committedHead?.evalPreludes);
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

/** Cursor requests declare the mounted bash commands beside the top-level tools. */
describe("when the model changes after an update", () => {
	const NEW_TEXT = "sh(command, timeout?) takes no cwd.";
	const LATER_TEXT = "sh(command) lost its timeout.";
	const NOTICE_TEXT = "omp was updated.";
	const FIRST = getBundledModel("openai", "gpt-4o-mini");
	const SECOND = getBundledModel("openai", "gpt-4o");
	/** Its system prompt inlines the tool descriptions, so its requests declare tools without them. */
	const INLINING = getBundledModel("google", "gemini-2.5-flash");

	/**
	 * A warm session another version saved, resumed under one that rewords `eval`; `fail` refuses a model's
	 * requests, and `last` is a model the session moved to for a second turn before it closed.
	 */
	async function resumeUpdated(
		kit: LeanSessionKit,
		settings: Record<string, unknown> = {},
		{ fail, last }: { fail?: string; last?: Model } = {},
	) {
		const sent: { model: string; prompt: string; tools: string; messages: string }[] = [];
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const start = async (model: Model, failing?: string) => {
			const session = await kit.start({
				sessionManager,
				model,
				settings: Settings.isolated({ "compaction.enabled": false, ...settings }),
			});
			session.agent.streamFn = (model, context, options) => {
				const { provider, id } = model;
				sent.push({
					model: id,
					prompt: (context.systemPrompt ?? []).join("\n"),
					tools: JSON.stringify(context.tools),
					messages: JSON.stringify(context.messages),
				});
				const reply =
					id === failing
						? { throw: "503 service unavailable" }
						: { content: ["ok"], usage: { input: 10, cacheWrite: 40_000 } };
				return createMockModel({ provider, id, handler: () => reply }).stream(model, context, options);
			};
			return session;
		};
		const live = await start(FIRST);
		await live.prompt("first");
		if (last) {
			await live.setModel(last);
			await live.prompt("on the last model");
		}
		markSavedByOtherVersion(sessionManager, "\nold wording");
		redescribe("eval", NEW_TEXT);
		return { session: await start(last ?? FIRST, fail), sent };
	}

	it("sends a fallback model the live definitions and no notice written for the first model", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
		const { session, sent } = await resumeUpdated(
			kit,
			{
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { default: [`${SECOND.provider}/${SECOND.id}`] },
				modelRoles: { default: `${FIRST.provider}/${FIRST.id}` },
			},
			{ fail: FIRST.id },
		);
		await session.prompt("second");
		await session.waitForIdle();

		expect(sent[1]!.messages).toContain(NOTICE_TEXT);
		const fallback = sent.at(-1)!;
		expect(fallback.model).toBe(SECOND.id);
		expect(fallback.prompt).not.toContain("old wording");
		expect(fallback.tools).toContain(NEW_TEXT);
		expect(fallback.messages).not.toContain(NOTICE_TEXT);
	});

	it("sends the first model its saved head and notice again once it returns", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
		const { session, sent } = await resumeUpdated(kit);
		await session.prompt("second");
		await session.setModel(SECOND);
		await session.prompt("third");
		await session.setModel(FIRST);
		await session.prompt("fourth");

		expect(sent.map(({ model }) => model)).toEqual([FIRST.id, FIRST.id, SECOND.id, FIRST.id]);
		expect(sent[2]!.messages).not.toContain(NOTICE_TEXT);
		expect(sent[3]!.prompt).toBe(sent[1]!.prompt);
		expect(sent[3]!.tools).toBe(sent[0]!.tools);
		expect(sent[3]!.messages.split(NOTICE_TEXT)).toHaveLength(2);
	});

	it("spells the full description out after a detour over a model that inlines descriptions", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai", "google"] });
		const { session, sent } = await resumeUpdated(kit);
		await session.setModel(INLINING);
		await session.setModel(FIRST);
		await session.prompt("second");

		expect(sent[1]!.prompt).toContain("old wording");
		expect(sent[1]!.tools).toBe(sent[0]!.tools);
		expect(sent[1]!.messages).toContain(NEW_TEXT);
	});

	it("keeps the warm head of a model left for one that inlines descriptions before the update", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai", "google"] });
		const { session, sent } = await resumeUpdated(kit, {}, { last: INLINING });
		await session.setModel(FIRST);
		await session.prompt("third");

		expect(sent.map(({ model }) => model)).toEqual([FIRST.id, INLINING.id, FIRST.id]);
		expect(sent[2]!.prompt).toBe(`${sent[0]!.prompt}\nold wording`);
		expect(sent[2]!.tools).toBe(sent[0]!.tools);
		expect(sent[2]!.messages).toContain(NEW_TEXT);
	});

	it("sends no notice of an earlier version", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["openai"] });
		const { session, sent } = await resumeUpdated(kit);
		await session.prompt("second");
		for (const message of customMessages(session, "tool-definitions-notice")) {
			Object.assign(message.details as object, { version: "0.0.2" });
		}
		const tool = session.agent.state.tools.find(({ name }) => name === "eval")!;
		Object.defineProperty(tool, "description", { get: () => LATER_TEXT, configurable: true });
		await session.prompt("third");

		expect(sent[2]!.tools).toBe(sent[0]!.tools);
		expect(sent[2]!.messages).toContain(LATER_TEXT);
		expect(sent[2]!.messages).not.toContain(NEW_TEXT);
	});
});

describe("on a Cursor model", () => {
	const model = getBundledModel("cursor", "composer-1.5");
	it.each([
		["the same version", false],
		["another version", true],
	])("keeps a warm head saved by %s and calls no mounted command removed", async (_, upgraded) => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["cursor"] });
		const { sentPrompts, sentTools, start } = sessionStarter(kit);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(true, { sessionManager, model });
		expect(live.getMountedToolCommandNames()).toContain("ast_grep");
		await live.prompt("first");
		expect(sentTools[0]).toContain('"name":"ast_grep"');
		if (upgraded) markSavedByOtherVersion(sessionManager, "\nold wording");

		const resumed = await start(true, { sessionManager, model });
		await resumed.prompt("second");

		expect(sentPrompts[1]).toBe(`${sentPrompts[0]}${upgraded ? "\nold wording" : ""}`);
		expect(sentTools[1]).toBe(sentTools[0]!);
		expect(rosterNotices(resumed)).toHaveLength(0);
	});

	it("folds a warm saved head once an update turns a tool it declares into a bash command", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["cursor"] });
		const { sentPrompts, start } = sessionStarter(kit);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(true, { sessionManager, model, toolNames: ["read", "bash", "ast_grep"] });
		expect(live.getActiveToolNames()).toContain("ast_grep");
		await live.prompt("first");
		markSavedByOtherVersion(sessionManager, "\nold wording");

		const resumed = await start(true, { sessionManager, model });
		expect(resumed.getMountedToolCommandNames()).toContain("ast_grep");
		await resumed.prompt("second");

		expect(sentPrompts[1]).not.toContain("old wording");
		expect(sentPrompts[1]).toContain(LISTED_COMMAND);
	});

	it("folds a warm saved head that declares a mounted command an update reshaped", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["cursor"] });
		const { sentPrompts, sentTools, start } = sessionStarter(kit);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(true, { sessionManager, model });
		await live.prompt("first");
		markSavedByOtherVersion(sessionManager, "\nold wording");
		reshapeAstGrep();

		const resumed = await start(true, { sessionManager, model });
		await resumed.prompt("second");

		expect(sentPrompts[1]).not.toContain("old wording");
		expect(sentTools[1]).toContain("renamed_pattern");
	});

	it("folds a kept head once a mounted command it declares is reshaped, which no notice reports", async () => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["cursor"] });
		const { sentPrompts, sentTools, start } = sessionStarter(kit);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(true, { sessionManager, model });
		await live.prompt("first");
		markSavedByOtherVersion(sessionManager, "\nold wording");

		const resumed = await start(true, { sessionManager, model });
		Object.defineProperties(resumed.getToolByName("ast_grep")!, {
			parameters: { value: type({ renamed_pattern: "string" }), configurable: true },
			description: { value: "takes renamed_pattern", configurable: true },
		});
		await resumed.prompt("second");

		expect(sentPrompts[1]).not.toContain("old wording");
		expect(sentTools[1]).toContain("renamed_pattern");
		expect(customMessages(resumed, "tool-definitions-notice")).toHaveLength(0);
	});

	it.each([
		["folds", "a built-in command", "retired", false],
		["keeps", "an MCP command, whose server may connect later,", "mcp__late_report", true],
	])("%s a warm saved head that declares %s missing at the resume", async (_, __, name, kept) => {
		await using kit = new LeanSessionKit("pi-saved-head-", { keys: ["cursor"] });
		const { sentPrompts, start } = sessionStarter(kit);
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(true, { sessionManager, model });
		await live.prompt("first");
		markSavedByOtherVersion(sessionManager, "\nold wording");
		for (const entry of sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== COMMITTED_HEAD_CUSTOM_TYPE) continue;
			const wire = persistedHeadOf(entry.data)?.wire;
			const command = wire?.tools.find(tool => tool.name === "ast_grep");
			if (!wire || !command) throw new Error("the saved head declares no ast_grep");
			Object.assign(entry.data as object, { wire: { ...wire, tools: [...wire.tools, { ...command, name }] } });
		}

		const resumed = await start(true, { sessionManager, model });
		await resumed.prompt("second");

		expect(sentPrompts[1]?.includes("old wording")).toBe(kept);
	});
});
