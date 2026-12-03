import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { recordPredictionAcceptance, recordPredictionOffers } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { getHistoryDbPath } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { useTempAgentDir } from "./helpers/session-dirs-3";

describe("omp stats --predictions", () => {
	const dirs = useTempAgentDir("omp-prediction-stats-");
	const cli = path.join(import.meta.dir, "../src/cli.ts");

	async function stats(...args: string[]): Promise<string> {
		const result = await $`${process.execPath} ${cli} stats --predictions ${args}`.cwd(dirs.cwd).quiet().nothrow();
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		return result.text();
	}

	it("reports accepted alternatives divided by all offers across sessions", async () => {
		const offers = recordPredictionOffers("/sessions/first.jsonl", "first", "turn-a", ["Run tests", "Show the diff"]);
		const accepted = offers![1]!;
		recordPredictionAcceptance(accepted);
		recordPredictionAcceptance(accepted);
		recordPredictionOffers("/sessions/second.jsonl", "second", "turn-b", ["Commit it"]);

		expect(await stats()).toContain("33.3% (1 of 3 offered alternatives)");
		expect(JSON.parse(await stats("--json"))).toEqual({ offered: 3, accepted: 1, acceptanceRate: 1 / 3 });
	});

	it("reports no observations without creating a history database", async () => {
		expect(await stats()).toContain("No composer predictions recorded");
		expect(await Bun.file(getHistoryDbPath(dirs.dir)).exists()).toBe(false);
	});

	it("reports an undefined rate for legacy history without prediction tables", async () => {
		using db = new Database(getHistoryDbPath(dirs.dir));
		db.run("CREATE TABLE history(prompt TEXT); INSERT INTO history VALUES ('An ordinary prompt');");
		expect(JSON.parse(await stats("--json"))).toEqual({ offered: 0, accepted: 0, acceptanceRate: null });
	});
});
