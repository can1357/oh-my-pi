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
	describeModelCompactionPoint as describePoint,
	planModelCompactionPoint as planPoint,
	previewModelCompactionPoint,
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

	it("plans where each kind of typed limit compacts, and nothing for input submit would reject", () => {
		const settings = Settings.isolated({ extendedContext: false });
		const model = terra(272_000);
		const plan = (input: string) => planPoint(settings, model, input, tiers);
		const scaled = { kind: "scaled", tokens: 340_000, scaledFrom: 400_000, fromBase: true };
		expect(plan("400k")).toMatchObject({ window: 1_050_000, trigger: scaled });
		// A base inside the standard window keeps the model on it.
		expect(plan("200k")).toMatchObject({ window: 272_000, trigger: { tokens: 170_000, fromBase: true } });
		expect(plan("f400k")).toMatchObject({ window: 1_050_000, trigger: { kind: "fixed", tokens: 400_000 } });
		expect(plan("50%")).toMatchObject({ window: 272_000, trigger: { tokens: 136_000, share: 50, fromBase: false } });
		expect(plan("")).toMatchObject({ reset: true, window: 272_000, trigger: { tokens: 231_200, fromBase: false } });
		// Fractional shares are exact; the reserve policy's is the ratio 100k − 16,384 of 100k.
		expect(plan("12.5%")?.trigger).toMatchObject({ share: 12.5 });
		expect(plan("0.5%")?.trigger).toMatchObject({ share: 1 });
		expect(plan("100k")?.trigger).toMatchObject({ share: 83.616 });
		for (const rejected of ["abc", "1100k", "f1050k"]) {
			expect(plan(rejected)).toBeUndefined();
			expect(previewModelCompactionPoint(settings, model, rejected, tiers)).toBeUndefined();
		}
	});

	it("shows a fixed trigger at or past the window as capped at the window less its reserve", () => {
		// A provider capping the window below the configured trigger (Factory serves Kimi K3 with 196,608).
		const capped = { provider: "factory-droid", id: "kimi-k3", contextWindow: 196_608 } as Model;
		const global = Settings.isolated({ "compaction.thresholdTokens": 300_000 });
		expect(describePoint(global, capped)).toMatchObject({ tokens: 167_117, source: "global" });
		expect(describePoint(global, capped).basis).toContain("capped by window");
		const wide = { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1_000_000 } as Model;
		expect(describePoint(global, wide)).toMatchObject({ tokens: 300_000, basis: "fixed" });
		// With nothing configured, the wide window compacts at the default's 690K ceiling.
		const fallback = { tokens: 690_000, basis: "fixed", source: "default" };
		expect(describePoint(Settings.isolated({}), wide)).toMatchObject(fallback);
		const justBelow = Settings.isolated({ "compaction.thresholdTokens": 196_607 });
		expect(describePoint(justBelow, capped)).toMatchObject({ tokens: 196_607, basis: "fixed" });

		// A prefix entry the model falls back to; an entry below the window stays exact.
		const prefixed = Settings.isolated({ "compaction.modelThresholds": { "factory-droid/*": "f300000" } });
		const cappedTrigger = { kind: "fixed", tokens: 167_117, cappedFrom: 300_000 } as const;
		expect(planPoint(prefixed, capped, "", undefined)?.trigger).toEqual(cappedTrigger);
		expect(planPoint(prefixed, capped, "f190k", undefined)?.trigger).toEqual({ kind: "fixed", tokens: 190_000 });
	});

	it("plans and saves a reset as the prefix entry the model falls back to", () => {
		const settings = Settings.isolated({ extendedContext: false });
		modelThresholds.set(settings, { "openai/*": "f100000", "openai/gpt-5.6-terra": 400_000 });
		const model = terra(1_050_000);
		const trigger = { kind: "fixed", tokens: 100_000 };
		expect(planPoint(settings, model, "", tiers)).toMatchObject({ reset: true, trigger });
		expect(setPoint(settings, model, "", { tiers })).toMatchObject({ kind: "saved", entry: undefined, trigger });
	});
});
