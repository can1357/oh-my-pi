import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { closeDb, getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { handleApi } from "@oh-my-pi/omp-stats/server";
import { buildSessionTrace } from "@oh-my-pi/omp-stats/trace";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-replaced-draft-");

const T = 1_700_000_000_000;
const iso = (ms: number) => new Date(ms).toISOString();

function reply(at: number, text: string, cost: number) {
	return {
		role: "assistant",
		model: "m-1",
		provider: "p",
		api: "openai-completions",
		timestamp: at,
		duration: 500,
		stopReason: "stop",
		content: [{ type: "text", text }],
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
		},
	};
}

/** One turn `advisor.syncEnd` rewrote: the user's prompt, the replaced draft, the advisor's note, the rewrite. */
const ENTRIES = [
	{ type: "session", version: 3, id: "s", timestamp: iso(T), cwd: "/tmp/proj" },
	{
		type: "message",
		id: "u1",
		parentId: null,
		timestamp: iso(T + 1000),
		message: { role: "user", content: [{ type: "text", text: "question" }], timestamp: T + 1000 },
	},
	{
		type: "replaced_draft",
		id: "d1",
		parentId: "u1",
		timestamp: iso(T + 2000),
		message: reply(T + 2000, "draft", 0.25),
	},
	{
		type: "custom_message",
		id: "n1",
		parentId: "d1",
		timestamp: iso(T + 3000),
		customType: "advisor",
		content: "the draft misses the edge case",
		display: true,
	},
	{ type: "message", id: "a1", parentId: "n1", timestamp: iso(T + 4000), message: reply(T + 4000, "rewrite", 0.5) },
];

async function writeSession(): Promise<string> {
	const file = path.join(getSessionsDir(), "--tmp--replaced-draft", "1700000000000_draft.jsonl");
	await Bun.write(file, ENTRIES.map(entry => `${JSON.stringify(entry)}\n`).join(""));
	return file;
}

describe("replaced drafts in omp stats", () => {
	it("counts the draft's request and spend beside the rewrite, and opens it in the detail endpoint", async () => {
		const file = await writeSession();
		const parsed = await parseSessionFile(file);
		expect(parsed.stats.map(row => row.entryId)).toEqual(["d1", "a1"]);
		expect(parsed.stats.reduce((sum, row) => sum + (row.usage.cost?.total ?? 0), 0)).toBe(0.75);
		// The rewrite is the reply the user got.
		expect(parsed.userLinks.map(link => link.entryId)).toEqual(["u1"]);

		await initDb();
		try {
			expect(insertMessageStats(parsed.stats)).toBe(2);
			const draftRow = getRecentRequests(2).find(row => row.entryId === "d1");
			if (!draftRow) throw new Error("expected the draft's request row");
			const response = await handleApi(new Request(`http://stats.test/api/request/${draftRow.id}`));
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ entryId: "d1", output: { role: "assistant" } });
		} finally {
			closeDb();
		}
	});

	it("traces the draft as a model request", async () => {
		const { summary, tracks } = await buildSessionTrace(await writeSession());
		expect(summary).toMatchObject({ requests: 2, costTotal: 0.75 });
		expect(tracks[0].spans.filter(span => span.kind === "model").map(span => span.entryId)).toEqual(["d1", "a1"]);
	});
});
