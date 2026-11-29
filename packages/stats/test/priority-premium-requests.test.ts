import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getRecentRequests } from "@oh-my-pi/omp-stats/db";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-priority-");

/** A session file headed by a session entry holding `entries`. */
async function writeSession(name: string, entries: Record<string, unknown>[]): Promise<string> {
	const filePath = path.join(getSessionsDir(), "--tmp--proj", name);
	const header = { type: "session", version: 1, id: name, timestamp: new Date().toISOString(), cwd: "/tmp/proj" };
	await Bun.write(filePath, `${[header, ...entries].map(line => JSON.stringify(line)).join("\n")}\n`);
	return filePath;
}

const tierChange = (id: string, serviceTier: string | null) => ({
	type: "service_tier_change",
	id,
	timestamp: new Date().toISOString(),
	serviceTier,
});

function assistantEntry(
	id: string,
	provider: string,
	opts: { api?: string; premiumRequests?: number; serviceTier?: string } = {},
): Record<string, unknown> {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: opts.api ?? "openai-responses",
			provider,
			model: "gpt-5.4",
			stopReason: "stop",
			timestamp: Date.now(),
			serviceTier: opts.serviceTier,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				premiumRequests: opts.premiumRequests,
			},
		},
	};
}

const PRIORITY_OPENAI = [tierChange("stc", "priority"), assistantEntry("c1", "openai")];

describe("priority service-tier premium-request backfill", () => {
	it("derives premium_requests from service_tier_change entries for providers that honor priority", async () => {
		await writeSession("01.jsonl", [
			tierChange("stc1", "priority"),
			assistantEntry("a1", "openai"),
			assistantEntry("a2", "openai-codex"),
			// Direct Anthropic always records api "anthropic-messages": the service-tier family is classified by api,
			// not provider (Bedrock/Vertex Claude belong to the anthropic knob too).
			assistantEntry("a3", "anthropic", { api: "anthropic-messages" }),
			tierChange("stc2", null),
			assistantEntry("a4", "openai"),
		]);
		await syncAllSessions();

		expect(getOverallStats()).toMatchObject({ totalRequests: 4, totalPremiumRequests: 3 });
	});

	it.each([
		// No `service_tier_change` and no discovery metadata: the message's own served tier is proof the tier
		// reached the wire, so the Codex advertised-tier gate must not zero it out.
		[
			"counts a Codex ultrafast turn from the served tier recorded on the message",
			[assistantEntry("d1", "openai-codex", { api: "openai-codex-responses", serviceTier: "ultrafast" })],
			1,
		],
		[
			"preserves an existing non-zero premiumRequests value (Copilot multiplier) even under priority tier",
			[tierChange("stc", "priority"), assistantEntry("b1", "github-copilot", { premiumRequests: 0.33 })],
			0.33,
		],
	])("%s", async (_, entries, premium) => {
		await writeSession("02.jsonl", entries);
		await syncAllSessions();
		expect(getRecentRequests(1)[0]?.usage.premiumRequests).toBeCloseTo(premium, 6);
	});

	it("re-derives premium_requests on re-sync via UPSERT for sessions ingested before the fix", async () => {
		// An older release ingested a priority OpenAI request with `premium_requests = 0` and a `file_offsets` row
		// saying "fully ingested". Without the backfill sentinel, `initDb` wipes `file_offsets` and the re-parse
		// derives the priority count from the recorded `service_tier_change`, upserting the row.
		const sessionFile = await writeSession("03.jsonl", PRIORITY_OPENAI);
		await syncAllSessions();
		closeDb();

		const sessionStats = await fs.stat(sessionFile);
		const raw = new Database(getStatsDbPath());
		raw.exec("DELETE FROM messages");
		raw.exec("DELETE FROM file_offsets");
		raw.exec("DELETE FROM meta WHERE key = 'premium_requests_priority_v2'");
		raw.prepare(
			`INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
				cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total
			) VALUES (?, 'c1', '/tmp/proj', 'gpt-5.4', 'openai', 'openai-responses', ?, 1000, 100, 'stop',
				10, 5, 0, 0, 15, 0, 0, 0, 0, 0, 0)`,
		).run(sessionFile, Date.now());
		raw.prepare("INSERT INTO file_offsets (session_file, offset, last_modified) VALUES (?, ?, ?)").run(
			sessionFile,
			sessionStats.size,
			sessionStats.mtimeMs,
		);
		raw.close();

		await syncAllSessions();
		expect(getRecentRequests(1)[0]).toMatchObject({ entryId: "c1", usage: { premiumRequests: 1 } });
	});

	it("carries the active service tier across incremental parseSessionFile calls", async () => {
		// A reply lands after `fromOffset` advanced past the tier-change entry: the parser must replay the prefix.
		const sessionFile = await writeSession("04.jsonl", PRIORITY_OPENAI);
		const bytes = await fs.readFile(sessionFile);
		const tierLineEnd = bytes.indexOf(0x0a, bytes.indexOf(Buffer.from("service_tier_change"))) + 1;
		expect(tierLineEnd).toBeGreaterThan(0);

		const { stats } = await parseSessionFile(sessionFile, tierLineEnd);
		expect(stats.map(s => [s.entryId, s.usage.premiumRequests])).toEqual([["c1", 1]]);
	});
});
