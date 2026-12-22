import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveThresholdTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Model } from "@oh-my-pi/pi-ai";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import {
	matchModelCompactionThreshold,
	parseCompactionPointInput,
	validateAgentCompactionThresholdOverrides as validate,
} from "@oh-my-pi/pi-coding-agent/config/compaction-threshold";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionModelThresholds as modelThresholds } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	resolveModelCompactionSettings as resolve,
	setModelCompactionPoint as setPoint,
} from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { compactionThresholdSettings, createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import { cfgTaskAgentCompactionThresholdOverrides as agentOverrides } from "@oh-my-pi/pi-coding-agent/task/settings";

const OVERRIDES = "task.agentCompactionThresholdOverrides";
const tiers = { standard: 272_000, extended: 1_050_000 };
const deepseek = { provider: "deepseek", id: "v4" } as Model;
const terra = (contextWindow: number, extra: object = {}) =>
	({ provider: "openai", id: "gpt-5.6-terra", contextWindow, ...extra }) as Model;
const overridesYaml = (value: unknown) => JSON.stringify({ task: { agentCompactionThresholdOverrides: value } });

async function withConfigDirs(run: (dirs: { root: string; agentDir: string; cwd: string }) => Promise<void>) {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-compaction-threshold-"));
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(cwd, { recursive: true });
	try {
		await run({ root, agentDir, cwd });
	} finally {
		await fs.rm(root, { recursive: true, force: true });
	}
}

describe(OVERRIDES, () => {
	it("normalizes token counts and percentages into both threshold fields", () => {
		expect(validate(null)).toEqual({});
		expect(validate({ scout: "80%", task: 90000, eval: " 12.5% ", cleared: null })).toEqual({
			scout: { thresholdPercent: 80, thresholdTokens: -1 },
			task: { thresholdPercent: -1, thresholdTokens: 90000 },
			eval: { thresholdPercent: 12.5, thresholdTokens: -1 },
		});
	});

	it("rejects malformed maps and entries with the offending setting path", () => {
		for (const map of ["scout: 80%", []]) expect(() => validate(map)).toThrow(`Invalid ${OVERRIDES}:`);
		// Agent entries are always exact triggers, so the `f` prefix is not part of their syntax.
		for (const scout of [{ thresholdPercent: 80 }, [], "80", "0%", "101%", "f90000", 0, -1, 1.5, Infinity]) {
			expect(() => validate({ scout })).toThrow(`${OVERRIDES}.scout`);
		}
	});

	it("rejects malformed values on load and lets a higher-priority layer replace or clear an entry", async () => {
		await withConfigDirs(async ({ root, agentDir, cwd }) => {
			const config = path.join(agentDir, "config.yml");
			await Bun.write(config, overridesYaml({ scout: "80" }));
			await expect(Settings.loadReadOnly({ agentDir, cwd })).rejects.toThrow(OVERRIDES);

			await Bun.write(config, overridesYaml({ scout: 90000, task: 50000 }));
			const overlay = path.join(root, "overlay.yml");
			await Bun.write(overlay, overridesYaml({ scout: "80%", task: null }));
			const settings = await Settings.loadReadOnly({ agentDir, cwd, configFiles: [overlay] });
			expect(validate(agentOverrides.get(settings))).toEqual({
				scout: { thresholdPercent: 80, thresholdTokens: -1 },
			});
		});
	});

	it("rejects invalid set and override calls without changing the effective value", () => {
		const settings = Settings.isolated();
		agentOverrides.override(settings, { scout: 90000 });
		expect(() => agentOverrides.set(settings, { scout: "eighty" })).toThrow(`${OVERRIDES}.scout`);
		expect(() => agentOverrides.override(settings, { scout: Number.NaN })).toThrow(`${OVERRIDES}.scout`);
		expect(agentOverrides.get(settings)).toEqual({ scout: 90000 });
	});
});

describe("compaction.modelThresholds", () => {
	it("parses typed compaction points into persisted entries", () => {
		const parsed: [string, number | string | null][] = [
			["90k", 90000],
			["2M", 2_000_000],
			["1b", 1_000_000_000],
			[" 12.5% ", "12.5%"],
			["  ", null],
			["F2M", "f2000000"],
		];
		for (const [input, expected] of parsed) expect(parseCompactionPointInput(input)).toBe(expected);
		for (const input of ["abc", "0", "1.5m", "90 kb", "101%", "-5", "f0", "ff1", "f80%"]) {
			expect(() => parseCompactionPointInput(input)).toThrow("Invalid compaction point");
		}
	});

	it("prefers the exact model key, then the longest matching prefix", () => {
		const raw = { "openrouter/*": 50000, "openrouter/anthropic/*": "60%", "openrouter/anthropic/opus": 90000 };
		const match = (provider: string, id: string) => matchModelCompactionThreshold(raw, { provider, id })?.key;
		expect(match("openrouter", "anthropic/opus")).toBe("openrouter/anthropic/opus");
		expect(match("openrouter", "anthropic/sonnet")).toBe("openrouter/anthropic/*");
		expect(match("openrouter", "google/gemini")).toBe("openrouter/*");
		expect(match("anthropic", "opus")).toBeUndefined();
		expect(() => modelThresholds.set(Settings.isolated(), { opus: 1000 })).toThrow('modelThresholds key "opus"');
	});

	it("applies a bare `*` to every model that no other key matches", () => {
		const settings = Settings.isolated();
		modelThresholds.set(settings, { "*": 625_000, "openrouter/*": 50_000, "deepseek/v4": 90_000 });
		const match = (provider: string, id: string) =>
			matchModelCompactionThreshold(modelThresholds.get(settings), { provider, id })?.key;
		expect(match("anthropic", "opus")).toBe("*");
		expect(match("openai", "gpt-5.6-terra")).toBe("*");
		expect(match("openrouter", "anthropic/opus")).toBe("openrouter/*");
		expect(match("deepseek", "v4")).toBe("deepseek/v4");
		for (const key of ["foo*", "/x", "foo/", "**"]) {
			expect(() => modelThresholds.set(settings, { [key]: 1000 })).toThrow(`modelThresholds key "${key}"`);
		}
	});

	it("caps wide windows with a `*` base and leaves smaller ones on the configured percentage", () => {
		const settings = Settings.isolated({
			"compaction.thresholdPercent": 80,
			"compaction.modelThresholds": { "*": 625_000 },
		});
		expect(resolveThresholdTokens(200_000, resolve(settings, deepseek))).toBe(160_000);
		expect(resolveThresholdTokens(1_000_000, resolve(settings, deepseek))).toBe(500_000);
	});

	it("keeps the `*` entry when a model's own limit is saved and reset, and resets to the standard window", () => {
		const settings = Settings.isolated({ extendedContext: false, "compaction.thresholdPercent": 80 });
		modelThresholds.set(settings, { "*": 625_000 });
		const model = terra(272_000);
		setPoint(settings, model, "90k", { tiers });
		expect(modelThresholds.get(settings)).toEqual({ "*": 625_000, "openai/gpt-5.6-terra": 90_000 });
		const reset = setPoint(settings, model, "", { tiers });
		expect(modelThresholds.get(settings)).toEqual({ "*": 625_000 });
		// 80% of the 272K standard window: `*` must not plan on the extended one.
		expect(reset).toMatchObject({ kind: "saved", trigger: { kind: "scaled", tokens: 217_600, scaledFrom: 272_000 } });
	});

	it("lets a per-agent override outrank model entries without hiding them from that agent's children", () => {
		const root = Settings.isolated({ "compaction.modelThresholds": { "deepseek/*": 90000 } });
		expect(resolve(root, deepseek)).toMatchObject({ baseWindowTokens: 90000 });
		const agentPolicy = { thresholdPercent: 50, thresholdTokens: -1 };
		const agent = createSubagentSettings(root, compactionThresholdSettings(agentPolicy));
		expect(resolve(agent, deepseek)).toMatchObject(agentPolicy);
		// An exact entry added while the agent runs (the /models hub) must not take over.
		modelThresholds.override(root, { "deepseek/*": 90000, "deepseek/v4": 120000 });
		expect(resolve(root, deepseek)).toMatchObject({ baseWindowTokens: 120000 });
		expect(resolve(agent, deepseek)).toMatchObject(agentPolicy);
		expect(resolve(createSubagentSettings(agent), deepseek)).toMatchObject({ baseWindowTokens: 120000 });
	});

	it("scales the configured policy from a token entry instead of triggering at it", () => {
		const cases: [Record<string, number>, number | string, number][] = [
			[{}, 400_000, 340_000], // reserve policy: the base minus max(15%, 16384)
			[{ "compaction.thresholdPercent": 80 }, 400_000, 320_000],
			[{ "compaction.thresholdTokens": 40_000 }, 400_000, 340_000], // a global fixed trigger is not a scale
			[{}, "50%", 525_000], // a percentage entry scales the real window
			[{ "compaction.thresholdPercent": 80 }, "f400000", 400_000], // an `f` entry is the exact trigger
		];
		for (const [policy, entry, expected] of cases) {
			const settings = Settings.isolated({
				...policy,
				"compaction.modelThresholds": { "openai/gpt-5.6-terra": entry },
			});
			expect(resolveThresholdTokens(1_050_000, resolve(settings, terra(1_050_000)))).toBe(expected);
		}
	});

	it("refuses a hub edit that a project entry for the same model would shadow", async () => {
		await withConfigDirs(async ({ agentDir, cwd }) => {
			const projectThresholds = { compaction: { modelThresholds: { "deepseek/v4": 50000 } } };
			await Bun.write(path.join(getProjectAgentDir(cwd), "settings.json"), JSON.stringify(projectThresholds));
			const settings = await Settings.loadReadOnly({ agentDir, cwd });
			const other = { provider: "deepseek", id: "r2" } as Model;
			expect(() => setPoint(settings, deepseek, "90k")).toThrow("project config");
			expect(resolve(settings, deepseek)).toMatchObject({ baseWindowTokens: 50000 });
			expect(setPoint(settings, other, "90k")).toMatchObject({ kind: "saved", entry: 90000 });
			expect(resolve(settings, other)).toMatchObject({ baseWindowTokens: 90000 });
		});
	});

	it("writes a point past the standard window only once confirmed, and rejects one past the largest window", () => {
		const settings = Settings.isolated({ extendedContext: false });
		const model = terra(272_000, { cost: { longContext: { inputThreshold: 272_000 } } });
		const set = (input: string, confirmed?: boolean) => setPoint(settings, model, input, { tiers, confirmed });
		// The warning says when input reaches the premium tier.
		expect(set("400k")).toMatchObject({ kind: "confirm", extendedWindow: 1_050_000, premiumFrom: 272_000 });
		expect(resolve(settings, model).baseWindowTokens).toBeUndefined();
		// A 300k base compacts at 255k, inside the standard tier: no premium note.
		const insideTier = set("300k");
		expect(insideTier).toMatchObject({ kind: "confirm", extendedWindow: 1_050_000 });
		expect(insideTier).not.toHaveProperty("premiumFrom");
		expect(set("400k", true)).toMatchObject({
			kind: "saved",
			entry: 400_000,
			trigger: { kind: "scaled", tokens: 340_000, share: 85, scaledFrom: 400_000, fromBase: true },
		});
		expect(resolve(settings, model).baseWindowTokens).toBe(400_000);
		expect(() => set("1100k", true)).toThrow();
		// Without tiers the current window is the ceiling.
		expect(() => setPoint(settings, model, "300k")).toThrow();
		expect(resolve(settings, model).baseWindowTokens).toBe(400_000);

		// A base equal to the standard window fits it; a fixed trigger there needs the extended one.
		expect(set("272k")).toMatchObject({ kind: "saved", entry: 272_000 });
		expect(set("f272k")).toMatchObject({ kind: "confirm", extendedWindow: 1_050_000 });
		const fixed = { kind: "saved", entry: "f272000", trigger: { kind: "fixed", tokens: 272_000 } };
		expect(set("f272k", true)).toMatchObject(fixed);
		expect(resolve(settings, model)).toMatchObject({ thresholdTokens: 272_000 });
		expect(() => set("f1050k", true)).toThrow();

		const extended = Settings.isolated({ extendedContext: true });
		expect(setPoint(extended, terra(1_050_000), "400k", { tiers })).toMatchObject({ kind: "saved", entry: 400_000 });
	});

	it("plans and saves a reset as the prefix entry the model falls back to", () => {
		const settings = Settings.isolated({ extendedContext: false });
		modelThresholds.set(settings, { "openai/*": "f100000", "openai/gpt-5.6-terra": 400_000 });
		const model = terra(1_050_000);
		const trigger = { kind: "fixed", tokens: 100_000 };
		expect(setPoint(settings, model, "", { tiers })).toMatchObject({ kind: "saved", entry: undefined, trigger });
	});
});
