import { describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgAstGrepEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

interface RosterDetails {
	added: string[];
	removed: string[];
	restored?: string[];
}

function rosterNotices(session: AgentSession): RosterDetails[] {
	return session.agent.state.messages.flatMap(message =>
		message.role === "custom" && message.customType === "tool-roster-notice"
			? [message.details as RosterDetails]
			: [],
	);
}

describe("a Cursor session resumed with a warm cache", () => {
	const model = getBundledModel("cursor", "composer-1.5");

	async function start(kit: LeanSessionKit, sessionManager: SessionManager, overrides: Record<string, unknown> = {}) {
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

	/** Sends a turn with `ast_grep` mounted, then resumes its transcript under `overrides` and sends another. */
	async function resume(kit: LeanSessionKit, overrides?: Record<string, unknown>) {
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		const live = await start(kit, sessionManager);
		const mounted = live.session.getMountedToolCommandNames();
		expect(mounted).toContain("ast_grep");
		await live.session.prompt("first");
		const sent = live.mock.calls[0]!.context.tools;
		expect(sent?.map(tool => tool.name)).toContain("ast_grep");

		const resumed = await start(kit, sessionManager, overrides);
		await resumed.session.prompt("second");
		// The held head still declares every command, whatever the live roster is.
		expect(resumed.mock.calls[0]!.context.tools).toEqual(sent);
		return { ...resumed, mounted };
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

	it("does not call a declared command pending when it resumes as a top-level tool", async () => {
		await using kit = new LeanSessionKit("pi-cursor-head-", { keys: ["cursor"] });
		const { session, mounted } = await resume(kit, { "tools.commands": false });
		expect(session.getActiveToolNames()).toContain("ast_grep");
		const added = rosterNotices(session).flatMap(notice => notice.added);
		expect(added.filter(name => mounted.includes(name))).toEqual([]);
	});
});
