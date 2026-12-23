import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgRetryEnabled, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { readYaml, useSettingsSandbox } from "../helpers/tcodingagen35-settings";

// Bun parses a YAML alias, and what a merge key brings in, as the same object as its anchor.
describe("Settings saves to a config.yml whose blocks share values", () => {
	const box = useSettingsSandbox();
	const load = async (source: string) => {
		await Bun.write(box.configPath, source);
		return Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	};
	const readText = () => fs.readFileSync(box.configPath, "utf8");

	for (const [edited, source] of [
		["anchored", "# top\nretry: &on # shared\n  enabled: true # why\ncompaction: *on\n"],
		["aliased", "# top\ncompaction: &on # shared\n  enabled: true # why\nretry: *on\n"],
	] as const) {
		it(`changes only the ${edited} block, now and after a reload, and keeps the comments`, async () => {
			const settings = await load(source);
			cfgRetryEnabled.set(settings, false);
			expect(cfgCompactionEnabled.get(settings)).toBe(true);
			await settings.flush();

			expect(await readYaml(box.configPath)).toEqual({ retry: { enabled: false }, compaction: { enabled: true } });
			for (const comment of ["# top", "# shared", "# why"]) expect(readText()).toContain(comment);
		});
	}

	it("adds and deletes an entry of a record that merge keys bring into other blocks", async () => {
		const shared = { fallbackChains: { default: ["a/b"], smol: ["c/d"] } };
		const settings = await load(
			"base: &base\n  fallbackChains:\n    default: [a/b]\n    smol: [c/d]\nretry:\n  <<: *base\n  enabled: true\nother:\n  <<: *base\n",
		);
		cfgRetryFallbackChains.setEntry(settings, "slow", ["e/f"]);
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({
			base: shared,
			retry: { enabled: true, fallbackChains: { ...shared.fallbackChains, slow: ["e/f"] } },
			other: shared,
		});

		cfgRetryFallbackChains.setEntry(settings, "smol", undefined);
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({
			base: shared,
			retry: { enabled: true, fallbackChains: { default: ["a/b"], slow: ["e/f"] } },
			other: shared,
		});
	});

	it("keeps nested aliases and shared lists apart over two saves", async () => {
		const settings = await load(
			"base: &base\n  enabled: true\n  fallbackChains: &chains\n    default: &list\n      - a/b # first\nretry: *base\ncopy: *base\nchains: *chains\nlist: *list\n",
		);
		const chains = { default: ["a/b"] };
		const rest = { base: { enabled: true, fallbackChains: chains }, copy: { enabled: true, fallbackChains: chains } };
		cfgRetryFallbackChains.setEntry(settings, "default", ["c/d"]);
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({
			...rest,
			retry: { enabled: true, fallbackChains: { default: ["c/d"] } },
			chains,
			list: ["a/b"],
		});
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({
			...rest,
			retry: { enabled: false, fallbackChains: { default: ["c/d"] } },
			chains,
			list: ["a/b"],
		});
		expect(readText()).toContain("# first");
	});

	it("keeps blocks apart that another process made share a value before the save", async () => {
		const settings = await load("retry:\n  enabled: true\n");
		cfgRetryEnabled.set(settings, false);
		await Bun.write(box.configPath, "retry: &on\n  enabled: true\n  maxRetries: 4\ncompaction: *on\n");
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({
			retry: { enabled: false, maxRetries: 4 },
			compaction: { enabled: true, maxRetries: 4 },
		});
	});

	it("migrates an old value in its own block only", async () => {
		const settings = await load(
			"find: &on\n  enabled: true\ncompaction: *on\ntask:\n  agentAdvisor: &agents\n    scout: true\ncopy:\n  nested: *agents\n",
		);
		expect(cfgCompactionEnabled.get(settings)).toBe(true);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({
			find: { enabled: "on" },
			compaction: { enabled: true },
			task: { agentAdvisor: { scout: "on" } },
			copy: { nested: { scout: true } },
			retry: { enabled: false },
		});
	});

	it("changes only modelRoles in a project config that shares it", async () => {
		const projectConfig = path.join(getProjectAgentDir(box.cwd), "config.yml");
		await Bun.write(projectConfig, "# pins\nmodelRoles: &roles\n  plan: openai/plan # keep\nbackup: *roles\n");
		const settings = await load("");
		settings.setProjectModelRole("slow", "openai/project");
		await settings.flush();
		expect(await readYaml(projectConfig)).toEqual({
			modelRoles: { plan: "openai/plan", slow: "openai/project" },
			backup: { plan: "openai/plan" },
		});
		expect(fs.readFileSync(projectConfig, "utf8")).toContain("# keep");
	});

	it("saves beside and inside an alias that contains itself without losing it or the comments", async () => {
		const untouched = [
			"extra: &extra\n  - *extra # itself\n",
			"list: &list\n  k: 1 # k\n  items:\n    - *list # through a list\n",
			"deep: &deep\n  a:\n    b:\n      self: *deep # far below\n",
		];
		const settings = await load(`# top\nretry: &loop\n  enabled: true # why\n  self: *loop\n${untouched.join("")}`);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		const saved = (await readYaml(box.configPath)) as { retry: any };
		expect(saved.retry.enabled).toBe(false);
		expect(saved.retry.self.self).toBe(saved.retry.self);
		for (const kept of ["# top", "enabled: false # why", ...untouched]) expect(readText()).toContain(kept);
	});
});
