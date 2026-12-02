import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	resolveAgentServiceTierOverride,
	validateAgentServiceTierOverrides,
} from "@oh-my-pi/pi-coding-agent/config/service-tier";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

import {
	cfgTierAdvisor,
	cfgTierAnthropic,
	cfgTierGoogle,
	cfgTierOpenai,
	cfgTierSubagent,
} from "@oh-my-pi/pi-coding-agent/session/settings";

const openAIModel = getBundledModel("openai-codex", "gpt-5.6-sol");
const anthropicModel = getBundledModel("anthropic", "claude-sonnet-4-5");
const googleModel = getBundledModel("google", "gemini-2.5-flash");

// Locks the back-compat migration of the legacy single `serviceTier` enum (with
// scoped `openai-only`/`claude-only` sentinels) plus `serviceTierSubagent`/
// `serviceTierAdvisor`/`fastModeScope` into the per-family `tier.*` settings.
describe("serviceTier → tier.* settings migration", () => {
	let settingsState: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let projectDir: string;

	beforeEach(() => {
		settingsState = beginSettingsTest();
		tempDir = TempDir.createSync("@test-service-tier-migration-");
		agentDir = path.join(tempDir.path(), "agent");
		projectDir = path.join(tempDir.path(), "project");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(getProjectAgentDir(projectDir), { recursive: true });
	});

	afterEach(async () => {
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		await tempDir.remove().catch(() => {});
	});

	async function loadWith(raw: Record<string, unknown>): Promise<Settings> {
		await Bun.write(path.join(agentDir, "config.yml"), YAML.stringify(raw, null, 2));
		resetSettingsForTest();
		return Settings.init({ cwd: projectDir, agentDir });
	}

	it.each<[Record<string, unknown>, Record<string, string>]>([
		[{ serviceTier: "priority" }, { openai: "priority", anthropic: "priority", google: "priority" }],
		[{ serviceTier: "openai-only" }, { openai: "priority", anthropic: "none", google: "none" }],
		[{ serviceTier: "claude-only" }, { openai: "none", anthropic: "priority" }],
		[{ serviceTier: "flex" }, { openai: "flex", anthropic: "none" }],
		// Subagent/advisor carry over; scoped sentinels collapse to priority.
		[
			{ serviceTierSubagent: "claude-only", serviceTierAdvisor: "flex" },
			{ subagent: "priority", advisor: "flex" },
		],
	])("migrates %j", async (raw, expected) => {
		const settings = await loadWith(raw);
		const tiers = {
			openai: cfgTierOpenai,
			anthropic: cfgTierAnthropic,
			google: cfgTierGoogle,
			subagent: cfgTierSubagent,
			advisor: cfgTierAdvisor,
		};
		const actual: Record<string, string> = Object.fromEntries(
			Object.keys(expected).map(key => [key, tiers[key as keyof typeof tiers].get(settings)]),
		);
		expect(actual).toEqual(expected);
	});
});

describe("task.agentServiceTierOverrides", () => {
	it("resolves every documented setting for the OpenAI family", () => {
		const parentTiers: ServiceTierByFamily = { openai: "priority", anthropic: "priority", google: "flex" };

		expect(resolveAgentServiceTierOverride("inherit", openAIModel, parentTiers)).toEqual(parentTiers);
		expect(resolveAgentServiceTierOverride("none", openAIModel, parentTiers)).toEqual({});
		for (const tier of ["auto", "default", "flex", "scale", "priority"] as const) {
			expect(resolveAgentServiceTierOverride(tier, openAIModel, parentTiers)).toEqual({ openai: tier });
		}
	});

	it("rejects values outside the documented service-tier set during settings load", async () => {
		await expect(
			Settings.loadIsolated({ inMemory: true, overrides: { "task.agentServiceTierOverrides": { scout: "turbo" } } }),
		).rejects.toThrow(
			"Invalid service tier for task.agentServiceTierOverrides.scout: turbo. Expected one of: inherit, none, auto, default, flex, scale, priority, ultrafast.",
		);
	});

	it("rejects a scalar or array container during settings load instead of disabling every override", async () => {
		await expect(
			Settings.loadIsolated({ inMemory: true, overrides: { "task.agentServiceTierOverrides": "priority" } }),
		).rejects.toThrow(
			"Invalid task.agentServiceTierOverrides: expected a map of agent name to service tier, got a string.",
		);
		expect(() => validateAgentServiceTierOverrides([{ scout: "priority" }])).toThrow(
			"Invalid task.agentServiceTierOverrides: expected a map of agent name to service tier, got an array.",
		);
		// An empty YAML mapping (`agentServiceTierOverrides:`) is `null`, not a typo.
		expect(validateAgentServiceTierOverrides(null)).toEqual({});
	});

	it("applies concrete values only when the effective model family supports them", () => {
		const inherited: ServiceTierByFamily = { openai: "priority", anthropic: "priority", google: "flex" };
		expect(resolveAgentServiceTierOverride("priority", anthropicModel, inherited)).toEqual({
			anthropic: "priority",
		});
		expect(resolveAgentServiceTierOverride("flex", googleModel, inherited)).toEqual({ google: "flex" });
		expect(resolveAgentServiceTierOverride("scale", anthropicModel, inherited)).toEqual({});
		expect(resolveAgentServiceTierOverride("default", googleModel, inherited)).toEqual({});
	});

	it("never broadcasts a concrete value across families when no model resolved", () => {
		const inherited: ServiceTierByFamily = { openai: "flex" };
		expect(resolveAgentServiceTierOverride("priority", undefined, inherited)).toEqual({});
		expect(resolveAgentServiceTierOverride("scale", undefined, inherited)).toEqual({});
		expect(resolveAgentServiceTierOverride("none", undefined, inherited)).toEqual({});
		expect(resolveAgentServiceTierOverride("inherit", undefined, inherited)).toEqual(inherited);
	});
});
