import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgRetryEnabled, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { getProjectAgentDir, isRecord } from "@oh-my-pi/pi-utils";
import { readYaml, useSettingsSandbox } from "../helpers/tcodingagen35-settings";

// Bun parses a YAML alias, and what a merge key brings in, as the same object as its anchor.
describe("Settings saves to a config.yml whose blocks share values", () => {
	const box = useSettingsSandbox();
	const load = async (source: string) => {
		await Bun.write(box.configPath, source);
		return Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	};
	const readText = () => Bun.file(box.configPath).text();

	for (const [edited, source] of [
		["anchored", "# top\nretry: &on # shared\n  enabled: true # why\ncompaction: *on # note\n"],
		["aliased", "# top\ncompaction: &on # shared\n  enabled: true # why\nretry: *on # note\n"],
	] as const) {
		it(`changes only the ${edited} block, now and after a reload, and keeps the comments`, async () => {
			const settings = await load(source);
			cfgRetryEnabled.set(settings, false);
			expect(cfgCompactionEnabled.get(settings)).toBe(true);
			await settings.flush();

			expect(await readYaml(box.configPath)).toEqual({ retry: { enabled: false }, compaction: { enabled: true } });
			const text = await readText();
			for (const comment of ["# top", "# shared", "# why", "# note"]) expect(text).toContain(comment);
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
		expect(await readText()).toContain("# first");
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
		expect(await Bun.file(projectConfig).text()).toContain("# keep");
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
		const saved = await readYaml(box.configPath);
		const retry = isRecord(saved) && isRecord(saved.retry) ? saved.retry : {};
		const self = isRecord(retry.self) ? retry.self : {};
		expect(retry.enabled).toBe(false);
		expect(self.enabled).toBe(true);
		expect(self.self).toBe(self);
		const text = await readText();
		for (const kept of ["# top", "enabled: false # why", ...untouched]) expect(text).toContain(kept);
	});

	it("keeps the comments when a migration removes a block that an alias still needs", async () => {
		const settings = await load(
			"# top\n\nprovider: &legacy # old\n  appendOnlyContext: true # flag\nextra: *legacy # note\nretry:\n  enabled: true # why\n",
		);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readText()).toBe(
			"# top\n\nextra:\n  # old\n  # note\n  &legacy\n  appendOnlyContext: true # flag\nretry:\n  enabled: false # why\n",
		);
	});

	it("keeps the comments when it edits a block that contains itself and that several others alias", async () => {
		const settings = await load(
			"# top\nretry: &loop\n  enabled: true # why\n  self: *loop\nfirst: *loop # one\nsecond: *loop # two\nlast: 1 # end\n",
		);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		const saved = await readYaml(box.configPath);
		if (!isRecord(saved) || !isRecord(saved.retry)) throw new Error("retry is not a record");
		expect(saved.retry.enabled).toBe(false);
		for (const block of [saved.retry.self, saved.first, saved.second]) {
			if (!isRecord(block)) throw new Error("an alias lost its block");
			expect(block.enabled).toBe(true);
			expect(block.self).toBe(block);
		}
		const text = await readText();
		for (const kept of ["# top", "enabled: false # why", "# one", "# two", "last: 1 # end"]) {
			expect(text).toContain(kept);
		}
	});

	it("adds an entry to a record that contains itself", async () => {
		const settings = await load(
			"# top\ncopy: &loop\n  default: [ a/b ] # one\n  self: *loop\nretry:\n  fallbackChains: *loop # note\n",
		);
		cfgRetryFallbackChains.setEntry(settings, "slow", ["e/f"]);
		await settings.flush();
		expect(await readText()).toBe(
			"# top\ncopy: &loop\n  default: [ a/b ] # one\n  self: *loop\nretry:\n  fallbackChains:\n    # note\n    default: [ a/b ] # one\n    self: *loop\n    slow:\n      - e/f\n",
		);
	});

	it("removes one entry a merge key supplies and keeps the comments", async () => {
		const settings = await load(
			"# top\nbase: &base\n  default: [a/b] # one\n  smol: [c/d] # two\nretry:\n  fallbackChains:\n    <<: *base # note\n    slow: [e/f] # three\n",
		);
		cfgRetryFallbackChains.setEntry(settings, "smol", undefined);
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({
			base: { default: ["a/b"], smol: ["c/d"] },
			retry: { fallbackChains: { default: ["a/b"], slow: ["e/f"] } },
		});
		const text = await readText();
		for (const comment of ["# top", "# one", "# two", "# note", "# three"]) expect(text).toContain(comment);
	});

	it("renames an anchor when the block that uses it moves below another one of that name", async () => {
		const settings = await load(
			"# top\nfirst: &v true # one\nprovider: &legacy\n  appendOnlyContext: *v # flag\nsecond: &v 2 # two\nlast: *legacy # note\n",
		);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readText()).toBe(
			"# top\nfirst: &v-2 true # one\nsecond: &v 2 # two\nlast:\n  # note\n  &legacy\n  appendOnlyContext: *v-2 # flag\nretry:\n  enabled: false\n",
		);
	});

	it("leaves override values it does not migrate as they are", async () => {
		const chain = ["a/b"];
		chain.length = 3;
		const settings = await Settings.init({
			cwd: box.cwd,
			agentDir: box.agentDir,
			overrides: { "retry.fallbackChains": { default: chain } },
		});
		expect(cfgRetryFallbackChains.get(settings).default).toHaveLength(3);
	});
});
