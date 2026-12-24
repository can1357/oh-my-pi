/**
 * Contract: a joined guest's replicated model context matches the host's —
 * after a compaction (#9781), across entries guests never receive (tool start
 * records, /clear boundaries, parent cycles), and on a branch a tree move
 * created. The guest's prompts carry the topics the host saved. A real host
 * SessionManager broadcasts through CollabHost; a real CollabGuestLink backed
 * by a real AgentSession applies it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as os from "node:os";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TOOL_EXECUTION_START_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { tryAcquireSessionLease } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionTopics } from "@oh-my-pi/pi-coding-agent/session/session-topics";
import { refreshDirsFromEnv, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { defer, guestContext, hostContext, runDeferred, startHost, until } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

// The guest writes its replica under getConfigRootDir(): keep it out of the real ~/.omp.
const homeDir = TempDir.createSync("pi-collab-guest-home-");
const authStorage = createInMemoryAuthStorage();
let modelRegistry: ModelRegistry;
let model: Model;
let homedirSpy: Mock<typeof os.homedir>;

beforeAll(() => {
	homedirSpy = spyOn(os, "homedir").mockReturnValue(homeDir.path());
	refreshDirsFromEnv();
	installInMemoryRelay();
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage);
	model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
});

afterEach(runDeferred);

afterAll(async () => {
	uninstallInMemoryRelay();
	authStorage.close();
	homedirSpy.mockRestore();
	refreshDirsFromEnv();
	await homeDir.remove().catch(() => {});
});

/** Host `hostManager` and join it from a real guest session; returns that session. */
async function joinedGuest(hostManager: SessionManager): Promise<AgentSession> {
	const host = await startHost(hostContext({ sessionManager: hostManager }));
	const dir = TempDir.createSync("pi-collab-guest-sync-");
	const manager = SessionManager.create(dir.path(), dir.path());
	const agent = new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } });
	const session = new AgentSession({ agent, sessionManager: manager, settings: Settings.isolated(), modelRegistry });
	const guest = new CollabGuestLink(guestContext({ sessionManager: manager, session }));
	defer(async () => {
		await guest.leave("test cleanup").catch(() => {});
		await session.dispose().catch(() => {});
		await dir.remove().catch(() => {});
	});
	await guest.join(host.link);
	return session;
}

/** What a model context holds of each message: its role and its content. */
const contextView = (messages: readonly AgentMessage[]) =>
	messages.map(message => ({ role: message.role, ...("content" in message && { content: message.content }) }));

/** Wait for the guest to hold `lastId`, then check its model context is the host's; returns the host's roles. */
async function expectHostContext(session: AgentSession, hostManager: SessionManager, lastId: string) {
	await until(() => session.sessionManager.getEntry(lastId) !== undefined, "guest never received the last entry");
	const hostContext = contextView(hostManager.buildSessionContext().messages);
	expect(contextView(session.messages)).toEqual(hostContext);
	return hostContext.map((message): string => message.role);
}

function seeded(...contents: string[]): { manager: SessionManager; ids: string[] } {
	const manager = SessionManager.inMemory();
	const ids = contents.map(content =>
		content === "reply"
			? manager.appendMessage(createAssistantMessage(content))
			: manager.appendMessage({ role: "user", content, timestamp: 0 }),
	);
	return { manager, ids };
}

function readResult(text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 3,
	};
}

/** One tool turn as AgentSession writes it, including the `tool_execution_start` record the host never sends. */
function appendToolTurn(manager: SessionManager): string {
	manager.appendMessage({ role: "user", content: "read a.txt", timestamp: 1 });
	const call: AssistantMessage = {
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } }],
		stopReason: "toolUse",
	};
	manager.appendMessage(call);
	manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
		toolCallId: "call-1",
		toolName: "read",
		startedAt: new Date(0).toISOString(),
	});
	const toolId = manager.appendMessage(readResult("heavy tool output"));
	manager.appendMessage(createAssistantMessage("done"));
	return toolId;
}

const TOOL_TURN_ROLES = ["user", "user", "assistant", "toolResult", "assistant", "user"];

describe("collab host compaction → guest sync (#9781)", () => {
	it("collapses the guest's context behind the summary, keeping its own replica id and lease across the resync", async () => {
		const {
			manager: hostManager,
			ids: [, , keptId],
		} = seeded("first", "reply", "keep");
		const session = await joinedGuest(hostManager);
		await until(() => session.messages.length === 3, "snapshot never replicated");
		expect(session.messages.map(m => ("content" in m && typeof m.content === "string" ? m.content : m.role))).toEqual(
			["first", "assistant", "keep"],
		);

		// The lease is keyed by session id: sharing the host's would let a guest displace the host.
		const replicaId = session.sessionManager.getSessionId();
		expect(replicaId).not.toBe(hostManager.getSessionId());
		expect(session.sessionManager.getHeader()?.parentSession).toBe(hostManager.getSessionId());
		// `omp gc` probes this lease: an idle joined guest's replica is live.
		const leaseFree = () => {
			const probe = tryAcquireSessionLease(replicaId);
			probe?.release();
			return probe !== null;
		};
		expect(leaseFree()).toBe(false);

		hostManager.appendCompaction("SUMMARY", undefined, keptId, 100);
		await until(() => session.messages[0]?.role === "compactionSummary", "compaction never applied");
		expect(session.messages).toHaveLength(2);
		expect(session.messages).toMatchObject([
			{ role: "compactionSummary", summary: "SUMMARY" },
			{ role: "user", content: "keep" },
		]);
		expect(session.sessionManager.getSessionId()).toBe(replicaId);
		expect(leaseFree()).toBe(false);

		// A live message after compaction builds on the compacted base, not the stale history.
		const afterId = hostManager.appendMessage({ role: "user", content: "after", timestamp: 0 });
		expect(await expectHostContext(session, hostManager, afterId)).toEqual(["compactionSummary", "user", "user"]);
	});
});

describe("collab host → guest: chat topics", () => {
	/** Appends eight prompts, the first at time `from`, and saves the host's topics of them as `reply` divides them. */
	async function groupEight(manager: SessionManager, from: number, reply: string): Promise<void> {
		for (let i = from; i < from + 8; i++) {
			manager.appendMessage({ role: "user", content: `prompt ${i}`, timestamp: i });
		}
		const topics = new SessionTopics({
			sessionManager: () => manager,
			settled: () => true,
			generate: async () => reply,
			redact: text => text,
		});
		topics.setWanted(true);
		await topics.update();
		topics.dispose();
	}

	/** Topic of each prompt on the guest's branch, `-` for one without. */
	function namesOf({ sessionManager, topics }: AgentSession): string[] {
		const names = topics.names();
		return sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "user" ? [names.of(entry.message) ?? "-"] : [],
			);
	}
	const run = (count: number, name: string): string[] => Array(count).fill(name);

	it("names a guest's prompts as the host does, when the host saves topics and when a guest joins later", async () => {
		const manager = SessionManager.inMemory();
		const live = await joinedGuest(manager);
		const changed = Promise.withResolvers<void>();
		live.topics.subscribe(changed.resolve);
		await groupEight(manager, 1, "1-5 Login page\n6-8 Slow uploads");
		await until(() => namesOf(live).includes("Slow uploads"), "the guest never received the host's topics");
		await changed.promise;
		const expected = [...run(5, "Login page"), ...run(3, "Slow uploads")];
		expect(namesOf(live)).toEqual(expected);

		const later = await joinedGuest(manager);
		expect(namesOf(later)).toEqual(expected);
	});

	it("sends a guest no custom entry, not even an extension's own state called topics", async () => {
		const { manager, ids } = seeded("seed");
		const state = { topics: [{ startId: ids[0], name: "Seed" }] };
		const kept = [manager.appendCustomEntry("my-extension", state), manager.appendCustomEntry("topics", state)];
		const session = await joinedGuest(manager);
		kept.push(manager.appendCustomEntry("topics", state));
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		await until(() => session.sessionManager.getEntry(lastId) !== undefined, "guest never received the last entry");

		expect(kept.filter(id => session.sessionManager.getEntry(id) !== undefined)).toEqual([]);
		expect(namesOf(session)).toEqual(["-", "-"]);
	});

	it("tells the guest when the host goes on from an earlier prompt", async () => {
		const manager = SessionManager.inMemory();
		const live = await joinedGuest(manager);
		await groupEight(manager, 1, "1-5 Login page\n6-8 Slow uploads");
		await until(() => namesOf(live).includes("Slow uploads"), "the guest never received the host's topics");
		let changes = 0;
		live.topics.subscribe(() => changes++);
		const next = manager.appendMessage(createAssistantMessage("reply"));
		await until(() => live.sessionManager.getEntry(next) !== undefined, "guest never received the reply");
		expect(changes).toBe(0);

		manager.branch(manager.getBranch()[2].id);
		const last = manager.appendMessage({ role: "user", content: "instead", timestamp: 50 });
		await until(() => live.sessionManager.getEntry(last) !== undefined, "guest never received the new prompt");
		expect(changes).toBe(1);
		expect(namesOf(live)).toEqual([...run(3, "Login page"), "-"]);
	});

	it("names the prompts after the host's /clear, where the guest's branch begins", async () => {
		const manager = SessionManager.inMemory();
		const live = await joinedGuest(manager);
		await groupEight(manager, 1, "1-8 Login page");
		manager.appendResetBoundary();
		// One topic across the boundary, then a topic that starts after it.
		await groupEight(manager, 9, "1-16 Login page");
		await groupEight(manager, 17, "1-18 Login page\n19-24 Slow uploads");
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 25 });
		await until(() => live.sessionManager.getEntry(lastId) !== undefined, "guest never received the last entry");

		const expected = [...run(10, "Login page"), ...run(6, "Slow uploads"), "-"];
		expect(namesOf(live)).toEqual(expected);
		const later = await joinedGuest(manager);
		expect(namesOf(later)).toEqual(expected);
	});
});

describe("collab host → guest: entries linked past entries guests never receive", () => {
	it("keeps the whole context of a tool turn the host appends live", async () => {
		const { manager } = seeded("seed");
		const session = await joinedGuest(manager);
		await until(() => session.messages.length === 1, "snapshot never replicated");
		appendToolTurn(manager);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		expect(await expectHostContext(session, manager, lastId)).toEqual(TOOL_TURN_ROLES);
		expect(contextView(session.buildDisplaySessionContext().messages)).toEqual(contextView(session.messages));
	});

	it("gives a joining guest the whole context of a session whose tool result's parent the host never sends", async () => {
		const { manager } = seeded("seed");
		appendToolTurn(manager);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		const session = await joinedGuest(manager);
		expect(await expectHostContext(session, manager, lastId)).toEqual(TOOL_TURN_ROLES);
		expect(contextView(session.buildDisplaySessionContext().messages)).toEqual(contextView(session.messages));
	});

	it("keeps the kept tool turn in the guest's context when the host compacts after it", async () => {
		const { manager } = seeded("seed");
		const session = await joinedGuest(manager);
		await until(() => session.messages.length === 1, "snapshot never replicated");
		const keptId = manager.appendMessage({ role: "user", content: "keep", timestamp: 1 });
		appendToolTurn(manager);
		manager.appendCompaction("SUMMARY", undefined, keptId, 100);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		expect(await expectHostContext(session, manager, lastId)).toEqual(["compactionSummary", ...TOOL_TURN_ROLES]);
	});

	// Answering an `ask` again from `/tree` puts a second result under the call's start record.
	it("gives a joining guest the host's branch after a tree move answers a tool call again", async () => {
		const { manager } = seeded("seed");
		const toolStartId = manager.getEntry(appendToolTurn(manager))?.parentId;
		if (!toolStartId) throw new Error("Expected the tool result's parent");
		manager.branch(
			manager.appendMessageToBranch(readResult("answered again"), toolStartId, { preserveActiveLeaf: false }),
		);
		const lastId = manager.appendMessage({ role: "user", content: "after", timestamp: 9 });
		const session = await joinedGuest(manager);
		expect(await expectHostContext(session, manager, lastId)).toEqual([
			"user",
			"user",
			"assistant",
			"toolResult",
			"user",
		]);
	});

	it("gives a joining guest only the conversation after the host's /clear", async () => {
		const { manager } = seeded("before clear", "reply");
		manager.appendResetBoundary();
		const lastId = manager.appendMessage({ role: "user", content: "after clear", timestamp: 1 });
		const session = await joinedGuest(manager);
		await expectHostContext(session, manager, lastId);
		expect(contextView(session.messages)).toEqual([{ role: "user", content: "after clear" }]);
	});

	// A walk that loops runs synchronously, so no timer can end it; the runner's process timeout does.
	it("gives a joining guest the message under a parent cycle of entries guests never receive", async () => {
		const manager = SessionManager.inMemory();
		const timestamp = new Date(0).toISOString();
		manager.ingestReplicatedEntry({ type: "custom", customType: "corrupt", id: "c1", parentId: "c2", timestamp });
		manager.ingestReplicatedEntry({ type: "custom", customType: "corrupt", id: "c2", parentId: "c1", timestamp });
		manager.ingestReplicatedEntry({
			type: "message",
			id: "m1",
			parentId: "c1",
			timestamp,
			message: { role: "user", content: "under the cycle", timestamp: 0 },
		});
		const session = await joinedGuest(manager);
		await until(() => session.sessionManager.getEntry("m1") !== undefined, "guest never received m1");
		expect(contextView(session.messages)).toEqual([{ role: "user", content: "under the cycle" }]);
	});
});
