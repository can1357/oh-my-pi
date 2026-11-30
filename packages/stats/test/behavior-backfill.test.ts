import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getFileOffset, getFrustrationOverall, initDb } from "@oh-my-pi/omp-stats/db";
import { getFrustrationDashboardStats } from "@oh-my-pi/omp-stats/frustration";
import { getAgentDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-behavior-backfill-");

/** A yelled user prompt and its reply; `agentSteer` adds an agent-attributed steer with the same prose. */
async function writeSessionFile(agentSteer = false): Promise<string> {
	const sessionFile = path.join(getAgentDir(), "sessions", "--tmp--behavior-backfill", "session.jsonl");
	const timestamp = new Date().toISOString();
	const prompt = (id: string, extra: Record<string, unknown>) => ({
		type: "message",
		id,
		parentId: id === "user-1" ? null : "user-1",
		timestamp,
		message: { role: "user", content: "PLEASE FIX THIS NOW", ...extra },
	});
	const entries = [
		prompt("user-1", { attribution: "user" }),
		...(agentSteer ? [prompt("agent-1", { attribution: "agent", steering: true })] : []),
		{
			type: "message",
			id: "assistant-1",
			parentId: "user-1",
			timestamp,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				api: "openai-responses",
				provider: "openai",
				model: "gpt-5.4",
				usage: {
					input: 1,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
				duration: 10,
				ttft: 5,
			},
		},
	];
	await Bun.write(sessionFile, `${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return sessionFile;
}

/** Run `edit` on the closed database file. */
function editDb(edit: (database: Database) => void): void {
	closeDb();
	const database = new Database(getStatsDbPath());
	edit(database);
	database.close();
}

const setMeta = (database: Database, key: string, value: string) =>
	database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);

describe("behavior backfill", () => {
	it("retries when a failed compiled sync left old backfill sentinels behind", async () => {
		const sessionFile = await writeSessionFile();
		await initDb();
		const stats = await fs.stat(sessionFile);
		editDb(database => {
			setMeta(database, "user_messages_v10", "1778589361860");
			database
				.prepare("INSERT OR REPLACE INTO file_offsets (session_file, offset, last_modified) VALUES (?, ?, ?)")
				.run(sessionFile, stats.size, stats.mtimeMs);
		});

		expect((await syncAllSessions()).files).toBe(1);
		expect(getFrustrationOverall(null)).toMatchObject({ messages: 1, annoyed: 1 });
	});

	it("drops historical agent-attributed rows and preserves user verdicts after a one-time reparse", async () => {
		const sessionFile = await writeSessionFile(true);
		await syncAllSessions({ workers: 1 });
		editDb(database =>
			database.exec(`
				INSERT INTO user_messages (
					session_file, entry_id, folder, timestamp, model, provider, chars, words,
					yelling, profanity, anguish, negation, repetition, blame, prose, prose_hash
				)
				SELECT session_file, 'agent-1', folder, timestamp, model, provider, chars, words,
					yelling, profanity, anguish, negation, repetition, blame, prose, prose_hash
				FROM user_messages WHERE entry_id = 'user-1';
				INSERT INTO frustration_verdicts (prose_hash, p_annoyed, p_angry, target, judge, judged_at)
				SELECT prose_hash, 1, 1, 'assistant', 'test/judge', 1 FROM user_messages WHERE entry_id = 'user-1';
				DELETE FROM meta WHERE key = 'user_messages_v10';
			`),
		);

		await initDb();
		expect(getFrustrationOverall(null).messages).toBe(0);
		expect(getFileOffset(sessionFile)).toBeNull();

		await syncAllSessions({ workers: 1 });
		const counts = { messages: 1, annoyed: 1, atAssistant: 1, angry: 1 };
		const { overall, byModel } = await getFrustrationDashboardStats("all");
		expect(overall).toMatchObject({ ...counts, judged: 1 });
		expect(byModel).toEqual([expect.objectContaining(counts)]);
		closeDb();

		await initDb();
		expect(getFrustrationOverall(null).messages).toBe(1);
		expect(getFileOffset(sessionFile)).not.toBeNull();
	});

	it("does not re-wipe existing progress when the backfill sentinel is already pending", async () => {
		const sessionFile = await writeSessionFile();
		await syncAllSessions();
		editDb(database => setMeta(database, "user_messages_v10", "pending"));

		await initDb();
		expect(getFrustrationOverall(null).messages).toBe(1);
		expect(getFileOffset(sessionFile)).not.toBeNull();
	});

	it("marks full-session backfills complete after a successful sync", async () => {
		await writeSessionFile();
		await syncAllSessions({ workers: 1 });
		const rows = (await initDb())
			.query<{ key: string; value: string }, []>(
				"SELECT key, value FROM meta WHERE key IN ('user_messages_v10', 'tool_calls_v3', 'premium_requests_priority_v2') ORDER BY key",
			)
			.all();
		expect(rows).toEqual([
			{ key: "premium_requests_priority_v2", value: "complete" },
			{ key: "tool_calls_v3", value: "complete" },
			{ key: "user_messages_v10", value: "complete" },
		]);
	});
});
