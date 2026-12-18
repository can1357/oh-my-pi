import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import {
	recordPredictionAcceptance,
	recordPredictionOffers,
	recordSessionTitle,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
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

	it("counts multiple insertions once per turn and distinguishes matching IDs across sessions", async () => {
		const first = recordPredictionOffers("/sessions/first.jsonl", "first", "turn-a", ["Run tests", "Show the diff"]);
		recordPredictionAcceptance(first![0]!);
		recordPredictionAcceptance(first![1]!);
		recordPredictionAcceptance(first![1]!);
		const second = recordPredictionOffers("/sessions/second.jsonl", "second", "turn-a", ["Run tests", "Explain"]);
		recordPredictionAcceptance(second![0]!);
		recordPredictionOffers("/sessions/second.jsonl", "second", "turn-b", ["Commit it"]);

		const [turns, alternatives] = (await stats()).split("\n");
		expect(turns).toContain("66.7% (2 of 3 turns");
		expect(alternatives).toContain("60.0% (3 of 5 offered alternatives)");
		expect(JSON.parse(await stats("--json"))).toEqual({
			offeredTurns: 3,
			acceptedTurns: 2,
			turnAcceptanceRate: 2 / 3,
			offered: 5,
			accepted: 3,
			acceptanceRate: 3 / 5,
		});
	});

	it("reports zero rates rather than missing data when no offer was inserted", async () => {
		recordPredictionOffers("/sessions/first.jsonl", "first", "turn-a", ["Run tests", "Show the diff"]);
		const [turns, alternatives] = (await stats()).split("\n");
		expect(turns).toContain("0.0% (0 of 1 turns");
		expect(alternatives).toContain("0.0% (0 of 2 offered alternatives)");
		expect(JSON.parse(await stats("--json"))).toEqual({
			offeredTurns: 1,
			acceptedTurns: 0,
			turnAcceptanceRate: 0,
			offered: 2,
			accepted: 0,
			acceptanceRate: 0,
		});
	});

	it("reports no observations without creating a history database", async () => {
		expect(await stats()).toContain("No composer predictions recorded");
		expect(await Bun.file(getHistoryDbPath(dirs.dir)).exists()).toBe(false);
	});

	const noPredictions = {
		offeredTurns: 0,
		acceptedTurns: 0,
		turnAcceptanceRate: null,
		offered: 0,
		accepted: 0,
		acceptanceRate: null,
	};

	it("reports zero counts and null rates with empty prediction tables", async () => {
		recordSessionTitle("first", "No predictions");
		expect(JSON.parse(await stats("--json"))).toEqual(noPredictions);
	});

	it("reports null rates for legacy history without prediction tables", async () => {
		using db = new Database(getHistoryDbPath(dirs.dir));
		db.run("CREATE TABLE history(prompt TEXT); INSERT INTO history VALUES ('An ordinary prompt');");
		expect(JSON.parse(await stats("--json"))).toEqual(noPredictions);
	});
});
