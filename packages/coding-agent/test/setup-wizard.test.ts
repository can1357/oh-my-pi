import { afterEach, beforeEach, describe, expect, it, mock, vi } from "bun:test";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as updateCli from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import { runOnboardingSetup } from "@oh-my-pi/pi-coding-agent/commands/setup";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgSetupVersion,
	cfgSteeringTarget,
	cfgSymbolPreset,
	cfgThemeDark,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	acknowledgeDefaultIfTracked,
	ALL_SCENES,
	CURRENT_SETUP_VERSION,
	createSetupHost,
	DEFAULT_CHANGES,
	type DefaultChange,
	hasPendingDefaultChanges,
	readSeenDefaults,
	recordSeenDefault,
	runDefaultChangePrompts,
	runSetupWizard,
	type SetupScene,
	selectDefaultChangeScenes,
	selectSetupScenes,
} from "@oh-my-pi/pi-coding-agent/modes/setup";
import { getSeenDefaultsPath, TempDir } from "@oh-my-pi/pi-utils";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { sttClient } from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import { getSttModelSpec, type SttModelKey } from "@oh-my-pi/pi-coding-agent/stt/models";
import { getTinyLocalModelSpec, type TinyLocalModelKey } from "@oh-my-pi/pi-coding-agent/tiny/models";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import type { SceneResult, SetupHost } from "../src/ui/setup/types";
import { findProblems } from "../scripts/setting-defaults";
import { fakeHost } from "./ui/setup/host";
import { galleryStatusFacts, galleryStatusSettings } from "../src/cli/gallery-fixtures/status-facts";
import { changedDefaultScene } from "../src/ui/setup/scenes/changed-default";
import { SetupWizard, type SetupWizardModel } from "../src/ui/setup/wizard";
import type { SetupSceneSelectionOptions } from "../src/modes/view-model/setup/wizard";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

function fakeContextWithConfiguredModel(): InteractiveModeContext {
	return {
		session: {
			modelRegistry: {
				getAvailable: () => [{ provider: "configured", id: "model" }],
			},
		},
	} as unknown as InteractiveModeContext;
}

function testScene(id: string, minVersion: number, mount?: SetupScene["mount"]): SetupScene {
	return {
		id,
		title: id,
		subtitle: "",
		step: id,
		minVersion,
		mount: mount ?? (() => ({ body: jsx("text", { spans: [{ t: id }] }) })),
	};
}

async function withScene<T>(
	id: string,
	host: SetupHost,
	run: (term: LayerTerminal, finished: Promise<SceneResult>, mount: () => void) => Promise<T>,
): Promise<T> {
	const { promise, resolve } = Promise.withResolvers<SceneResult>();
	const scene = ALL_SCENES.find(candidate => candidate.id === id)!;
	const view = scene.mount({ host, finish: resolve, maxLines: signal<number | undefined>(undefined) });
	const term = mountLayer(() => view.body);
	try {
		const root = term.term.surface.layer()[0];
		if (root) term.term.focus(view.focusTarget?.(root) ?? root);
		return await run(term, promise, () => view.onMount?.());
	} finally {
		term.dispose();
		view.dispose?.();
	}
}

describe("setup wizard scene selection", () => {
	// Tests run from a source checkout, which never updates itself; pin a self-updating install.
	beforeEach(() => {
		vi.spyOn(updateCli, "canSelfUpdate").mockResolvedValue(true);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	const ctx = fakeContextWithConfiguredModel();
	const mounted = (version: number, gates: SetupSceneSelectionOptions) =>
		selectSetupScenes(version, ALL_SCENES, ctx, gates);

	it("runs only scenes newer than the stored version and stops at the current version", async () => {
		const scenes = [testScene("v1", 1), testScene("v2", 2)];
		const selected = await selectSetupScenes(1, scenes, ctx, { isTTY: true });
		expect(selected.map(scene => scene.id)).toEqual(["v2"]);
		expect(CURRENT_SETUP_VERSION).toBe(Math.max(...ALL_SCENES.map(scene => scene.minVersion)));
		expect(await mounted(CURRENT_SETUP_VERSION, { isTTY: true })).toEqual([]);
		expect(await mounted(0, { isTTY: true })).toEqual([...ALL_SCENES]);
	});

	it.each([
		{ isTTY: false },
		{ isTTY: true, resuming: true },
		{ isTTY: true, skipEnv: "1" },
		{ isTTY: true, setupWizardEnabled: false },
	])("does not start setup when gated: %j", async gates => {
		expect(await mounted(0, gates)).toEqual([]);
	});

	it("force bypasses version and user skip gates, not the TTY requirement", async () => {
		const gates = { setupWizardEnabled: false, skipEnv: "1", resuming: true, force: true };
		expect(await mounted(CURRENT_SETUP_VERSION, { ...gates, isTTY: true })).toEqual([...ALL_SCENES]);
		expect(await mounted(0, { ...gates, isTTY: false })).toEqual([]);
	});

	it("skips the auto-update question where omp cannot update itself (Tern, Nix, a source checkout)", async () => {
		vi.spyOn(updateCli, "canSelfUpdate").mockResolvedValue(false);
		const scenes = await mounted(0, { isTTY: true });
		expect(scenes.map(scene => scene.id)).toEqual(
			ALL_SCENES.map(scene => scene.id).filter(id => id !== "auto-update"),
		);
	});

	it("drops the glyph scene once the terminal renders omp's bundled icons in-band", async () => {
		const capabilities = terminalSession.terminalCapabilities();
		vi.spyOn(terminalSession, "terminalCapabilities").mockReturnValue({ ...capabilities, glyphs: true });
		const scenes = await mounted(0, { isTTY: true });
		expect(scenes.map(scene => scene.id)).toEqual(
			ALL_SCENES.map(scene => scene.id).filter(id => id !== "glyph-mode"),
		);
	});
});

describe("setup wizard model selection", () => {
	const CUSTOM_MODEL: Model = buildModel({
		id: "minimax-m3",
		name: "MiniMax M3",
		api: "openai-completions",
		provider: "spark",
		baseUrl: "http://127.0.0.1:8000/v1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 32_000,
	});

	async function pickModelDuringSetup(settings: Settings): Promise<string> {
		let available: Model[] = [];
		const setModel = mock(
			async (
				selected: Model,
				role: string,
				options?: { selector?: string; persist?: boolean },
			): Promise<{ switched: boolean }> => {
				if (options?.persist) {
					settings.setModelRole(role, options.selector ?? `${selected.provider}/${selected.id}`);
				}
				return { switched: true };
			},
		);
		const refreshed = Promise.withResolvers<void>();
		const host = createSetupHost({
			settings,
			session: {
				model: undefined,
				modelRegistry: {
					getAvailable: () => available,
					getAll: () => available,
					refresh: async (strategy: string) => {
						if (strategy === "online-if-uncached") available = [CUSTOM_MODEL];
						refreshed.resolve();
					},
				},
				setModel,
				effectiveServiceTier: () => undefined,
			},
		} as unknown as InteractiveModeContext);
		return withScene("model", host, async (term, finished, mount) => {
			expect(term.text()).not.toContain("minimax-m3");
			mount();
			await refreshed.promise;
			await Promise.resolve();
			expect(term.text()).toContain("minimax-m3");
			term.handleInput("\r");
			return finished;
		});
	}

	it.each(["global", "project"] as const)("discovers an uncached model and saves it to %s storage", async storage => {
		const settings = Settings.isolated({ modelRoleStorage: storage });
		expect(await pickModelDuringSetup(settings)).toBe("done");
		const selected = "spark/minimax-m3";
		expect(settings.getGlobalModelRole("default")).toBe(storage === "global" ? selected : undefined);
		expect(settings.getProjectModelRole("default")).toBe(storage === "project" ? selected : undefined);
	});
});

describe("changed default questions", () => {
	const copy = { about: "About it.", before: "Answers aside.", now: "Steers the run.", why: "Asks freely." };
	const changes: DefaultChange[] = [{ setting: cfgSteeringTarget, previous: "aside", text: copy }];
	const pending = (settings: Settings, gates: SetupSceneSelectionOptions = {}) =>
		selectDefaultChangeScenes(settings, { isTTY: true, ...gates }, changes);
	/** Settings of a user who chose `steer` themselves. */
	const withAside = (): Settings => {
		const settings = Settings.isolated();
		cfgSteeringTarget.set(settings, "aside");
		return settings;
	};

	async function answer(
		settings: Settings,
		act: (term: LayerTerminal) => void,
		maxLines?: number,
		scene?: SetupScene,
	): Promise<SceneResult> {
		const target = scene ?? (await pending(settings))[0];
		const { promise, resolve } = Promise.withResolvers<SceneResult>();
		const host = createSetupHost({ settings, session: {} } as unknown as InteractiveModeContext);
		const view = target!.mount({ host, finish: resolve, maxLines: signal(maxLines) });
		const term = mountLayer(() => view.body);
		try {
			term.term.focus(term.term.surface.layer()[0]!);
			act(term);
			return await promise;
		} finally {
			term.dispose();
		}
	}

	it("shows every shipped blurb whole, reason included, on an 80x24 terminal", async () => {
		const settings = Settings.isolated();
		// What the wizard frame leaves a scene at 80x24.
		const [columns, rows] = [72, 10];
		for (const { setting, previous, text } of DEFAULT_CHANGES) {
			if ("unannounced" in text) continue;
			// `before` shows when the user's own value is the old default.
			const scene = changedDefaultScene({
				setting,
				current: previous,
				previous,
				copy: text,
				useDefault: async () => {},
			});
			const tooLong = `${setting.id}: shorten its texts`;
			// The frame cuts the title and `about` to one row each.
			expect(Math.max(Bun.stringWidth(scene.title), Bun.stringWidth(text.about)), tooLong).toBeLessThanOrEqual(76);
			await answer(
				settings,
				term => {
					const shown = term.text(columns).replace(/\s+/g, " ");
					expect(shown, tooLong).toContain(text.why);
					for (const detail of [text.before, text.now]) {
						expect(shown, tooLong).toContain(detail.split(" ").at(-1)!);
					}
					term.press("escape");
				},
				rows,
				scene,
			);
		}
	});

	it("has a valid entry for every default that differs from the last release", () => {
		expect(findProblems()).toEqual([]);
		const snapshot = { defaults: { steeringTarget: "aside" } };
		// Missing entry for a changed default.
		expect(findProblems([], snapshot)).toHaveLength(1);
		// Wrong `previous` on the first new entry.
		expect(findProblems([{ setting: cfgSteeringTarget, previous: "wrong", text: copy }], snapshot)).toHaveLength(1);
		// Stale entry whose latest `previous` matches the current default.
		expect(
			findProblems(
				[
					{ setting: cfgSteeringTarget, previous: "aside", text: copy },
					{ setting: cfgSteeringTarget, previous: "steer", text: copy },
				],
				snapshot,
			).some(problem => problem.includes("stale")),
		).toBe(true);
		// Consecutive duplicate `previous` entries.
		expect(
			findProblems(
				[
					{ setting: cfgSteeringTarget, previous: "aside", text: copy },
					{ setting: cfgSteeringTarget, previous: "aside", text: copy },
				],
				snapshot,
			).some(problem => problem.includes("duplicate")),
		).toBe(true);
	});

	it("tracks seen defaults per setting, decoupled from setupVersion and fresh installs", async () => {
		const fresh = Settings.isolated();
		expect(await pending(fresh)).toEqual([]);
		expect(await hasPendingDefaultChanges(fresh, changes)).toBe(false);

		// A user with setupVersion 0 who already has a configured global value still gets prompted,
		// including when resuming a session (-c/-r/--fork/autoResume).
		const settings = withAside();
		expect(cfgSetupVersion.get(settings)).toBe(0);
		expect(await pending(settings)).toHaveLength(1);
		expect(await pending(settings, { resuming: true })).toHaveLength(1);
		expect(await pending(settings, { isTTY: false })).toEqual([]);
		expect(await pending(settings, { skipEnv: "1" })).toEqual([]);
		expect(await pending(settings, { setupWizardEnabled: false })).toEqual([]);
		expect(await pending(settings, { setupWizardEnabled: false, skipEnv: "1", force: true })).toHaveLength(1);

		// Once the current default is recorded, the prompt does not repeat.
		await recordSeenDefault(settings, cfgSteeringTarget.id, cfgSteeringTarget.default);
		expect(await pending(settings)).toEqual([]);

		// Recording an older default still prompts for the newer default.
		await recordSeenDefault(settings, cfgSteeringTarget.id, "aside");
		expect(await pending(settings)).toHaveLength(1);

		// Interactive writes mark tracked defaults as seen for the current default.
		const manual = withAside();
		await acknowledgeDefaultIfTracked(manual, cfgSteeringTarget, changes);
		expect(await pending(manual)).toEqual([]);
	});

	it("persists seen defaults to seen-defaults.json without dirtying config.yml", async () => {
		await using dir = TempDir.createSync("omp-seen-defaults-");
		const agentDir = path.join(dir.path(), "agent");
		const projectDir = path.join(dir.path(), "project");
		const configPath = path.join(agentDir, "config.yml");
		const initialYaml = "steeringTarget: aside\n";
		await Bun.write(configPath, initialYaml);

		const first = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		const scenes = await pending(first);
		expect(scenes).toHaveLength(1);
		// Keeping leaves config.yml untouched and records seen-defaults.json.
		await answer(first, term => term.press("enter"), undefined, scenes[0]);
		expect(await Bun.file(configPath).text()).toBe(initialYaml);
		expect(await Bun.file(getSeenDefaultsPath(agentDir)).json()).toEqual({ steeringTarget: "steer" });

		// A fresh load against the same agentDir sees the state file and does not prompt again.
		const second = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		expect(await pending(second)).toEqual([]);
	});

	it("defers prompting while a higher layer shadows global config, without marking it seen", async () => {
		const settings = withAside();
		// Runtime override shadows global → deferred, not marked seen.
		cfgSteeringTarget.override(settings, "aside");
		expect(await pending(settings)).toEqual([]);
		expect((await readSeenDefaults(settings))[cfgSteeringTarget.id]).toBeUndefined();

		// Clearing the override makes global active again → prompts as expected.
		cfgSteeringTarget.clearOverride(settings);
		expect(await pending(settings)).toHaveLength(1);

		// Project config shadowing global also defers without marking seen.
		await using dir = TempDir.createSync("omp-shadow-defaults-");
		const agentDir = path.join(dir.path(), "agent");
		const projectDir = path.join(dir.path(), "project");
		await Bun.write(path.join(agentDir, "config.yml"), "steeringTarget: aside\n");
		await Bun.write(path.join(projectDir, ".omp", "config.yml"), "steeringTarget: aside\n");
		const shadowed = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		expect(await pending(shadowed)).toEqual([]);
		expect((await readSeenDefaults(shadowed))[cfgSteeringTarget.id]).toBeUndefined();
	});

	it("defaults multi-value settings to previous-only audience and supports explicit audience: any", async () => {
		const customTheme = Settings.isolated();
		cfgThemeDark.set(customTheme, "nord");
		const priorTheme = Settings.isolated();
		cfgThemeDark.set(priorTheme, "catppuccin");

		// Freeform string setting defaults to `"previous"`: custom "nord" is untouched, prior default "catppuccin" prompts.
		const defaultAudience: DefaultChange[] = [{ setting: cfgThemeDark, previous: "catppuccin", text: copy }];
		expect(await selectDefaultChangeScenes(customTheme, { isTTY: true }, defaultAudience)).toEqual([]);
		expect(await selectDefaultChangeScenes(priorTheme, { isTTY: true }, defaultAudience)).toHaveLength(1);

		// Explicit `audience: "any"` prompts custom values too, without claiming what the old default did.
		const anyAudience: DefaultChange[] = [
			{ setting: cfgThemeDark, previous: "catppuccin", text: copy, audience: "any" },
		];
		const [scene] = await selectDefaultChangeScenes(customTheme, { isTTY: true }, anyAudience);
		expect(scene).toBeDefined();
		await answer(
			customTheme,
			term => {
				expect(term.text(100)).toContain("nord");
				expect(term.text(100)).toContain("was catppuccin");
				expect(term.text(100)).toContain("Kept as your configured value.");
				expect(term.text(100)).not.toContain("Answers aside.");
				term.press("escape");
			},
			undefined,
			scene,
		);
		expect((await readSeenDefaults(customTheme))[cfgThemeDark.id]).toBe(cfgThemeDark.default);
	});

	it("compares accurately across chained changes and reverted defaults", async () => {
		const select = (settings: Settings, history: readonly DefaultChange[]) =>
			selectDefaultChangeScenes(settings, { isTTY: true }, history);

		// steer → aside → steer:
		const back = [
			{ setting: cfgSteeringTarget, previous: "aside", text: copy },
			{ setting: cfgSteeringTarget, previous: "steer", text: copy },
		];
		// User pinned `aside` while it was default: asks to move back to `steer`.
		expect(await select(withAside(), back)).toHaveLength(1);
		// User set a custom value under `audience: "any"` and never saw `catppuccin`: net default didn't change, so skip.
		const customTheme = Settings.isolated();
		cfgThemeDark.set(customTheme, "nord");
		const themeBounce: DefaultChange[] = [
			{ setting: cfgThemeDark, previous: cfgThemeDark.default, text: copy, audience: "any" },
			{ setting: cfgThemeDark, previous: "catppuccin", text: copy, audience: "any" },
		];
		expect(await select(customTheme, themeBounce)).toEqual([]);
		// User who had already acknowledged the middle default `catppuccin` DOES get prompted when it moves back.
		await recordSeenDefault(customTheme, cfgThemeDark.id, "catppuccin");
		expect(await select(customTheme, themeBounce)).toHaveLength(1);

		// Two changes missed (aside → between → steer): user on `aside` gets `aside`'s before copy and `steer`'s now copy.
		const twice = [
			{ setting: cfgSteeringTarget, previous: "aside", text: copy },
			{
				setting: cfgSteeringTarget,
				previous: "between",
				text: { ...copy, before: "Never seen.", now: "Latest." },
			},
		];
		const settings = withAside();
		const scenes = await select(settings, twice);
		expect(scenes).toHaveLength(1);
		await answer(
			settings,
			term => {
				expect(term.text(100)).toContain("Answers aside.");
				expect(term.text(100)).toContain("Latest.");
				expect(term.text(100)).not.toContain("Never seen.");
				term.press("escape");
			},
			undefined,
			scenes[0],
		);
	});

	it("stays silent about an unannounced change, and never describes a default from before it", async () => {
		const settings = withAside();
		const unsafe: DefaultChange = {
			setting: cfgSteeringTarget,
			previous: "unsafe",
			text: { unannounced: "It was unsafe." },
		};
		const later: DefaultChange = { setting: cfgSteeringTarget, previous: "aside", text: copy };
		expect(await selectDefaultChangeScenes(settings, { isTTY: true }, [unsafe])).toEqual([]);
		const [scene] = await selectDefaultChangeScenes(settings, { isTTY: true }, [unsafe, later]);
		await answer(
			settings,
			term => {
				expect(term.text(100)).toContain("was aside");
				expect(term.text(100)).not.toContain("unsafe");
				term.press("escape");
			},
			undefined,
			scene,
		);
	});

	it("skips unconfigured settings and settings already matching the new default", async () => {
		const onDefaults = Settings.isolated();
		expect(await pending(onDefaults)).toEqual([]);
		// Only this run overrides it: their config still follows the default.
		cfgSteeringTarget.override(onDefaults, "aside");
		expect(await pending(onDefaults)).toEqual([]);

		const already = Settings.isolated();
		cfgSteeringTarget.set(already, "steer");
		expect(await pending(already)).toEqual([]);
	});

	it("drops the user's value for the new default, leaves it alone when kept or skipped, and records seen defaults", async () => {
		for (const key of ["2", "right", "down"]) {
			const settings = withAside();
			expect(await answer(settings, term => term.press(key, "enter"))).toBe("done");
			expect(settings.globalValue(cfgSteeringTarget)).toBeUndefined();
			expect(cfgSteeringTarget.get(settings)).toBe("steer");
			expect((await readSeenDefaults(settings))[cfgSteeringTarget.id]).toBe("steer");
			expect(await pending(settings)).toEqual([]);
		}

		for (const [key, result] of [
			["enter", "done"],
			["escape", "skipped"],
		] as const) {
			const settings = withAside();
			expect(await answer(settings, term => term.press(key))).toBe(result);
			expect(settings.globalValue(cfgSteeringTarget)).toBe("aside");
			expect((await readSeenDefaults(settings))[cfgSteeringTarget.id]).toBe("steer");
			expect(await pending(settings)).toEqual([]);
		}
	});

	it("sets the cards side by side, stacks them when narrow, and keeps both choices when rows run short", async () => {
		const sameRow = (term: LayerTerminal, width: number) =>
			term.lines(width).some(line => line.includes("New default") && line.includes("Your setting"));
		await answer(withAside(), term => {
			expect(sameRow(term, 100)).toBe(true);
			expect(sameRow(term, 50)).toBe(false);
			expect(term.text(50)).toContain("Answers aside.");
			term.press("enter");
		});
		await answer(
			withAside(),
			term => {
				expect(term.text(100)).toContain("steer");
				expect(term.text(100)).toContain("aside");
				expect(term.text(100)).not.toContain("Answers aside.");
				term.press("enter");
			},
			3,
		);
	});

	it("runs default-change prompts without modifying setupVersion or replaying the welcome intro", async () => {
		const settings = withAside();
		cfgSetupVersion.set(settings, 2);
		const playWelcomeIntro = mock(() => {});
		const theme = ALL_SCENES.find(scene => scene.id === "theme")!;
		const ctx = {
			settings,
			playWelcomeIntro,
			shell: { native: () => true },
			statusLine: { refresh: () => {} },
			updateEditorBorderColor: () => {},
		} as unknown as InteractiveModeContext;
		await runDefaultChangePrompts(ctx, [theme]);
		expect(cfgSetupVersion.get(settings)).toBe(2);
		expect(playWelcomeIntro).not.toHaveBeenCalled();
	});
});

describe("setup wizard persistence", () => {
	it.each([false, true])("records completion and plays the intro only when requested: %s", async complete => {
		const settings = Settings.isolated();
		const playWelcomeIntro = mock(() => {});
		const theme = ALL_SCENES.find(scene => scene.id === "theme")!;
		const ctx = {
			settings,
			playWelcomeIntro,
			shell: { native: () => true },
			statusLine: { refresh: () => {} },
			updateEditorBorderColor: () => {},
		} as unknown as InteractiveModeContext;
		await runSetupWizard(ctx, [theme], complete ? undefined : { markComplete: false, playWelcomeIntro: false });
		expect(cfgSetupVersion.get(settings)).toBe(complete ? CURRENT_SETUP_VERSION : 0);
		expect(playWelcomeIntro).toHaveBeenCalledTimes(complete ? 1 : 0);
	});
});

describe("setup wizard mouse wheel", () => {
	function mountWizard(scene: SetupScene): {
		model: SetupWizardModel;
		term: LayerTerminal;
	} {
		let model: SetupWizardModel | undefined;
		const host = createSetupHost({
			settings: Settings.isolated(),
		} as unknown as InteractiveModeContext);
		const term = mountLayer(
			() =>
				SetupWizard({
					host,
					scenes: [scene],
					version: "0.0.0",
					now: () => 0,
					rows: () => 24,
					onDone: () => {},
					ref: m => {
						model = m;
					},
				}),
			{ columns: 80, rows: 24 },
		);
		if (!model) throw new Error("Setup wizard did not hand out its model");
		model.skipSplash();
		term.render();
		return { model, term };
	}

	it.each([false, true])("only synthesizes arrow keys when the scene does not handle the wheel: %s", handlesWheel => {
		const wheel: number[] = [];
		const keys: string[] = [];
		const { model, term } = mountWizard(
			testScene("scrollable", 1, () => ({
				body: jsx("col", {
					onKey: (key: { id: string }) => {
						keys.push(key.id);
						return true;
					},
					children: jsx("text", { spans: [{ t: "scrollable" }] }),
				}),
				wheel: handlesWheel ? delta => void wheel.push(delta) : undefined,
			})),
		);
		try {
			model.wheel(-1);
			model.wheel(1);
			expect(wheel).toEqual(handlesWheel ? [-1, 1] : []);
			expect(keys).toEqual(handlesWheel ? [] : ["up", "down"]);
		} finally {
			term.dispose();
		}
	});
});

describe("setup wizard glyph scene", () => {
	it("lists Nerd Font first and commits the chosen preset", async () => {
		const settings = Settings.isolated();
		const host = createSetupHost({ settings } as InteractiveModeContext);
		// The preview restyles the whole UI; record it without switching the shared theme.
		const preview = vi.fn();
		const fixture = Object.assign(Object.create(host) as SetupHost, { previewSymbolPreset: preview });
		await withScene("glyph-mode", fixture, async (term, finished) => {
			term.handleInput("1");
			expect(preview).toHaveBeenLastCalledWith("nerd");
			term.handleInput("\r");
			expect(await finished).toBe("done");
			expect(cfgSymbolPreset.get(settings)).toBe("nerd");
		});
	});
});

describe("setup wizard local models scene", () => {
	const localModels = [
		{ id: "tiny", label: "LFM2.5 230M", size: "214 MB", purpose: "session titles", downloaded: false },
		{ id: "tts", label: "Phonon 31M", size: "68 MB", purpose: "spoken replies", downloaded: false },
		{ id: "stt", label: "Whisper", size: "77 MB", purpose: "dictation", downloaded: true },
	];

	async function run(keys: readonly string[]) {
		const listed = Promise.resolve(localModels);
		const host = { ...fakeHost(), listLocalModels: () => listed };
		return withScene("local-models", host, async (term, finished, mount) => {
			mount();
			// The scene awaits this same resolved list before it shows the models.
			await listed;
			for (const key of keys) term.handleInput(key);
			return { result: await finished, events: host.events };
		});
	}

	it.each([
		{ keys: ["\r"], how: "Enter with nothing selected" },
		{ keys: ["\x1b"], how: "Escape" },
		{ keys: [" ", " ", "\r"], how: "Enter after deselecting" },
		{ keys: [" ", "\x1b"], how: "Escape with a selection" },
		{ keys: ["\x1b[A", " ", "\r"], how: "picking a model that is already downloaded" },
	])("downloads nothing on $how", async ({ keys }) => {
		expect(await run(keys)).toEqual({ result: "skipped", events: [] });
	});

	it("downloads exactly the selected models", async () => {
		expect(await run(["\x1b[B", " ", "\r"])).toEqual({ result: "done", events: ["downloadLocalModels tts"] });
	});
});

describe("setup wizard local model offers", () => {
	const CLOUD = "xai-oauth/grok-voice-transcribe-2.0";
	let authStorage: AuthStorage;

	beforeEach(() => {
		authStorage = createInMemoryAuthStorage();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
	});

	/** A setup host whose `role` has `value` and `fallbacks`; an undefined one is left unset. */
	function hostFor(role: "dictation" | "tiny", value?: string, fallbacks?: string[]): SetupHost {
		const settings = Settings.isolated({
			...(value !== undefined && { modelRoles: { [role]: value } }),
			...(fallbacks && { "retry.fallbackChains": { [role]: fallbacks } }),
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		return createSetupHost({ settings, session: { modelRegistry } } as unknown as InteractiveModeContext);
	}

	it.each<{ config: string; value?: string; fallbacks?: string[]; key: SttModelKey }>([
		{
			config: "the first model of a list",
			value: "local/nemotron-streaming-en-0.6b,local/whisper-base",
			fallbacks: [],
			key: "nemotron-streaming-en-0.6b",
		},
		{
			config: "the local fallback of a cloud model",
			value: CLOUD,
			fallbacks: ["local/whisper-base"],
			key: "whisper-base",
		},
		{
			config: "the local model after a cloud one in a list",
			value: `${CLOUD},local/whisper-small`,
			fallbacks: [],
			key: "whisper-small",
		},
		{ config: "the default without a local model", value: CLOUD, fallbacks: [], key: "fluid-speech-pro" },
		{ config: "the default without a dictation role", key: "fluid-speech-pro" },
	])("offers and downloads $config for dictation", async ({ value, fallbacks, key }) => {
		const download = vi.spyOn(sttClient, "downloadModel").mockResolvedValue({ ok: false });
		const host = hostFor("dictation", value, fallbacks);
		const offer = (await host.listLocalModels()).find(({ id }) => id === "stt");
		const spec = getSttModelSpec(key)!;
		expect(offer).toMatchObject({ label: spec.label, size: spec.sizeHint });
		host.downloadLocalModels(["stt"]);
		expect(download.mock.calls.map(([modelKey]) => modelKey)).toEqual([key]);
	});

	it.each<{ config: string; value?: string; fallbacks?: string[]; key: TinyLocalModelKey }>([
		{ config: "the configured model", value: "local/lfm2.5-350m", key: "lfm2.5-350m" },
		{
			config: "the local fallback of a cloud model",
			value: "anthropic/claude-haiku-4-5",
			fallbacks: ["local/falcon-h1-90m"],
			key: "falcon-h1-90m",
		},
		{ config: "the default without a tiny role", key: "lfm2.5-230m" },
	])("offers and downloads $config for session titles", async ({ value, fallbacks, key }) => {
		const download = vi.spyOn(tinyTitleClient, "downloadModel").mockResolvedValue({ ok: false });
		const host = hostFor("tiny", value, fallbacks);
		const offer = (await host.listLocalModels()).find(({ id }) => id === "tiny");
		expect(offer?.label).toBe(getTinyLocalModelSpec(key)!.label);
		host.downloadLocalModels(["tiny"]);
		expect(download.mock.calls.map(([modelKey]) => modelKey)).toEqual([key]);
	});

	it("offers the local title model that only the default fallback chain names", async () => {
		authStorage.keys.setRuntime("anthropic", "test-key");
		const settings = Settings.isolated({
			modelRoles: { tiny: "anthropic/claude-haiku-4-5" },
			"retry.fallbackChains": { default: ["local/lfm2.5-350m"] },
		});
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		const host = createSetupHost({ settings, session: { modelRegistry } } as unknown as InteractiveModeContext);
		const offer = (await host.listLocalModels()).find(({ id }) => id === "tiny");
		expect(offer?.label).toBe(getTinyLocalModelSpec("lfm2.5-350m")!.label);
	});

	it("downloads the offered model even when the role changes before the pick", async () => {
		const download = vi.spyOn(sttClient, "downloadModel").mockResolvedValue({ ok: false });
		const settings = Settings.isolated({ modelRoles: { dictation: "local/whisper-base" } });
		const modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		const host = createSetupHost({ settings, session: { modelRegistry } } as unknown as InteractiveModeContext);
		await host.listLocalModels();
		settings.setModelRole("dictation", "local/whisper-large-v3-turbo");
		host.downloadLocalModels(["stt"]);
		expect(download.mock.calls.map(([modelKey]) => modelKey)).toEqual(["whisper-base"]);
	});

	it("offers no model for session titles when this computer cannot run the configured one", async () => {
		const offers = await hostFor("tiny", "local/qwen3-1.7b").listLocalModels();
		expect(offers.map(({ id }) => id)).not.toContain("tiny");
	});
});

describe("setup wizard composer scene", () => {
	it("previews each layout with the session's status line where that layout puts it", async () => {
		const host = createSetupHost({
			settings: Settings.isolated(),
			statusLine: {
				settings: () => galleryStatusSettings(["model"], ["session_name"]),
				// First-run sessions have no title yet: the preview stands one in.
				facts: () => galleryStatusFacts({ sessionName: undefined }),
			},
		} as unknown as InteractiveModeContext);
		await withScene("composer-shape", host, async term => {
			const aroundPrompt = (): { above: string; below: string } => {
				const rows = term.lines();
				const prompt = rows.findIndex(row => row.includes("Ask anything"));
				return { above: rows[prompt - 1] ?? "", below: rows[prompt + 1] ?? "" };
			};

			// Status Band: directly above the prompt.
			expect(aroundPrompt().above).toContain("Sonnet 4.5");
			// Borderless: in a bar under it, with the title the band leaves out.
			term.handleInput("5");
			expect(aroundPrompt().above).not.toContain("Sonnet 4.5");
			expect(aroundPrompt().below).toMatch(/Sonnet 4\.5.*\bomp\b/);
		});
	});
});

describe("omp setup onboarding trigger", () => {
	it("starts the normal interactive command with forced setup wizard", async () => {
		let forceSetupWizard: boolean | undefined;
		await runOnboardingSetup({
			stdinIsTTY: true,
			stdoutIsTTY: true,
			runRoot: async (_parsed, _rawArgs, deps) => {
				forceSetupWizard = deps?.forceSetupWizard;
			},
		});
		expect(forceSetupWizard).toBe(true);
	});

	it("rejects onboarding setup without an interactive TTY", async () => {
		let stderr = "";
		let exitCode: number | undefined;
		await expect(
			runOnboardingSetup({
				stdinIsTTY: false,
				stdoutIsTTY: true,
				writeStderr: text => {
					stderr += text;
				},
				exit: code => {
					exitCode = code;
					throw new Error("exit");
				},
			}),
		).rejects.toThrow("exit");
		expect(exitCode).toBe(1);
		expect(stderr).toContain("interactive TTY");
	});
});
