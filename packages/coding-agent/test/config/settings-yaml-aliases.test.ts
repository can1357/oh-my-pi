import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditModelVariants } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgRetryEnabled, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { editVariantForModel } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";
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

	it("keeps the comments of a merge key whose entries are all overridden or deleted", async () => {
		const settings = await load(
			"# top\ntools: &d\n  discoveryMode: all\n  x: 1\nmcp:\n  # why merged\n  <<: *d # note\n  x: 3\n  discoveryMode: auto\nretry:\n  enabled: true # r\n",
		);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readYaml(box.configPath)).toMatchObject({
			tools: { x: 1 },
			mcp: { x: 3 },
			retry: { enabled: false },
		});
		const text = await readText();
		for (const comment of ["# top", "# why merged", "# note", "# r"]) expect(text).toContain(comment);
	});

	it("keeps the comments of a merge key in a block that ends up empty", async () => {
		const settings = await load(
			"tools: &d\n  discoveryMode: all\nmcp:\n  # why merged\n  <<: *d # note\nretry:\n  enabled: true\n",
		);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readYaml(box.configPath)).toEqual({ tools: {}, mcp: {}, retry: { enabled: false } });
		const text = await readText();
		for (const comment of ["# why merged", "# note"]) expect(text).toContain(comment);
	});

	it("keeps the comments inside a list of merges, and those after the last entry", async () => {
		const settings = await load(
			"tools: &d\n  discoveryMode: all\nmcp:\n  x: 3 # x\n  y: 4\n  discoveryMode: auto\n  # why merged\n  <<:\n    - *d # one\n    - y: 1 # two\n",
		);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readYaml(box.configPath)).toMatchObject({ mcp: { x: 3, y: 4 }, retry: { enabled: false } });
		const text = await readText();
		for (const comment of ["# x", "# why merged", "# one", "# two"]) expect(text).toContain(comment);
	});

	// Of two model patterns with equal length, the first one in the record wins.
	const variants = 'base: &base # shared\n  gpt: patch # one\n  "5.2": replace\n  zzz: patch\nedit:\n  modelVariants:';
	it("keeps the order of the entries left when it deletes one a merge key supplies", async () => {
		const settings = await load(`${variants}\n    <<: *base # note\n    kimi: replace\n    gpt: patch # own\n`);
		cfgEditModelVariants.setEntry(settings, "zzz", undefined);
		expect(editVariantForModel(settings, "openai/gpt-5.2")).toBe("replace");
		await settings.flush();
		const text = await readText();
		for (const comment of ["# shared", "# one", "# note", "# own"]) expect(text).toContain(comment);

		resetSettingsForTest();
		const reloaded = await load(text);
		expect(Object.keys(cfgEditModelVariants.get(reloaded))).toEqual(["5.2", "gpt", "kimi"]);
		expect(editVariantForModel(reloaded, "openai/gpt-5.2")).toBe("replace");
	});

	for (const [place, copy] of [
		["below", "  o: *b # three\n  n:\n    <<: *a # four\n"],
		["beside", "  o: *b # three\n  <<: *a # four\n"],
		["inside", "  o: *b # three\n  <<: *c # four\n"],
	] as const) {
		it(`keeps the comments when a removed block that merged a part of itself is merged again ${place} that part`, async () => {
			const settings = await load(
				`# top\n\ninspect_image: &a\n  o: &b\n    m: *a # one\n    i: 1\n    e: 4\n  <<: *b # two\n  e: 2\n  i: 5\n  c: &c\n    <<: *b # five\n    e: 3\ncopy:\n${copy}retry:\n  enabled: true # why\n`,
			);
			cfgRetryEnabled.set(settings, false);
			await settings.flush();
			expect(await readYaml(box.configPath)).toMatchObject({
				copy: { o: { i: 1, e: 4 } },
				retry: { enabled: false },
			});
			const text = await readText();
			for (const comment of ["# top", "# one", "# two", "# three", "# four", "# five", "# why"]) {
				expect(text).toContain(comment);
			}
		});
	}

	it("keeps the comments of a shared value when a save moves its alias above it", async () => {
		const settings = await load(
			"edit:\n  modelVariants:\n    gpt: &p patch # one\n    kimi: *p # two\n    zzz: replace # three\n",
		);
		cfgEditModelVariants.set(settings, { kimi: "patch", gpt: "patch", zzz: "patch" });
		await settings.flush();
		expect(await readText()).toBe(
			"edit:\n  modelVariants:\n    kimi: &p patch # two\n    gpt: patch # one\n    zzz: patch # three\n",
		);
	});

	it("keeps the comments of a shared value when writing out a merge key moves its alias above it", async () => {
		const settings = await load(
			"# top\ntools: &d\n  discoveryMode: all\n  b: 1\nmcp:\n  <<: *d # note\n  a: &p { x: 1 } # one\n  b: *p # two\n  discoveryMode: auto\nretry:\n  enabled: true # r\n",
		);
		cfgRetryEnabled.set(settings, false);
		await settings.flush();
		expect(await readText()).toBe(
			"# top\ntools:\n  b: 1\nmcp:\n  # note\n  b: &p { x: 1 } # two\n  a: *p # one\nretry:\n  enabled: false # r\n",
		);
	});

	for (const [shared, rest] of [
		["an alias", " *base # note\n"],
		["a merge key", "\n    <<: *base # note\n"],
	] as const) {
		it(`saves the new order of a record that ${shared} supplies`, async () => {
			const settings = await load(variants + rest);
			cfgEditModelVariants.set(settings, { zzz: "replace", gpt: "patch", "5.2": "replace" });
			await settings.flush();
			const text = await readText();
			for (const comment of ["# shared", "# one", "# note"]) expect(text).toContain(comment);

			resetSettingsForTest();
			const reloaded = await load(text);
			expect(Object.keys(cfgEditModelVariants.get(reloaded))).toEqual(["zzz", "gpt", "5.2"]);
			expect(await readYaml(box.configPath)).toHaveProperty("base", {
				gpt: "patch",
				"5.2": "replace",
				zzz: "patch",
			});
		});
	}
});
