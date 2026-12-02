import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { type RawSettings, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgThemeDark } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskDisabledAgents } from "@oh-my-pi/pi-coding-agent/task/settings";
import { acquireFileLock } from "@oh-my-pi/pi-utils";
import { readYaml, useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";

const chains = (fallbackChains: Record<string, string[]>) => ({ retry: { fallbackChains } });
const OLD = chains({ slow: ["old/slow"], smol: ["old/smol"] });
const FINAL = { slow: ["final/slow"], smol: ["final/smol"] };

describe("Settings config.yml writes", () => {
	const box = useSettingsSandbox();
	const readConfig = () => readYaml(box.configPath);

	async function load(config: RawSettings, overlay: RawSettings = {}): Promise<Settings> {
		const overlayPath = box.path("overlay.yml");
		await writeYaml(box.configPath, config);
		await writeYaml(overlayPath, overlay);
		return Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd, configFiles: [overlayPath] });
	}

	// Editing one entry persists only that entry: entries a `--config` overlay supplies stay out of config.yml.
	it.each([
		{ base: "absent", config: {} },
		{ base: "malformed as a list", config: { retry: { fallbackChains: [] } } },
	])("persists one fallback chain without the overlay's chains when the record is $base", async ({ config }) => {
		const settings = await load(config, chains({ smol: ["overlay/cheap"] }));
		cfgRetryFallbackChains.setEntry(settings, "slow", ["user/slow"]);
		await settings.flush();

		expect(await readConfig()).toEqual(chains({ slow: ["user/slow"] }));
		expect(cfgRetryFallbackChains.get(settings)).toEqual({ smol: ["overlay/cheap"], slow: ["user/slow"] });
	});

	it("addresses a dotted record key exactly, across an external edit, and deletes it on undefined", async () => {
		const settings = await load(chains({ slow: ["user/slow"] }));
		cfgRetryFallbackChains.setEntry(settings, "openai/gpt-5.4", ["openai/gpt-5.4-mini"]);
		// Another process edits config.yml before the save merges this write into it.
		await writeYaml(box.configPath, { temperature: 0.3, ...chains({ slow: ["user/slow"] }) });
		await settings.flush();
		expect(await readConfig()).toEqual({
			temperature: 0.3,
			...chains({ slow: ["user/slow"], "openai/gpt-5.4": ["openai/gpt-5.4-mini"] }),
		});

		cfgRetryFallbackChains.setEntry(settings, "openai/gpt-5.4", undefined);
		await settings.flush();
		expect(await readConfig()).toEqual({ temperature: 0.3, ...chains({ slow: ["user/slow"] }) });
		expect(cfgRetryFallbackChains.get(settings)).toEqual({ slow: ["user/slow"] });
	});

	it("saves a whole-record write made while a save of one of its entries waits for the config lock", async () => {
		const settings = await load(OLD);
		cfgRetryFallbackChains.setEntry(settings, "slow", ["intermediate/slow"]);
		const lock = await acquireFileLock(box.configPath);
		// This save captures the entry write, then cannot read config.yml before the whole record is set.
		const entrySave = settings.flush();
		cfgRetryFallbackChains.set(settings, FINAL);
		lock.release();
		await entrySave;
		await settings.flush();

		expect(await readConfig()).toEqual(chains(FINAL));
	});

	it.each([
		{
			edited: "another setting",
			external: { temperature: 0.3, ...OLD },
			saved: { temperature: 0.3, ...chains(FINAL) },
		},
		{
			edited: "an entry only the whole-record write sets",
			external: chains({ slow: ["old/slow"], smol: ["external/smol"] }),
			saved: chains({ slow: ["final/slow"], smol: ["external/smol"] }),
		},
	])(
		"merges an entry write and a later whole-record write with an external edit of $edited",
		async ({ external, saved }) => {
			const settings = await load(OLD);
			cfgRetryFallbackChains.setEntry(settings, "slow", ["intermediate/slow"]);
			cfgRetryFallbackChains.set(settings, FINAL);
			await writeYaml(box.configPath, external);
			await settings.flush();

			expect(await readConfig()).toEqual(saved);
		},
	);

	it("changes the persisted agent list by the toggled item only while an overlay supplies the list", async () => {
		const settings = await load({ task: { disabledAgents: ["reviewer"] } }, { task: { disabledAgents: ["scout"] } });
		cfgTaskDisabledAgents.setMember(settings, "dev", { member: true });
		cfgTaskDisabledAgents.setMember(settings, "reviewer", { member: false });
		await settings.flush();

		expect(await readConfig()).toEqual({ task: { disabledAgents: ["dev"] } });
	});

	// A no-op write must not rewrite config.yml: each rewrite wakes every other process watching the file.
	function snapshotConfig(): { text: string; mtimeMs: number } {
		const past = new Date(Date.now() - 3_600_000);
		fs.utimesSync(box.configPath, past, past);
		return { text: fs.readFileSync(box.configPath, "utf8"), mtimeMs: fs.statSync(box.configPath).mtimeMs };
	}

	it("skips a save that leaves config.yml unchanged, while a real change still writes", async () => {
		const settings = await load({});
		cfgThemeDark.set(settings, "anthracite");
		cfgRetryFallbackChains.setEntry(settings, "slow", ["user/slow"]);
		settings.setModelRole("default", "openai/gpt-5");
		await settings.flush();
		const before = snapshotConfig();

		// Re-set persisted values, and change and revert one before the debounced save runs.
		cfgRetryFallbackChains.setEntry(settings, "slow", ["user/slow"]);
		settings.setModelRole("default", "openai/gpt-5");
		settings.setModelRole("absent-role", undefined);
		cfgThemeDark.set(settings, "titanium");
		cfgThemeDark.set(settings, "anthracite");
		await settings.flush();
		expect(fs.readFileSync(box.configPath, "utf8")).toBe(before.text);
		expect(fs.statSync(box.configPath).mtimeMs).toBe(before.mtimeMs);

		cfgThemeDark.set(settings, "titanium");
		await settings.flush();
		expect(fs.statSync(box.configPath).mtimeMs).toBeGreaterThan(before.mtimeMs);
		expect(await readConfig()).toMatchObject({ theme: { dark: "titanium" } });
	});
});
