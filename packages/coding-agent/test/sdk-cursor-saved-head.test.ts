import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgAstGrepEnabled, cfgToolsCommands } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

interface RosterDetails {
	added: string[];
	removed: string[];
	changed: string[];
	restored?: string[];
}

function rosterNotices(session: AgentSession): RosterDetails[] {
	return session.agent.state.messages.flatMap(message =>
		message.role === "custom" && message.customType === "tool-roster-notice"
			? [message.details as RosterDetails]
			: [],
	);
}

const cursorModel = getBundledModel("cursor", "composer-1.5");

async function start(
	kit: LeanSessionKit,
	sessionManager: SessionManager,
	overrides: Record<string, unknown> = {},
	model: Model = cursorModel,
) {
	const settings = Settings.isolated({ "compaction.enabled": false, "astGrep.enabled": true, ...overrides });
	const session = await kit.start({ sessionManager, model, settings });
	const mock = createMockModel({
		provider: model.provider,
		id: model.id,
		handler: { content: ["ok"], usage: { input: 10, cacheWrite: 40_000 } },
	});
	session.agent.streamFn = mock.stream;
	return { session, mock, settings };
}

/** Gives `ast_grep` other parameters, as an MCP server that changed its tool's schema does. */
function reshapeAstGrep(session: AgentSession, parameters: object = type({ query: "string" })): void {
	Object.defineProperty(session.getToolByName("ast_grep")!, "parameters", { value: parameters, configurable: true });
}

it("a live Cursor session says so when a mounted command's parameters change, and when they change back", async () => {
	await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
	const { session, mock } = await start(kit, SessionManager.inMemory(kit.dir.path()));
	expect(session.getMountedToolCommandNames()).toContain("ast_grep");
	const declared = session.getToolByName("ast_grep")!.parameters as object;
	await session.prompt("first");
	expect(rosterNotices(session)).toEqual([]);

	reshapeAstGrep(session);
	await session.prompt("second");
	// The held head still declares the old parameters, which calls are no longer checked against.
	expect(mock.calls[1]!.context.tools).toEqual(mock.calls[0]!.context.tools);
	const changed = { added: [], removed: [], changed: ["ast_grep"] };
	expect(rosterNotices(session)).toEqual([changed]);
	await session.prompt("third");
	expect(rosterNotices(session)).toEqual([changed]);

	reshapeAstGrep(session, declared);
	await session.prompt("fourth");
	expect(rosterNotices(session)).toEqual([changed, { added: [], removed: [], changed: [], restored: ["ast_grep"] }]);
});

it("a live Cursor session says nothing when a mounted command's parameters change before its first request", async () => {
	await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
	const { session, mock } = await start(kit, SessionManager.inMemory(kit.dir.path()));
	reshapeAstGrep(session);
	await session.prompt("first");

	const declared = mock.calls[0]!.context.tools?.find(tool => tool.name === "ast_grep");
	expect(JSON.stringify(declared?.parameters)).toContain('"query"');
	expect(rosterNotices(session)).toEqual([]);
});

it("a live Cursor session tells what became of a declared command that is switched off, then made top-level", async () => {
	await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
	const { session, settings } = await start(kit, SessionManager.inMemory(kit.dir.path()));
	await session.prompt("first");

	cfgAstGrepEnabled.override(settings, false);
	await session.reconcileBuiltinTools();
	await session.prompt("second");
	expect(rosterNotices(session)).toEqual([{ added: [], removed: ["ast_grep"], changed: [] }]);

	cfgAstGrepEnabled.override(settings, true);
	cfgToolsCommands.override(settings, false);
	await session.reconcileBuiltinTools();
	expect(session.getActiveToolNames()).toContain("ast_grep");
	await session.prompt("third");
	const notice = rosterNotices(session).at(-1);
	expect(notice).toMatchObject({ removed: [], changed: [], restored: ["ast_grep"] });
	// The head already declares it, so it does not wait for a refresh to be callable.
	expect(notice?.added).not.toContain("ast_grep");
});

describe("a Cursor session resumed with a warm cache", () => {
	/** Sends a turn with `ast_grep` mounted, then resumes its transcript under `overrides` and sends another. */
	async function resume(kit: LeanSessionKit, overrides?: Record<string, unknown>, reshape = false) {
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(kit, sessionManager);
		expect(live.session.getMountedToolCommandNames()).toContain("ast_grep");
		await live.session.prompt("first");
		const sent = live.mock.calls[0]!.context.tools;
		expect(sent?.map(tool => tool.name)).toContain("ast_grep");

		const resumed = await start(kit, sessionManager, overrides);
		if (reshape) reshapeAstGrep(resumed.session);
		await resumed.session.prompt("second");
		// The held head still declares every command, whatever the live roster is.
		expect(resumed.mock.calls[0]!.context.tools).toEqual(sent);
		return resumed;
	}

	it("calls no mounted command removed", async () => {
		await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
		const { session } = await resume(kit);
		expect(rosterNotices(session)).toEqual([]);
	});

	it("calls a command disabled before the resume removed, and available again once it mounts", async () => {
		await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
		const { session, settings } = await resume(kit, { "astGrep.enabled": false });
		expect(rosterNotices(session)).toMatchObject([{ added: [], removed: ["ast_grep"] }]);

		cfgAstGrepEnabled.override(settings, true);
		await session.reconcileBuiltinTools();
		expect(session.getMountedToolCommandNames()).toContain("ast_grep");
		await session.prompt("third");
		expect(rosterNotices(session).at(-1)).toMatchObject({ added: [], removed: [], restored: ["ast_grep"] });
	});

	it("says so when a mounted command's parameters changed before the resume", async () => {
		await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
		const { session } = await resume(kit, undefined, true);
		expect(session.getMountedToolCommandNames()).toContain("ast_grep");
		expect(rosterNotices(session)).toMatchObject([{ added: [], removed: [], changed: ["ast_grep"] }]);
	});
});

describe.each([
	["Cursor", cursorModel],
	["OpenAI", getBundledModel("openai", "gpt-4o-mini")],
] as const)("top-level tools that become mounted commands on %s", (_label, model) => {
	/** Sends a turn with every tool top-level, then resumes its transcript with commands on and sends another. */
	async function resumeMounted(kit: LeanSessionKit, overrides: Record<string, unknown> = {}) {
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(kit, sessionManager, { "tools.commands": false }, model);
		expect(live.session.getActiveToolNames()).toContain("ast_grep");
		await live.session.prompt("first");
		const sent = live.mock.calls[0]!.context.tools;
		expect(sent?.map(tool => tool.name)).toContain("ast_grep");

		const resumed = await start(kit, sessionManager, overrides, model);
		resumed.mock.push({
			content: [
				{ type: "toolCall", name: "ast_grep", arguments: { pat: "missing($A)", path: kit.dir.path() } },
				{ type: "toolCall", name: "resolve", arguments: { reason: "done" } },
			],
			usage: { input: 10, cacheWrite: 40_000 },
		});
		await resumed.session.prompt("second");
		expect(resumed.mock.calls[0]!.context.tools).toEqual(sent);
		const refused = resumed.session.agent.state.messages.flatMap(message =>
			message.role === "toolResult" && message.isError ? [message.toolName] : [],
		);
		return { ...resumed, refused };
	}

	it("are not called removed, and still run", async () => {
		await using kit = new LeanSessionKit("pi-mounted-head-", { keys: [model.provider] });
		const { session, refused } = await resumeMounted(kit);
		const mounted = session.getMountedToolCommandNames();
		expect(mounted).toContain("ast_grep");
		// `resolve` runs only as a bash command here, so a call by its declared name is refused.
		expect(refused).toEqual(["resolve"]);
		const removed = rosterNotices(session).flatMap(notice => notice.removed);
		expect(removed).toContain("resolve");
		expect(removed.filter(name => mounted.includes(name))).toEqual([]);
	});

	it("are called removed when switched off, and available again once they mount", async () => {
		await using kit = new LeanSessionKit("pi-mounted-head-", { keys: [model.provider] });
		const { session, settings, refused } = await resumeMounted(kit, { "astGrep.enabled": false });
		expect(refused).toEqual(["ast_grep", "resolve"]);
		const removed = rosterNotices(session).flatMap(notice => notice.removed);
		expect(removed).toContain("ast_grep");
		expect(removed).not.toContain("ast_edit");

		cfgAstGrepEnabled.override(settings, true);
		await session.reconcileBuiltinTools();
		expect(session.getMountedToolCommandNames()).toContain("ast_grep");
		await session.prompt("third");
		expect(rosterNotices(session).at(-1)).toMatchObject({ added: [], restored: ["ast_grep"] });
	});

	it("are not called removed when they were announced as enabled before they mounted", async () => {
		await using kit = new LeanSessionKit("pi-mounted-head-", { keys: [model.provider] });
		const { session, settings } = await start(
			kit,
			SessionManager.inMemory(kit.dir.path()),
			{ "tools.commands": false, "astGrep.enabled": false },
			model,
		);
		await session.prompt("first");
		cfgAstGrepEnabled.override(settings, true);
		await session.reconcileBuiltinTools();
		await session.prompt("second");
		expect(rosterNotices(session)).toMatchObject([{ added: ["ast_grep"], removed: [] }]);

		cfgToolsCommands.override(settings, true);
		await session.reconcileBuiltinTools();
		const mounted = session.getMountedToolCommandNames();
		expect(mounted).toContain("ast_grep");
		await session.prompt("third");
		const removed = rosterNotices(session).flatMap(notice => notice.removed);
		expect(removed.filter(name => mounted.includes(name))).toEqual([]);
	});

	it.each([
		["after", true],
		["before", false],
	])("are called changed when they mount with other parameters %s a notice said so", async (_when, announced) => {
		await using kit = new LeanSessionKit("pi-mounted-head-", { keys: [model.provider] });
		const { session, settings } = await start(
			kit,
			SessionManager.inMemory(kit.dir.path()),
			{ "tools.commands": false },
			model,
		);
		await session.prompt("first");
		reshapeAstGrep(session);
		if (announced) {
			await session.proposeHeadRefresh();
			await session.prompt("second");
			expect(rosterNotices(session)).toMatchObject([{ added: [], removed: [], changed: ["ast_grep"] }]);
		}

		cfgToolsCommands.override(settings, true);
		await session.reconcileBuiltinTools();
		expect(session.getMountedToolCommandNames()).toContain("ast_grep");
		await session.prompt("third");
		const notice = rosterNotices(session).at(-1);
		expect(notice).toMatchObject({ added: [], changed: ["ast_grep"] });
		expect(notice?.removed).not.toContain("ast_grep");
		expect(notice?.restored).toBeUndefined();
	});
});
