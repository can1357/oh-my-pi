import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import {
	type BtwHistoryRecord,
	BtwHistoryStore,
	type BtwHistoryTurn,
	getBtwCopyText,
	getBtwInject,
	getBtwRecordInject,
	resolveBtwInject,
} from "@oh-my-pi/pi-coding-agent/session/btw-history";
import { splitBtwInject } from "@oh-my-pi/pi-coding-agent/session/btw-inject";
import { acquireFileLock, withFileLock } from "@oh-my-pi/pi-utils";

const MAX_DATE = 8.64e15;
const READ_FAILURE = "Failed to read BTW history";
const CONFLICT = "BTW history conflict";

function record(id: string, overrides: Partial<BtwHistoryRecord> = {}): BtwHistoryRecord {
	return {
		id,
		question: `Question ${id}`,
		answer: `Answer ${id}`,
		status: "complete",
		createdAt: 1,
		updatedAt: 2,
		leafId: "main-leaf",
		...overrides,
	};
}

function turn(question: string, answer: string, status: BtwHistoryTurn["status"] = "complete", at = 3): BtwHistoryTurn {
	return { question, answer, status, createdAt: at, updatedAt: at + 1 };
}

describe("BtwHistoryStore", () => {
	let directory: string;
	let artifactsDir: string;
	let historyDir: string;
	const open = (scope?: string) => BtwHistoryStore.open(artifactsDir, scope);
	const reopen = async (scope?: string) => (await open(scope)).getRecords();
	const entryPath = (id: string, ext = "json") => path.join(historyDir, `entry-${id}.${ext}`);

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-btw-history-"));
		artifactsDir = path.join(directory, "session");
		historyDir = path.join(artifactsDir, "btw-history");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await fs.rm(directory, { recursive: true, force: true });
	});

	it("retains every entry after reopen, newest first, without changing the main journal", async () => {
		const journalPath = `${artifactsDir}.jsonl`;
		const journal = '{"type":"session","id":"session"}\n';
		await Bun.write(journalPath, journal);
		const store = await open();
		const first = record("first");
		const newerB = record("newer-b", { createdAt: 10, updatedAt: 11 });
		const newerA = record("newer-a", { createdAt: 10, updatedAt: 12, status: "error", error: "Connection lost" });
		for (const entry of [first, newerB, newerA]) await store.upsert(entry);
		// Thinking shows while omp runs, and is never written: older builds reject the key.
		await store.upsert({ ...newerB, thinking: "Hmm" });
		expect(store.getRecords().find(entry => entry.id === newerB.id)?.thinking).toBe("Hmm");
		await store.upsert({ ...first, answer: "Revised answer", updatedAt: 20 });
		await store.flush();
		expect(await reopen()).toEqual([newerA, newerB, { ...first, answer: "Revised answer", updatedAt: 20 }]);
		expect(await Bun.file(journalPath).text()).toBe(journal);
	});

	it("does not let a recovered view steal a live turn and preserves the owner's terminal answer", async () => {
		const writer = await open();
		const running = record("running", { status: "running", answer: "Partial answer" });
		await writer.upsert(running);
		const recovered = await open();
		const recoveredView = recovered.getRecords();
		expect(recoveredView).toEqual([{ ...running, status: "interrupted" }]);

		const followUp = turn("Continue the recovered topic", "", "running");
		// The writer holds the live turn's lease throughout; skip the backoff between lock attempts.
		const backoff = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		await expect(recovered.upsert({ ...recoveredView[0]!, followUps: [followUp] })).rejects.toThrow(
			"Failed to acquire lock",
		);
		backoff.mockRestore();
		expect(recovered.getRecords()).toBe(recoveredView);

		const complete = { ...running, status: "complete" as const, answer: "Final answer", updatedAt: 3 };
		await writer.upsert(complete);
		const reopened = await open();
		expect(reopened.getRecords()).toEqual([complete]);
		await reopened.upsert({ ...complete, followUps: [followUp] });
		const finished = {
			...complete,
			followUps: [{ ...followUp, status: "complete" as const, answer: "Next answer" }],
		};
		await reopened.upsert(finished);
		expect(await reopen()).toEqual([finished]);
	});

	it("does not lose independent entries written by stores opened before either write", async () => {
		const [left, right] = [await open(), await open()];
		const first = record("left");
		const second = record("right", { status: "cancelled", answer: "Partial cancelled answer" });
		await Promise.all([left.upsert({ ...first, status: "running" }), right.upsert({ ...second, status: "running" })]);
		await Promise.all([left.upsert(first), right.upsert(second)]);
		await Promise.all([left.flush(), right.flush()]);
		expect(await reopen()).toEqual([first, second]);
	});

	it("rejects a colliding new topic instead of replacing another store's completed turn", async () => {
		const [owner, contender] = [await open(), await open()];
		const running = record("shared", { status: "running", answer: "Owner partial" });
		await owner.upsert(running);
		const attempted = contender.upsert({ ...running, question: "Different question" });
		void attempted.catch(() => {});
		const complete = { ...running, status: "complete" as const, answer: "Owner answer" };
		await owner.upsert(complete);
		await expect(attempted).rejects.toThrow(CONFLICT);
		await expect(contender.retry({ ...running, status: "complete" })).rejects.toThrow(CONFLICT);
		await expect(contender.flush()).rejects.toThrow(CONFLICT);
		expect(contender.getRecords()).toEqual([]);
		expect(await reopen()).toEqual([complete]);
	});

	it("rejects causal follow-ups from a stale store after another store commits", async () => {
		const owner = await open();
		const original = record("topic");
		await owner.upsert(original);
		const stale = await open();
		const staleView = stale.getRecords();
		const followUp = turn("Owner follow-up", "Owner continuation");
		const committed = { ...original, followUps: [followUp] };
		await owner.upsert(committed);
		await expect(
			stale.upsert({ ...staleView[0]!, followUps: [{ ...followUp, question: "Stale follow-up" }] }),
		).rejects.toThrow(CONFLICT);
		await expect(stale.retry({ ...original, answer: "Stale terminal answer" })).rejects.toThrow(CONFLICT);
		await expect(stale.flush()).rejects.toThrow(CONFLICT);
		expect(stale.getRecords()).toBe(staleView);
		expect(await reopen()).toEqual([committed]);
	});

	it("appends to a crash-recovered record using the original raw revision after ownership releases", async () => {
		const filePath = entryPath("crashed");
		await fs.mkdir(historyDir, { recursive: true });
		const lease = await acquireFileLock(filePath);
		let recovered: BtwHistoryStore;
		try {
			await Bun.write(filePath, JSON.stringify(record("crashed", { status: "running" }), null, 2));
			recovered = await open();
			expect(recovered.getRecords()[0]?.status).toBe("interrupted");
		} finally {
			lease.release();
		}
		const continued = {
			...recovered.getRecords()[0]!,
			followUps: [turn("Resume after the crash", "Recovered continuation")],
		};
		await recovered.upsert(continued);
		expect(await reopen()).toEqual([continued]);
	});

	it("does not resurrect a deleted record from a stale store", async () => {
		const store = await open();
		const saved = record("deleted");
		await store.upsert(saved);
		const oldView = store.getRecords();
		await withFileLock(entryPath("deleted"), () => fs.rm(entryPath("deleted")));
		await expect(store.upsert({ ...saved, answer: "Resurrected" })).rejects.toThrow(CONFLICT);
		expect(store.getRecords()).toBe(oldView);
		expect(await Bun.file(entryPath("deleted")).exists()).toBe(false);
	});

	it("keeps a titled topic's heading in a sidecar so the record JSON stays readable by older builds", async () => {
		const store = await open();
		const titled = record("titled", { question: "Expanded /sitrep template", title: "/sitrep the migration" });
		await store.upsert(titled);
		const revised = { ...titled, answer: "Revised answer", updatedAt: 3 };
		await store.upsert(revised);
		const { title: _title, ...fields } = revised;
		expect(await Bun.file(entryPath("titled")).json()).toEqual(fields);
		expect(await Bun.file(entryPath("titled", "title")).text()).toBe("/sitrep the migration");
		expect(await reopen()).toEqual([revised]);
	});

	it("ignores orphaned, unreadable, and leftover title sidecars", async () => {
		await fs.mkdir(entryPath("unreadable", "title"), { recursive: true });
		await Bun.write(entryPath("unreadable"), JSON.stringify(record("unreadable")));
		await Bun.write(entryPath("orphan", "title"), "/orphan");
		await Bun.write(entryPath("reused", "title"), "/stale");
		const store = await open();
		expect(store.getRecords()).toEqual([record("unreadable")]);
		// A new topic must not inherit a vanished record's sidecar.
		await store.upsert(record("reused"));
		expect(await Bun.file(entryPath("reused", "title")).exists()).toBe(false);
		expect(await reopen()).toEqual([record("reused"), record("unreadable")]);
	});

	it("captures streaming snapshots before queued writes and keeps old views stable", async () => {
		const store = await open();
		const streaming = record("streaming", { status: "running", answer: "Captured partial" });
		const pending = store.upsert(streaming);
		expect(store.getRecords()).toEqual([]);
		streaming.answer = "Uncheckpointed text";
		streaming.status = "complete";
		await pending;
		const oldView = store.getRecords();
		expect((await reopen())[0]).toEqual({ ...streaming, answer: "Captured partial", status: "interrupted" });
		await store.upsert(streaming);
		expect(oldView[0]).toMatchObject({ answer: "Captured partial", status: "running" });
		expect(await reopen()).toEqual([streaming]);
	});

	it("keeps the committed snapshot visible while an update waits for the topic lock", async () => {
		const store = await open();
		const saved = record("topic");
		await store.upsert(saved);
		const oldView = store.getRecords();
		let writing: Promise<void> | undefined;
		await withFileLock(entryPath("topic"), async () => {
			writing = store.upsert({ ...saved, answer: "Committed later" });
			expect(store.getRecords()).toBe(oldView);
			expect(await Bun.file(entryPath("topic")).json()).toEqual(saved);
		});
		await writing;
		expect(oldView).toEqual([saved]);
		expect(store.getRecords()[0]?.answer).toBe("Committed later");
	});

	it("publishes immutable memory-only snapshots immediately", async () => {
		const store = await BtwHistoryStore.open(undefined);
		const streaming = record("memory", { status: "running", answer: "Checkpoint" });
		const writing = store.upsert(streaming);
		const oldView = store.getRecords();
		streaming.answer = "Uncheckpointed";
		expect(oldView[0]?.answer).toBe("Checkpoint");
		await writing;
		await store.upsert({ ...streaming, status: "complete" });
		expect(oldView[0]?.status).toBe("running");
		expect(store.getRecords()[0]?.answer).toBe("Uncheckpointed");
	});

	it("snapshots nested follow-ups and recovers only unfinished turns", async () => {
		const store = await open();
		const followUp = turn("Continue this topic", "Partial", "running");
		const topic = record("topic", { followUps: [followUp] });
		const writing = store.upsert(topic);
		followUp.answer = "Uncheckpointed";
		await writing;
		expect(store.getRecords()[0]?.followUps?.[0]?.answer).toBe("Partial");
		const [recovered] = await reopen();
		expect(recovered).toMatchObject({ status: "complete", answer: "Answer topic" });
		expect(recovered?.followUps).toEqual([{ ...followUp, answer: "Partial", status: "interrupted" }]);
		expect((await Bun.file(entryPath("topic")).json()).followUps[0].status).toBe("running");
		await store.upsert({ ...topic, followUps: [{ ...followUp, status: "complete" }] });
	});

	it("copies the last nonblank answer without stripping its whitespace", () => {
		const topic = record("copy", {
			answer: "  Root answer\n",
			followUps: [
				turn("Answered", "\n Follow-up answer \n"),
				turn("Unanswered", " \t\n", "cancelled", 5),
				turn("Still running", "", "running", 7),
			],
		});
		const unanswered = topic.followUps!.slice(1);
		expect(getBtwCopyText(topic)).toBe("\n Follow-up answer \n");
		expect(getBtwCopyText({ ...topic, followUps: unanswered })).toBe("  Root answer\n");
		expect(getBtwCopyText({ ...topic, answer: "\t", followUps: unanswered })).toBeUndefined();
	});

	it("surfaces malformed records without replacing any saved bytes", async () => {
		const store = await open();
		await store.upsert(record("valid", { status: "running" }));
		const validBefore = await Bun.file(entryPath("valid")).text();
		const malformed = [
			'{"id":"record",',
			JSON.stringify({ ...record("record"), injectedContext: "must not persist" }),
			JSON.stringify({ ...record("record"), status: "queued" }),
			JSON.stringify(record("record")).replace('"createdAt":1', '"createdAt":1e999'),
			JSON.stringify(record("different-id")),
		];
		for (const content of malformed) {
			await Bun.write(entryPath("record"), content);
			await expect(open()).rejects.toThrow(READ_FAILURE);
			expect(await Bun.file(entryPath("record")).text()).toBe(content);
		}
		expect(await Bun.file(entryPath("valid")).text()).toBe(validBefore);
		await store.upsert(record("valid"));
	});

	it.each([
		["root createdAt", { createdAt: MAX_DATE + 1 }],
		["root updatedAt", { updatedAt: MAX_DATE + 1 }],
		["follow-up createdAt", { followUps: [{ ...turn("Follow-up", "Answer"), createdAt: MAX_DATE + 1 }] }],
		["follow-up updatedAt", { followUps: [{ ...turn("Follow-up", "Answer"), updatedAt: MAX_DATE + 1 }] }],
	])("rejects an out-of-range %s before publishing or loading history", async (_name, overrides) => {
		const original = record("range");
		const invalid = { ...original, ...overrides };
		const store = await open();
		await store.upsert(original);
		await expect(store.upsert(invalid)).rejects.toThrow("Invalid BTW history record");
		expect(await reopen()).toEqual([original]);
		const bytes = JSON.stringify(invalid);
		await Bun.write(entryPath("range"), bytes);
		await expect(open()).rejects.toThrow("Invalid BTW history record");
		expect(await Bun.file(entryPath("range")).text()).toBe(bytes);
	});

	it("preserves the inclusive Date range boundaries across reopen", async () => {
		const saved = record("range", {
			createdAt: 0,
			updatedAt: MAX_DATE,
			followUps: [{ ...turn("Follow-up", "Answer"), createdAt: MAX_DATE, updatedAt: MAX_DATE }],
		});
		await (await open()).upsert(saved);
		expect(await reopen()).toEqual([saved]);
	});

	it("rejects traversal ids before creating files or accepting the record", async () => {
		const store = await open();
		await expect(store.upsert(record("../../outside"))).rejects.toThrow("Invalid BTW history record id");
		expect(store.getRecords()).toEqual([]);
		expect(await fs.readdir(directory)).toEqual([]);
	});

	it("keeps unsafe scope ids inside the scoped history root and isolated from main and siblings", async () => {
		// Unhashed, these would resolve to the sibling `worker` scope and outside the artifacts directory.
		const scopes = ["../sessions/worker", "../../escape", "worker"];
		const ids = ["topic-0", "topic-1", "sibling"];
		for (const [index, scope] of scopes.entries()) {
			const store = await open(scope);
			await store.upsert(record(ids[index]!));
			await store.flush();
		}
		expect(await reopen()).toEqual([]);
		for (const [index, scope] of scopes.entries()) expect(await reopen(scope)).toEqual([record(ids[index]!)]);

		const scopedRoot = path.join(historyDir, "sessions");
		const files = (await fs.readdir(directory, { recursive: true, withFileTypes: true }))
			.filter(entry => entry.isFile())
			.map(entry => path.relative(scopedRoot, path.join(entry.parentPath, entry.name)));
		// One record per scope; some platforms also retain advisory lock files.
		const records = files.filter(file => file.endsWith(".json"));
		expect(records).toHaveLength(3);
		for (const file of files) {
			expect(file.startsWith("..") || path.isAbsolute(file)).toBe(false);
			expect(file.split(path.sep)).toHaveLength(2);
		}
		expect(new Set(records.map(file => path.dirname(file))).size).toBe(3);
	});

	it("retains write failures through flush and refuses to overwrite later corruption", async () => {
		const store = await open();
		const saved = record("saved", { status: "running" });
		await store.upsert(saved);
		const filePath = entryPath("saved");
		const savedBytes = await Bun.file(filePath).text();
		await Bun.write(filePath, "broken");
		await expect(store.upsert({ ...saved, answer: "Replacement" })).rejects.toThrow(READ_FAILURE);
		await expect(store.retry({ ...saved, answer: "Replacement" })).rejects.toThrow(READ_FAILURE);
		await expect(store.flush()).rejects.toThrow(READ_FAILURE);
		await expect(store.upsert(record("later"))).rejects.toThrow(READ_FAILURE);
		expect(await Bun.file(filePath).text()).toBe("broken");
		expect(store.getRecords()).toEqual([saved]);
		expect((await fs.readdir(historyDir)).filter(name => !name.endsWith(".lock"))).toEqual(["entry-saved.json"]);
		await withFileLock(filePath, () => Bun.write(filePath, savedBytes), { retries: 1 });
		// Repairing the file does not clear the sticky failure; only an explicit retry does.
		await expect(store.flush()).rejects.toThrow(READ_FAILURE);
		const finished = { ...saved, answer: "Recovered after error", status: "complete" as const };
		await expect(store.upsert(finished)).rejects.toThrow(READ_FAILURE);
		await store.retry(finished);
		await store.flush();
		expect(store.getRecords()).toEqual([finished]);
		expect(await reopen()).toEqual([finished]);
	});

	it("retries a terminal checkpoint after repairing the filesystem without publishing a failed snapshot", async () => {
		const store = await open();
		const running = record("topic", { status: "running", answer: "Checkpointed partial" });
		await store.upsert(running);
		const oldView = store.getRecords();
		const filePath = entryPath("topic");
		const backupPath = path.join(directory, "checkpoint-backup");
		const savedBytes = await Bun.file(filePath).text();
		await fs.rename(filePath, backupPath);
		await fs.mkdir(filePath);
		const terminal = { ...running, status: "complete" as const, answer: "Retained terminal answer" };

		await expect(store.upsert(terminal)).rejects.toThrow("Expected a regular file");
		await expect(store.flush()).rejects.toThrow("Expected a regular file");
		expect(store.getRecords()).toBe(oldView);
		expect(await Bun.file(backupPath).text()).toBe(savedBytes);

		await fs.rm(filePath, { recursive: true });
		await fs.rename(backupPath, filePath);
		await expect(store.flush()).rejects.toThrow("Expected a regular file");
		await expect(store.upsert(terminal)).rejects.toThrow("Expected a regular file");

		const lease = await acquireFileLock(filePath);
		let retry: Promise<void>;
		try {
			retry = store.retry(terminal);
			expect(store.getRecords()).toBe(oldView);
			expect(await Bun.file(filePath).text()).toBe(savedBytes);
			terminal.answer = "Uncheckpointed mutation";
		} finally {
			lease.release();
		}
		await retry;
		await store.flush();
		const committed = { ...terminal, answer: "Retained terminal answer" };
		expect(store.getRecords()).toEqual([committed]);
		expect(await reopen()).toEqual([committed]);
		expect(oldView).toEqual([running]);
	});

	it("keeps a later failed retry sticky after an earlier retry succeeds", async () => {
		const store = await open();
		const saved = record("topic");
		await store.upsert(saved);
		const filePath = entryPath("topic");
		const savedBytes = await Bun.file(filePath).text();
		await Bun.write(filePath, "broken");
		await expect(store.upsert({ ...saved, answer: "Failed checkpoint" })).rejects.toThrow(READ_FAILURE);
		await Bun.write(filePath, savedBytes);
		const collisionBytes = JSON.stringify(record("collision", { answer: "Another writer's answer" }));
		await Bun.write(entryPath("collision"), collisionBytes);

		const terminal = { ...saved, answer: "Retried checkpoint" };
		const successful = store.retry(terminal);
		const failedRetry = expect(store.retry(record("collision"))).rejects.toThrow(CONFLICT);
		const failedFlush = expect(store.flush()).rejects.toThrow(CONFLICT);
		await successful;
		await failedRetry;
		await failedFlush;
		await expect(store.upsert({ ...terminal, answer: "Must remain blocked" })).rejects.toThrow(CONFLICT);
		expect(store.getRecords()).toEqual([terminal]);
		expect(await Bun.file(filePath).json()).toEqual(terminal);
		expect(await Bun.file(entryPath("collision")).text()).toBe(collisionBytes);
	});

	it("publishes private records and removes staged files after queued writes drain", async () => {
		const store = await open();
		const writes = [store.upsert(record("first")), store.upsert(record("second"))];
		await store.flush();
		await Promise.all(writes);
		expect((await fs.readdir(historyDir)).filter(name => !name.endsWith(".lock")).sort()).toEqual([
			"entry-first.json",
			"entry-second.json",
		]);
		if (process.platform !== "win32") {
			expect((await fs.stat(historyDir)).mode & 0o777).toBe(0o700);
			expect((await fs.stat(entryPath("first"))).mode & 0o777).toBe(0o600);
		}
	});
});

describe("splitBtwInject and verbatim steer resolution", () => {
	it("parses self-closing <inject/>, <inject />, and empty <inject></inject> as verbatim closed blocks", () => {
		for (const answer of [
			"<inject/>Got it, I'll add the timeout.",
			"<inject /> Got it.",
			"<inject></inject> On it.",
			"<inject>   </inject> On it.",
		]) {
			const parts = splitBtwInject(answer);
			expect(parts).toMatchObject({ closed: true, verbatim: true, before: "" });
			expect(resolveBtwInject(answer, "also add a timeout")).toEqual({
				text: "also add a timeout",
				verbatim: true,
			});
			expect(getBtwInject(answer, "also add a timeout")).toBe("also add a timeout");
		}
	});

	it("resolves getBtwRecordInject against the latest turn's question for verbatim <inject/>", () => {
		const rec = record("r1", {
			question: "don't touch foo.ts",
			answer: "<inject/>Understood, leaving foo.ts alone.",
		});
		expect(getBtwRecordInject(rec)).toBe("don't touch foo.ts");
	});

	it("flags populated <inject> matching the user's question as verbatim and distinct slices as non-verbatim", () => {
		expect(resolveBtwInject("<inject>add a timeout</inject> Done.", "add a timeout")).toEqual({
			text: "add a timeout",
			verbatim: true,
		});
		expect(resolveBtwInject("<inject>Add a timeout.</inject> Because X.", "why X? also add a timeout")).toEqual({
			text: "Add a timeout.",
			verbatim: false,
		});
	});

	it("picks whichever closed form (<inject/> vs <inject>...</inject>) appears last", () => {
		expect(splitBtwInject("Mentioned <inject>old</inject> then <inject/>Final.")).toMatchObject({
			closed: true,
			verbatim: true,
			after: "Final.",
		});
		expect(splitBtwInject("Mentioned <inject/> then <inject>Only this</inject> Done.")).toMatchObject({
			closed: true,
			verbatim: false,
			inject: "Only this",
			after: " Done.",
		});
	});
});
