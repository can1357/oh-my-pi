import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { sessionConversationPaths } from "@oh-my-pi/pi-coding-agent/session/conversation-tree";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTopics } from "@oh-my-pi/pi-coding-agent/session/session-topics";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "../helpers/agent-session-setup";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

let clock = 1;

/** Sends `count` prompts numbered on from `from`, each with a reply; returns the prompts' entry ids. */
function chat(manager: SessionManager, from: number, count: number): string[] {
	const ids: string[] = [];
	for (let i = from; i < from + count; i++) {
		ids.push(
			manager.appendMessage({ role: "user", content: `prompt ${i}`, attribution: "user", timestamp: clock++ }),
		);
		manager.appendMessage({ ...createAssistantMessage(`reply ${i}`), timestamp: clock++ });
	}
	return ids;
}

type Reply = string | undefined | (() => Promise<string | undefined>);

/** Topics over `manager` whose model gives `replies` in turn; `inputs` are the requests it got. */
function topicsOver(manager: SessionManager, replies: Reply[], redact = (text: string) => text, settled = () => true) {
	const inputs: string[] = [];
	const topics = new SessionTopics({
		sessionManager: () => manager,
		settled,
		generate: async input => {
			inputs.push(input);
			if (inputs.length > replies.length) throw new Error("Unexpected topic request");
			const reply = replies[inputs.length - 1];
			return typeof reply === "function" ? reply() : reply;
		},
		redact,
	});
	cleanups.push(() => topics.dispose());
	return { topics, inputs };
}

/** Topic of each prompt on the active branch, `-` for one without. */
function shown(manager: SessionManager, topics: SessionTopics): string[] {
	const names = topics.names();
	return manager
		.getBranch()
		.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? [names.of(entry.message) ?? "-"] : [],
		);
}

const run = (count: number, name: string): string[] => Array.from({ length: count }, () => name);

const topicEntries = (manager: SessionManager) => manager.getEntries().filter(entry => entry.type === "topics");

async function onDisk(): Promise<{ manager: SessionManager; dir: string }> {
	const temp = TempDir.createSync("@omp-session-topics-");
	cleanups.push(() => temp.remove());
	const manager = SessionManager.create(temp.path(), path.join(temp.path(), "sessions"));
	cleanups.push(() => manager.close());
	return { manager, dir: temp.path() };
}

describe("session topics", () => {
	it("groups a chat once it has enough prompts, and only while a host wants topics", async () => {
		const manager = SessionManager.inMemory();
		const { topics, inputs } = topicsOver(manager, ["1-5 Login page\n6-8 Slow uploads"]);
		chat(manager, 1, 7);
		topics.setWanted(true);
		await topics.update();
		expect(inputs).toHaveLength(0);

		topics.setWanted(false);
		chat(manager, 8, 1);
		await topics.update();
		expect(inputs).toHaveLength(0);

		topics.setWanted(true);
		await topics.update();
		expect(shown(manager, topics)).toEqual([...run(5, "Login page"), ...run(3, "Slow uploads")]);
	});

	it("sends a short prompt with the end of the reply before it, and cuts a long one", async () => {
		const manager = SessionManager.inMemory();
		const { topics, inputs } = topicsOver(manager, ["1-9 Everything"]);
		chat(manager, 1, 7);
		manager.appendMessage(createAssistantMessage(`${"x".repeat(400)}ship it?`));
		manager.appendMessage({ role: "user", content: "yes", attribution: "user", timestamp: clock++ });
		manager.appendMessage({ role: "user", content: "y".repeat(900), attribution: "user", timestamp: clock++ });
		// Agent-attributed input is no prompt the user would look for.
		manager.appendMessage({ role: "user", content: "hidden nudge", synthetic: true, timestamp: clock++ });
		topics.setWanted(true);
		await topics.update();

		expect(inputs[0]).toContain(`${"x".repeat(252)}ship it?`);
		expect(inputs[0]).not.toContain("x".repeat(253));
		expect(inputs[0]).toMatch(/\[9\] y{500}\n/);
		expect(inputs[0]).not.toContain("hidden nudge");
	});

	it("sends no part of a secret that lies across the cut", async () => {
		const manager = SessionManager.inMemory();
		const { topics, inputs } = topicsOver(manager, ["1-8 Everything"], text =>
			text.replaceAll("hunter2", "[secret]"),
		);
		chat(manager, 1, 7);
		manager.appendMessage({
			role: "user",
			content: `${"x".repeat(496)}hunter2`,
			attribution: "user",
			timestamp: clock++,
		});
		topics.setWanted(true);
		await topics.update();
		expect(inputs[0]).toContain(`${"x".repeat(496)}[sec\n`);
		expect(inputs[0]).not.toContain("hunt");
	});

	it("sends and saves no part of a secret longer than any text it reads", async () => {
		const manager = SessionManager.inMemory();
		const secret = Array.from({ length: 1500 }, (_, i) => `k${i}-`).join("");
		const { topics, inputs } = topicsOver(manager, [`1-9 ${secret}`], text => text.replaceAll(secret, "[secret]"));
		chat(manager, 1, 7);
		const ask = (content: string) =>
			manager.appendMessage({ role: "user", content, attribution: "user", timestamp: clock++ });
		ask(`use KEY=${secret} to deploy ${"x".repeat(200)}`);
		manager.appendMessage(createAssistantMessage(`the key is ${secret}`));
		ask("ok");
		topics.setWanted(true);
		await topics.update();

		expect(inputs[0]).toContain("use KEY=[secret] to deploy");
		expect(inputs[0]).toContain("the key is [secret]");
		expect(inputs[0]).not.toMatch(/k\d+-/);
		expect(shown(manager, topics)).toEqual(run(9, "[secret]"));
	});

	it("keeps older topics as they are while the chat grows", async () => {
		const manager = SessionManager.inMemory();
		const { topics, inputs } = topicsOver(manager, [
			"1-3 Alpha\n4-6 Beta\n7-8 Gamma",
			// Sent: Beta and Gamma (prompts 4 to 8) and the new 9 to 16.
			"1-6 Beta\n7-13 Alpha",
		]);
		chat(manager, 1, 8);
		topics.setWanted(true);
		await topics.update();
		chat(manager, 9, 8);
		await topics.update();

		expect(inputs[1]).toMatch(/^Alpha$/m);
		expect(inputs[1]).toContain("1-3 Beta\n4-5 Gamma\n");
		expect(inputs[1]).toContain("[1] prompt 4\n");
		expect(inputs[1]).not.toContain("prompt 3\n");
		expect(shown(manager, topics)).toEqual([...run(3, "Alpha"), ...run(6, "Beta"), ...run(7, "Alpha")]);
	});

	it("bounds a request when the last topic is long, and keeps that topic's start and name", async () => {
		const manager = SessionManager.inMemory();
		const { topics, inputs } = topicsOver(manager, ["1-50 Alpha", "1-34 Renamed\n35-40 Beta"]);
		chat(manager, 1, 50);
		topics.setWanted(true);
		await topics.update();
		chat(manager, 51, 8);
		await topics.update();

		expect(inputs[1].match(/^\[\d+\]/gm)).toHaveLength(40);
		expect(shown(manager, topics)).toEqual([...run(52, "Alpha"), ...run(6, "Beta")]);
	});

	it("groups a long chat without topics in several requests, one at a time", async () => {
		const manager = SessionManager.inMemory();
		let running = 0;
		let most = 0;
		const reply = (text: string) => async () => {
			most = Math.max(most, ++running);
			await Promise.resolve();
			running--;
			return text;
		};
		const { topics, inputs } = topicsOver(manager, [
			reply("1-40 Alpha\n41-60 Beta"),
			reply("1-20 Beta\n21-80 Gamma"),
			reply("1-32 Gamma\n33-40 Delta"),
		]);
		chat(manager, 1, 128);
		topics.setWanted(true);
		await topics.update();

		expect(inputs).toHaveLength(3);
		expect(most).toBe(1);
		expect(shown(manager, topics)).toEqual([
			...run(40, "Alpha"),
			...run(20, "Beta"),
			...run(60, "Gamma"),
			...run(8, "Delta"),
		]);
	});

	it("sends no further request of a long chat while a turn runs", async () => {
		const manager = SessionManager.inMemory();
		let settled = true;
		const { topics, inputs } = topicsOver(
			manager,
			[
				async () => {
					settled = false;
					return "1-60 Alpha";
				},
				"1-32 Alpha\n33-40 Beta",
			],
			undefined,
			() => settled,
		);
		chat(manager, 1, 68);
		topics.setWanted(true);
		await topics.update();
		expect(inputs).toHaveLength(1);
		expect(shown(manager, topics)).toEqual([...run(60, "Alpha"), ...run(8, "-")]);

		settled = true;
		await topics.update();
		expect(shown(manager, topics)).toEqual([...run(60, "Alpha"), ...run(8, "Beta")]);
	});

	it.each([
		["a gap", "1-3 Alpha\n5-13 Beta"],
		["an overlap", "1-5 Alpha\n5-13 Beta"],
		["prompts left out", "1-5 Alpha\n6-12 Beta"],
		["prompts that do not exist", "1-5 Alpha\n6-14 Beta"],
		["a section that ends before it starts", "1-5 Alpha\n6-4 Beta\n5-13 Gamma"],
		["no sections", "Here are your topics."],
		["no reply", undefined],
	])("keeps the topics it has after %s, and tries again later", async (_what, bad) => {
		const manager = SessionManager.inMemory();
		const { topics, inputs } = topicsOver(manager, ["1-3 Alpha\n4-6 Beta\n7-8 Gamma", bad, "1-3 Beta\n4-21 Gamma"]);
		chat(manager, 1, 8);
		topics.setWanted(true);
		await topics.update();
		chat(manager, 9, 8);
		await topics.update();
		const before = [...run(3, "Alpha"), ...run(3, "Beta"), ...run(2, "Gamma")];
		expect(shown(manager, topics)).toEqual([...before, ...run(8, "-")]);
		expect(topicEntries(manager)).toHaveLength(1);

		// Not on every turn from here on.
		chat(manager, 17, 1);
		await topics.update();
		expect(inputs).toHaveLength(2);

		chat(manager, 18, 7);
		await topics.update();
		expect(shown(manager, topics)).toEqual([...run(3, "Alpha"), ...run(3, "Beta"), ...run(18, "Gamma")]);
	});

	it("keeps the topics of the prompts a rewind leaves, and groups the new branch on its own", async () => {
		const manager = SessionManager.inMemory();
		const { topics } = topicsOver(manager, ["1-4 Alpha\n5-8 Beta", "1-4 Alpha\n5-14 Gamma"]);
		const first = chat(manager, 1, 8);
		topics.setWanted(true);
		await topics.update();
		const oldLeaf = manager.getLeafId()!;

		manager.branch(first[5]);
		expect(shown(manager, topics)).toEqual([...run(4, "Alpha"), ...run(2, "Beta")]);
		chat(manager, 100, 8);
		await topics.update();
		const rewound = [...run(4, "Alpha"), ...run(10, "Gamma")];
		expect(shown(manager, topics)).toEqual(rewound);

		// The new branch's entries say all of it: a fresh reader has no memory of the abandoned one.
		expect(shown(manager, topicsOver(manager, []).topics)).toEqual(rewound);
		manager.branch(oldLeaf);
		expect(shown(manager, topicsOver(manager, []).topics)).toEqual([...run(4, "Alpha"), ...run(4, "Beta")]);
	});

	it("keeps the topics of a rewound chat after a resume without saving them again", async () => {
		const { manager } = await onDisk();
		const { topics, inputs } = topicsOver(manager, ["1-4 Alpha\n5-8 Beta"]);
		const ids = chat(manager, 1, 8);
		topics.setWanted(true);
		await topics.update();

		// Prompt 8 is edited: its entry and everything after it leave the branch.
		manager.branch(manager.getEntry(ids[7])!.parentId!);
		chat(manager, 100, 1);
		await topics.update();
		const kept = [...run(4, "Alpha"), ...run(3, "Beta"), "-"];
		expect(shown(manager, topics)).toEqual(kept);
		expect(topicEntries(manager)).toHaveLength(1);
		expect(inputs).toHaveLength(1);

		await manager.flush();
		const resumed = await SessionManager.open(manager.getSessionFile()!);
		cleanups.push(() => resumed.close());
		const after = topicsOver(resumed, []);
		after.topics.setWanted(true);
		await after.topics.update();
		expect(shown(resumed, after.topics)).toEqual(kept);
	});

	it("moves neither the leaf nor the branch, turns ahead or tree", async () => {
		const manager = SessionManager.inMemory();
		const ids = chat(manager, 1, 12);
		manager.branch(manager.getEntry(ids[10])!.parentId!);
		const where = () => ({
			leaf: manager.getLeafId(),
			position: manager.getTreePosition(),
			paths: sessionConversationPaths(manager.getTree(), manager.getLeafId()).map(path => path.key),
		});
		const before = where();
		expect(before.position).toEqual({ ahead: 2 });

		const { topics } = topicsOver(manager, [
			async () => {
				journalCompletion(manager, { purpose: "topics", under: ids[0] })?.(createAssistantMessage("1-10 Alpha"));
				return "1-10 Alpha";
			},
		]);
		topics.setWanted(true);
		await topics.update();
		expect(
			manager
				.getEntries()
				.slice(-2)
				.map(entry => entry.type),
		).toEqual(["model_usage", "topics"]);
		expect(where()).toEqual(before);

		// A prompt sent from there does make a second branch.
		chat(manager, 100, 1);
		expect(manager.getTreePosition()).toEqual({ branch: { index: 2, count: 2 }, ahead: 0 });
	});

	it("tells prompts of one time apart, and names none of them by the time alone", async () => {
		const manager = SessionManager.inMemory();
		const sent = Array.from({ length: 8 }, (_, i) => ({
			role: "user" as const,
			content: `prompt ${i}`,
			timestamp: i === 4 ? 3 : i,
		}));
		for (const message of sent) manager.appendMessage(message);
		const { topics } = topicsOver(manager, ["1-4 Alpha\n5-8 Beta"]);
		topics.setWanted(true);
		await topics.update();

		const names = topics.names();
		expect(shown(manager, topics)).toEqual([...run(4, "Alpha"), ...run(4, "Beta")]);
		expect(names.of({ ...sent[3] })).toBeUndefined();
		expect(names.of({ ...sent[2] })).toBe("Alpha");
	});

	it("reads no topics from what an extension saves, whatever it calls it", async () => {
		const manager = SessionManager.inMemory();
		const ids = chat(manager, 1, 4);
		// Also the form a prerelease saved topics in.
		manager.appendCustomEntry("topics", { topics: [{ start: ids[0], name: "Alpha" }], through: ids[3] });
		manager.appendCustomEntry("topics", { topics: [{ startId: ids[0], name: "Alpha" }] });
		expect(shown(manager, topicsOver(manager, []).topics)).toEqual(run(4, "-"));
	});

	it("drops a reply for prompts that a rewind took away while it was on its way", async () => {
		const manager = SessionManager.inMemory();
		const pending = Promise.withResolvers<string>();
		const { topics } = topicsOver(manager, [() => pending.promise]);
		const ids = chat(manager, 1, 8);
		topics.setWanted(true);
		manager.branch(ids[3]);
		pending.resolve("1-8 Alpha");
		await topics.update();

		expect(topicEntries(manager)).toHaveLength(0);
		expect(shown(manager, topics)).toEqual(run(4, "-"));
	});

	it("groups the prompts that took the place of ones a rewind took away, also when that request failed", async () => {
		const manager = SessionManager.inMemory();
		const pending = Promise.withResolvers<string | undefined>();
		const { topics } = topicsOver(manager, [() => pending.promise, "1-8 Beta"]);
		const ids = chat(manager, 1, 8);
		topics.setWanted(true);
		manager.branch(ids[0]);
		chat(manager, 100, 7);
		pending.resolve(undefined);
		await topics.update();

		expect(shown(manager, topics)).toEqual(run(8, "Beta"));
	});

	it("restores topics on resume, on a fork and after a compaction without a request", async () => {
		const { manager } = await onDisk();
		const { topics } = topicsOver(manager, ["1-4 Alpha\n5-8 Beta"]);
		const ids = chat(manager, 1, 8);
		topics.setWanted(true);
		await topics.update();
		manager.appendCompaction("summary", undefined, ids[7], 100);
		await manager.flush();

		const expected = [...run(4, "Alpha"), ...run(4, "Beta")];
		const resumed = await SessionManager.open(manager.getSessionFile()!);
		cleanups.push(() => resumed.close());
		const after = topicsOver(resumed, []);
		after.topics.setWanted(true);
		await after.topics.update();
		expect(after.inputs).toHaveLength(0);
		expect(shown(resumed, after.topics)).toEqual(expected);

		resumed.createBranchedSession(resumed.getLeafId()!);
		expect(shown(resumed, topicsOver(resumed, []).topics)).toEqual(expected);
	});

	it("saves a grouping as one appended line that readers without topics skip", async () => {
		const { manager } = await onDisk();
		chat(manager, 1, 8);
		await manager.flush();
		const file = manager.getSessionFile()!;
		const before = await fs.readFile(file, "utf8");
		const context = manager.buildSessionContext().messages;

		const { topics } = topicsOver(manager, ["1-8 Alpha"]);
		topics.setWanted(true);
		await topics.update();
		await manager.flush();

		const after = await fs.readFile(file, "utf8");
		expect(after.startsWith(before)).toBe(true);
		const added = after.slice(before.length).trimEnd().split("\n");
		expect(added).toHaveLength(1);
		// Readers that do not know the type go on from the leaf it names.
		expect(JSON.parse(added[0])).toMatchObject({ type: "topics", activeLeafId: manager.getLeafId() });
		expect(manager.buildSessionContext().messages).toEqual(context);
	});

	it("ignores a malformed topics entry", () => {
		const manager = SessionManager.inMemory();
		const ids = chat(manager, 1, 4);
		manager.appendTopics([{ startId: ids[0], name: "Alpha" }], ids[3]);
		chat(manager, 5, 1);
		const last = manager.getLeafId();
		const base = {
			type: "topics" as const,
			parentId: last,
			timestamp: new Date(0).toISOString(),
			activeLeafId: last,
		};
		const malformed: unknown[] = [undefined, null, [], [null], [{ startId: 3 }], [{ startId: ids[2], name: 1 }]];
		for (const [i, topics] of malformed.entries()) {
			manager.ingestReplicatedEntry({ ...base, id: `bad-${i}`, topics } as SessionEntry);
		}
		expect(shown(manager, topicsOver(manager, []).topics)).toEqual([...run(4, "Alpha"), "-"]);
	});
});
