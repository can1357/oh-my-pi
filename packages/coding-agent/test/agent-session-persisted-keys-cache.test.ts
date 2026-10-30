import { expect, it, spyOn } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({});

function setup(sessionManager = SessionManager.create(h.dir.path(), h.dir.path())) {
	const { session } = h.create({ sessionManager, settings: {}, systemPrompt: [] });
	session.subscribe(() => {});
	return {
		session,
		sessionManager,
		/** Emit `message_end` for `message`, let persistence settle, and return the branch's message entries. */
		async persist(message: AgentMessage) {
			session.agent.emitExternalEvent({ type: "message_end", message });
			await session.waitForIdle();
			return sessionManager.getBranch().filter(e => e.type === "message");
		},
	};
}

const user = (text: string, timestamp: number): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

it("does not duplicate a message on re-persist attempts", async () => {
	const { persist } = setup();
	const msg = user("Hello cache", 1000);
	expect(await persist(msg)).toHaveLength(1);
	expect(await persist(msg)).toHaveLength(1);
});

it("deduplicates compacted history without rescanning it on new messages", async () => {
	const { sessionManager, persist } = setup();
	const text = "root".repeat(1024);
	let reads = 0;
	const root = sessionManager.appendMessage({
		...user(text, 1000),
		get timestamp() {
			reads++;
			return 1000;
		},
	});
	const [, kept] = await persist(createAssistantMessage("warm"));
	await sessionManager.flush();
	reads = 0;
	for (let i = 0; i < 25; i++) {
		if (i % 2 === 0) sessionManager.appendCustomEntry("tool-execution-start");
		await persist(user(`result ${i}`, 2000 + i));
	}
	expect(reads).toBe(0);

	sessionManager.appendCompaction("summary", undefined, kept.id, 100);
	const after = await persist(user("after compaction", 4000));
	expect(reads).toBe(0);
	expect(after.at(-1)?.message.timestamp).toBe(4000);
	expect(await persist(user(text, 1000))).toHaveLength(after.length);

	sessionManager.branch(root);
	reads = 0;
	await persist(user("after rewind", 5000));
	expect(reads).toBeGreaterThan(0);
});

it("indexes intervening direct appends without dropping same-key content variants", async () => {
	const { sessionManager, persist } = setup(SessionManager.inMemory(h.dir.path()));
	sessionManager.appendMessage(user("root", 1));
	await persist(user("warm", 2));
	const external = user("direct append", 3);
	sessionManager.appendMessage(external);
	sessionManager.appendCustomEntry("metadata");
	expect(await persist({ ...external })).toHaveLength(3);
	expect(await persist(user("same key, different content", 3))).toHaveLength(4);
});

it("finds duplicates on a sibling branch even when the old branch was the same length", async () => {
	const { sessionManager, persist } = setup(SessionManager.inMemory(h.dir.path()));
	const root = sessionManager.appendMessage(user("root", 1));
	const sibling = user("sibling", 2);
	const siblingId = sessionManager.appendMessage(sibling);
	sessionManager.branch(root);
	const old = user("old", 3);
	await persist(old);
	expect(await persist(old)).toHaveLength(2);
	sessionManager.branch(siblingId);
	expect((await persist(sibling)).map(e => e.message.timestamp)).toEqual([1, 2]);
	expect((await persist(old)).map(e => e.message.timestamp)).toEqual([1, 2, 3]);
});

it("refreshes keys after an in-place rewrite without a leaf change", async () => {
	const { sessionManager, persist } = setup(SessionManager.inMemory(h.dir.path()));
	const original = user("edited", 1);
	sessionManager.appendMessage(original);
	expect(await persist(original)).toHaveLength(1);
	original.timestamp = 2;
	await sessionManager.rewriteEntries();
	expect(await persist(user("edited", 2))).toHaveLength(1);
});

it("reindexes a reload of the same file and leaf", async () => {
	const { sessionManager, persist } = setup();
	const original = user("on disk", 1);
	sessionManager.appendMessage(original);
	const reply = createAssistantMessage("reply");
	const leaf = sessionManager.appendMessage(reply);
	await sessionManager.flush();

	// Warm the index with a local edit that a reload discards.
	original.timestamp = 2;
	await persist(reply);
	await sessionManager.setSessionFile(sessionManager.getSessionFile()!);
	expect(sessionManager.getLeafId()).toBe(leaf);
	expect(await persist(user("on disk", 1))).toHaveLength(2);
});

it("reads only new entries when other entries land between messages", async () => {
	const { sessionManager, persist } = setup();
	const iterateBranch = spyOn(sessionManager, "iterateBranch");
	try {
		for (let i = 0; i < 25; i++) {
			sessionManager.appendCustomEntry("cache-test", { i });
			await persist(user(`Interleaved ${i}`, 3000 + i));
		}
		expect(iterateBranch).toHaveBeenCalledTimes(1);
	} finally {
		iterateBranch.mockRestore();
	}
	expect(sessionManager.getBranch().filter(e => e.type === "message")).toHaveLength(25);
});

it("does not duplicate a message another writer appended after the keys were read", async () => {
	const { session, sessionManager, persist } = setup();
	const first = user("First", 4000);
	await persist(first);

	const direct = user("Direct", 4001);
	sessionManager.appendCustomEntry("cache-test", {});
	sessionManager.appendMessage(direct);
	session.agent.emitExternalEvent({ type: "message_end", message: direct });
	await sessionManager.flush();
	for (let i = 0; i < 5; i++) await Promise.resolve();

	const entries = sessionManager.getBranch().filter(e => e.type === "message");
	expect(entries.map(entry => entry.message)).toEqual([first, direct]);
});

it("does not duplicate a message whose persisted identity was edited in place", async () => {
	const { session, sessionManager, persist } = setup();
	const message = user("Edited", 101);
	const initial = await persist(message);
	const persisted = initial.find(entry => entry.type === "message");
	if (persisted?.type !== "message") throw new Error("Missing persisted message");

	for (const [timestamp, moveLeaf] of [
		[102, true],
		[103, false],
	] as const) {
		persisted.message.timestamp = timestamp;
		sessionManager.updateEntry(persisted);
		if (moveLeaf) sessionManager.appendCustomEntry("cache-test", {});
		session.agent.emitExternalEvent({ type: "message_end", message: { ...message, timestamp } });
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) await Promise.resolve();
	}

	const entries = sessionManager.getBranch().filter(entry => entry.type === "message");
	expect(entries.map(entry => entry.message.timestamp)).toEqual([103]);
});

it("persists a mid-run turn whose key was superseded by two announced identity edits", async () => {
	const sessionManager = SessionManager.inMemory(h.dir.path());
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Missing bundled model");
	let networkAttempts = 0;
	const agent = new Agent({
		initialState: { model, systemPrompt: [], tools: [] },
		streamFn: () => {
			networkAttempts++;
			throw new Error("Unexpected provider request");
		},
	});
	const setOnTurnEnd = spyOn(agent, "setOnTurnEnd");
	try {
		const { session } = h.create({
			agent,
			sessionManager,
			settings: {
				"compaction.enabled": true,
				"compaction.midTurnEnabled": true,
				"compaction.asyncEnabled": false,
				"compaction.idleEnabled": false,
				"compaction.autoContinue": false,
				"compaction.thresholdTokens": 100,
				"compaction.keepRecentTokens": 100_000,
				"contextPromotion.enabled": false,
			},
			systemPrompt: [],
		});
		const onTurnEnd = setOnTurnEnd.mock.calls[0]?.[0];
		if (!onTurnEnd) throw new Error("Missing turn-end callback");
		session.subscribe(() => {});
		const original = { ...createAssistantMessage("Original"), timestamp: 101 };
		agent.emitExternalEvent({ type: "message_end", message: original });
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		const persisted = sessionManager.getBranch().find(entry => entry.type === "message");
		if (persisted?.type !== "message") throw new Error("Missing persisted message");
		persisted.message.timestamp = 102;
		sessionManager.updateEntry(persisted);
		agent.emitExternalEvent({
			type: "message_end",
			message: { role: "user", content: "Catch up the memo", timestamp: 201 },
		});
		await sessionManager.flush();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		persisted.message.timestamp = 103;
		sessionManager.updateEntry(persisted);
		sessionManager.appendCustomEntry("cache-test", {});
		const current = { ...createAssistantMessage("Missing turn"), timestamp: 102 };
		current.usage.input = 200_000;
		agent.replaceMessages([current]);
		await onTurnEnd(agent.state.messages, undefined, {
			message: current,
			toolResults: [],
			willContinue: true,
		});
		expect(
			sessionManager
				.getBranch()
				.filter(entry => entry.type === "message" && entry.message.role === "assistant")
				.map(entry => entry.type === "message" && entry.message.timestamp),
		).toEqual([103, 102]);
		expect(networkAttempts).toBe(0);
	} finally {
		setOnTurnEnd.mockRestore();
	}
});

it("reflects the NEW branch after a rewind (stale cache would wrongly skip)", async () => {
	const { session, sessionManager, persist } = setup();
	await persist(createAssistantMessage("Msg 1"));
	const msg2 = user("Msg 2", 1002);
	const entries = await persist(msg2);
	expect(entries).toHaveLength(2);

	expect((await session.navigateTree(entries[0].id, { summarize: false })).cancelled).toBe(false);
	await sessionManager.flush();
	const rewound = sessionManager.getBranch().filter(e => e.type === "message");
	expect(rewound.map(e => e.message.role)).toEqual(["assistant"]);

	// A cache not invalidated on rewind would remember msg2 and skip it.
	expect((await persist(msg2)).map(e => e.message.role)).toEqual(["assistant", "user"]);
});
