import { afterEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";

const TOUCHED = [
	"HINDSIGHT_AUTO_RECALL",
	"HINDSIGHT_AUTO_RETAIN",
	"HINDSIGHT_DEBUG",
	"HINDSIGHT_RECALL_MAX_TOKENS",
	"HINDSIGHT_RETAIN_EVERY_N_TURNS",
	"HINDSIGHT_REQUEST_TIMEOUT_MS",
] as const;
const saved = new Map(TOUCHED.map(name => [name, Bun.env[name]]));

describe("loadHindsightConfig recallMinScores", () => {
	it("rejects unknown or non-numeric score fields", () => {
		expect(() => Settings.isolated({ "hindsight.recallMinScores": { not_a_score: 0.1 } })).toThrow(
			"hindsight.recallMinScores has unknown field: not_a_score",
		);
		expect(() => Settings.isolated({ "hindsight.recallMinScores": { final: "high" } })).toThrow(
			"hindsight.recallMinScores.final must be a finite number",
		);
	});
});
describe("loadHindsightConfig HINDSIGHT_* env parsing", () => {
	afterEach(() => {
		for (const [name, value] of saved) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
	});

	it.each<
		[string, Partial<Record<(typeof TOUCHED)[number], string>>, Record<string, unknown>, Record<string, unknown>]
	>([
		[
			"reads integers as a base-10 parseInt prefix",
			{
				HINDSIGHT_REQUEST_TIMEOUT_MS: "5000ms",
				HINDSIGHT_RETAIN_EVERY_N_TURNS: "2.5",
				HINDSIGHT_RECALL_MAX_TOKENS: "512.7",
			},
			{},
			{ requestTimeoutMs: 5000, retainEveryNTurns: 2, recallMaxTokens: 512 },
		],
		[
			"ignores empty or non-numeric integers in favor of settings",
			{ HINDSIGHT_REQUEST_TIMEOUT_MS: "", HINDSIGHT_RECALL_MAX_TOKENS: "lots" },
			{ "hindsight.requestTimeoutMs": 7000, "hindsight.recallMaxTokens": 2048 },
			{ requestTimeoutMs: 7000, recallMaxTokens: 2048 },
		],
		[
			"treats any non-empty non-truthy boolean as false",
			{ HINDSIGHT_AUTO_RECALL: "disabled", HINDSIGHT_AUTO_RETAIN: "n" },
			{},
			{ autoRecall: false, autoRetain: false },
		],
		[
			"reads truthy boolean spellings as true and ignores empty values",
			{ HINDSIGHT_DEBUG: "y", HINDSIGHT_AUTO_RETAIN: "" },
			{},
			{ debug: true, autoRetain: true },
		],
	])("%s", (_label, env, overrides, expected) => {
		for (const name of TOUCHED) delete Bun.env[name];
		Object.assign(Bun.env, env);
		expect(loadHindsightConfig(Settings.isolated(overrides))).toMatchObject(expected);
	});
});
