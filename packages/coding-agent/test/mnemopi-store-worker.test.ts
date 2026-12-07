import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { MnemopiStoreWorker } from "../src/mnemopi/store-client";

it("retains and recalls on SQLite while the host timer can release a competing write lock", async () => {
	using dir = TempDir.createSync("mnemopi-store-worker-");
	const store = new MnemopiStoreWorker();
	const bank = "project";
	const dbPath = dir.join("memory.db");
	const content = "The deployment runbook lives in the ops wiki";
	try {
		await store.open([
			{ bank, dbPath, sessionId: bank, channelId: bank, embeddings: false, llm: false },
			{ bank: "global", dbPath: ":memory:", embeddings: false, llm: false },
		]);
		using lock = new Database(dbPath);
		lock.exec("BEGIN IMMEDIATE");
		// Submit the write with the lock already held. A same-thread SQLite write would
		// exhaust busy_timeout before this timer could run, regardless of host speed.
		const write = store.remember(bank, content, {
			extract: false,
			source: "coding-agent-transcript",
			metadata: { source_id: "transcript:2", session_id: "transcript", retained_through_user_turn: 2 },
		});
		const timer = Promise.withResolvers<void>();
		setTimeout(timer.resolve, 0);
		const [id] = await Promise.all([write, timer.promise.then(() => lock.exec("ROLLBACK"))]);
		expect(await store.recall(bank, "deployment runbook", 5)).toEqual(
			expect.arrayContaining([expect.objectContaining({ id, content })]),
		);
		expect(await store.retentionCursor(bank, "transcript")).toBe(2);
		await store.remember(bank, "[role: user]\r\none\r\n[role: user]\r\ntwo\r\n[role: user]\r\nthree", {
			extract: false,
			source: "coding-agent-transcript",
			metadata: { source_id: "transcript-1700000000000", session_id: "transcript" },
		});
		expect(await store.retentionCursor(bank, "transcript")).toBe(3);
		expect(await store.retentionCursor(bank, "other")).toBe(0);
		expect(await store.hasMemories(["global", bank], ["missing", id])).toEqual([id]);
		expect(await store.getMemories(["global", bank], ["missing", id])).toEqual([
			null,
			expect.objectContaining({ bank, store: "working", row: expect.objectContaining({ id, content }) }),
		]);
	} finally {
		await store.close();
	}
});

it("calls host embedding permissions and providers, falls back on a recall deadline, and rejects on close", async () => {
	const store = new MnemopiStoreWorker();
	const bank = "project";
	const deadline = new AbortController();
	const queryStarted = Promise.withResolvers<void>();
	const nextQueryStarted = Promise.withResolvers<void>();
	const releaseProvider = Promise.withResolvers<void>();
	const permissionUrls: string[] = [];
	try {
		await store.open([
			{
				bank,
				dbPath: ":memory:",
				channelId: bank,
				llm: false,
				embeddings: {
					model: "store-worker-test",
					queryPrefix: "query:",
					allowRemote(url) {
						permissionUrls.push(url);
						return true;
					},
					provider: {
						async *embed(texts) {
							if (texts.includes("query:saffron")) {
								queryStarted.resolve();
								await releaseProvider.promise;
							}
							if (texts.includes("query:runbook")) {
								nextQueryStarted.resolve();
								await releaseProvider.promise;
							}
							for (const _text of texts) yield [Array<number>(384).fill(0.1)];
						},
					},
				},
			},
		]);
		const id = await store.remember(bank, "The saffron runbook is in the wiki", { extract: false });
		const recall = store.recall(bank, "saffron", 5, deadline.signal);
		await withTimeout(queryStarted.promise, 1_000, "Store did not invoke the host provider");
		deadline.abort();
		expect(await recall).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
		expect(permissionUrls).toContain("");

		const pendingRecall = store.recall(bank, "runbook", 5);
		await withTimeout(nextQueryStarted.promise, 1_000, "Normal recall did not wait for the host provider");
		const rejected = pendingRecall.then(
			() => null,
			(error: unknown) => error,
		);
		await store.close();
		expect(await rejected).toMatchObject({ message: expect.stringContaining("closed") });
	} finally {
		releaseProvider.resolve();
		await store.close();
	}
});
