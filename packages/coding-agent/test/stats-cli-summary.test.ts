import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { closeDb } from "@oh-my-pi/omp-stats";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { runStatsCommand } from "../src/cli/stats-cli";

import { useStatsSandbox } from "./helpers/Ucodingagen29";

useStatsSandbox(closeDb);

/** Store one unpriced request with the given cache usage and return the printed summary. */
async function summarizeRequest(cacheRead: number, cacheWrite: number): Promise<string> {
	const dir = path.join(getSessionsDir(), "--tmp--summary--");
	await fs.mkdir(dir, { recursive: true });
	const timestamp = Date.now() - 60_000;
	const entry = {
		type: "message",
		id: "supergrok-1",
		timestamp: new Date(timestamp).toISOString(),
		message: {
			role: "assistant",
			api: "openai-responses",
			provider: "xai-oauth",
			model: "test-supergrok-without-reference-price",
			stopReason: "stop",
			content: [],
			timestamp,
			usage: {
				input: 10,
				output: 20,
				cacheRead,
				cacheWrite,
				totalTokens: 30 + cacheRead + cacheWrite,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		},
	};
	await Bun.write(path.join(dir, "session.jsonl"), `${JSON.stringify(entry)}\n`);

	const lines: string[] = [];
	const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	});
	const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		await runStatsCommand({ port: 0, host: "127.0.0.1", json: false, summary: true });
	} finally {
		log.mockRestore();
		stderr.mockRestore();
	}

	return Bun.stripANSI(lines.join("\n"));
}

it("prints unpriced subscription usage as N/A, not a zero-dollar charge", async () => {
	const output = await summarizeRequest(0, 0);
	expect(output).toContain("API-equivalent estimate: N/A");
	expect(output).toContain("test-supergrok-without-reference-price: 1 reqs, N/A,");
	expect(output).toContain("/tmp/summary/: 1 reqs, N/A");
});

it("counts cache reads and writes in Total Tokens", async () => {
	expect(await summarizeRequest(90, 100)).toMatch(/^ *Total Tokens: 220$/m);
});
