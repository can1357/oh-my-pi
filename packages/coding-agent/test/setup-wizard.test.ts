import { afterEach, beforeEach, describe, expect, it, mock, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as updateCli from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import { runOnboardingSetup } from "@oh-my-pi/pi-coding-agent/commands/setup";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSetupVersion, cfgSteeringTarget, cfgSymbolPreset } from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	ALL_SCENES,
	CURRENT_SETUP_VERSION,
	createSetupHost,
	DEFAULT_CHANGES,
	type DefaultChange,
	runSetupWizard,
	type SetupScene,
	selectDefaultChangeScenes,
	selectSetupScenes,
} from "@oh-my-pi/pi-coding-agent/modes/setup";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import type { SceneResult, SetupHost } from "../src/ui/setup/types";
import { findProblems } from "../scripts/setting-defaults";
import { changedDefaultScene } from "../src/ui/setup/scenes/changed-default";
import { SetupWizard, type SetupWizardModel } from "../src/ui/setup/wizard";
import type { SetupSceneSelectionOptions } from "../src/modes/view-model/setup/wizard";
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
		expect(CURRENT_SETUP_VERSION).toBe(
			Math.max(...ALL_SCENES.map(scene => scene.minVersion), ...DEFAULT_CHANGES.map(change => change.setupVersion)),
		);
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
	const copy = { about: "About it.", before: "Steers the run.", now: "Answers aside.", why: "Asks freely." };
	const changes: DefaultChange[] = [{ setting: cfgSteeringTarget, previous: "steer", setupVersion: 4, text: copy }];
	const pending = (version: number, settings: Settings, gates: SetupSceneSelectionOptions = {}) =>
		selectDefaultChangeScenes(version, settings, { isTTY: true, ...gates }, changes);
	/** Settings of a user who chose `steer` themselves. */
	const withSteer = (): Settings => {
		const settings = Settings.isolated();
		cfgSteeringTarget.set(settings, "steer");
		return settings;
	};

	async function answer(
		settings: Settings,
		act: (term: LayerTerminal) => void,
		maxLines?: number,
		scene = pending(3, settings)[0],
	): Promise<SceneResult> {
		const { promise, resolve } = Promise.withResolvers<SceneResult>();
		const host = createSetupHost({ settings, session: {} } as unknown as InteractiveModeContext);
		const view = scene!.mount({ host, finish: resolve, maxLines: signal(maxLines) });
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
				minVersion: 2,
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

	it("has an entry for every default that differs from the last release", () => {
		expect(findProblems()).toEqual([]);
	});

	it("asks only users who were set up before the change", () => {
		const settings = withSteer();
		expect(pending(3, settings)).toHaveLength(1);
		expect(pending(4, settings)).toEqual([]);
		// A fresh install missed no change, forced setup included.
		expect(pending(0, settings)).toEqual([]);
		expect(pending(0, settings, { force: true })).toEqual([]);
		expect(pending(3, settings, { resuming: true })).toEqual([]);
	});

	it("compares with the default the user knew, across releases they skipped", async () => {
		const settings = withSteer();
		const select = (version: number, history: readonly DefaultChange[]) =>
			selectDefaultChangeScenes(version, settings, { isTTY: true }, history);
		// aside → steer → aside: only someone who saw the middle one missed a change.
		const back = [
			{ setting: cfgSteeringTarget, previous: "aside", setupVersion: 4, text: copy },
			{ setting: cfgSteeringTarget, previous: "steer", setupVersion: 5, text: copy },
		];
		expect(select(3, back)).toEqual([]);
		expect(select(4, back)).toHaveLength(1);
		expect(select(5, back)).toEqual([]);

		// Two changes missed: one question, about the oldest value.
		const twice = [
			{ setting: cfgSteeringTarget, previous: "steer", setupVersion: 4, text: copy },
			{
				setting: cfgSteeringTarget,
				previous: "between",
				setupVersion: 5,
				text: { ...copy, before: "Never seen.", now: "Latest." },
			},
		];
		const scenes = select(3, twice);
		expect(scenes).toHaveLength(1);
		await answer(
			settings,
			term => {
				expect(term.text(100)).toContain("Steers the run.");
				expect(term.text(100)).toContain("Latest.");
				expect(term.text(100)).not.toContain("Never seen.");
				term.press("escape");
			},
			undefined,
			scenes[0],
		);
	});

	it("stays silent about an unannounced change, and never describes a default from before it", async () => {
		const settings = withSteer();
		const unsafe: DefaultChange = {
			setting: cfgSteeringTarget,
			previous: "unsafe",
			setupVersion: 4,
			text: { unannounced: "It was unsafe." },
		};
		const later: DefaultChange = { setting: cfgSteeringTarget, previous: "steer", setupVersion: 5, text: copy };
		expect(selectDefaultChangeScenes(3, settings, { isTTY: true }, [unsafe])).toEqual([]);
		const [scene] = selectDefaultChangeScenes(3, settings, { isTTY: true }, [unsafe, later]);
		await answer(
			settings,
			term => {
				expect(term.text(100)).toContain("was steer");
				expect(term.text(100)).not.toContain("unsafe");
				term.press("escape");
			},
			undefined,
			scene,
		);
	});

	it("asks only when the user's own config sets something other than the new default", () => {
		const onDefaults = Settings.isolated();
		expect(pending(3, onDefaults)).toEqual([]);
		// Only this run overrides it: their config still follows the default.
		cfgSteeringTarget.override(onDefaults, "steer");
		expect(pending(3, onDefaults)).toEqual([]);

		const already = Settings.isolated();
		cfgSteeringTarget.set(already, "aside");
		expect(pending(3, already)).toEqual([]);
	});

	it("shows a value that was never the default without claiming what the old default did", async () => {
		const settings = withSteer();
		const change: DefaultChange = { setting: cfgSteeringTarget, previous: "other", setupVersion: 4, text: copy };
		await answer(
			settings,
			term => {
				expect(term.text(100)).toContain("steer");
				expect(term.text(100)).toContain("was other");
				expect(term.text(100)).not.toContain("Steers the run.");
				term.press("escape");
			},
			undefined,
			selectDefaultChangeScenes(3, settings, { isTTY: true }, [change])[0],
		);
	});

	it("drops the user's value for the new default, and leaves it alone when kept or skipped", async () => {
		for (const key of ["2", "right", "down"]) {
			const settings = withSteer();
			expect(await answer(settings, term => term.press(key, "enter"))).toBe("done");
			expect(settings.globalValue(cfgSteeringTarget)).toBeUndefined();
			expect(cfgSteeringTarget.get(settings)).toBe("aside");
		}

		for (const [key, result] of [
			["enter", "done"],
			["escape", "skipped"],
		] as const) {
			const settings = withSteer();
			expect(await answer(settings, term => term.press(key))).toBe(result);
			expect(settings.globalValue(cfgSteeringTarget)).toBe("steer");
		}
	});

	it("sets the cards side by side, stacks them when narrow, and keeps both choices when rows run short", async () => {
		const sameRow = (term: LayerTerminal, width: number) =>
			term.lines(width).some(line => line.includes("New default") && line.includes("Your setting"));
		await answer(withSteer(), term => {
			expect(sameRow(term, 100)).toBe(true);
			expect(sameRow(term, 50)).toBe(false);
			expect(term.text(50)).toContain("Steers the run.");
			term.press("enter");
		});
		await answer(
			withSteer(),
			term => {
				expect(term.text(100)).toContain("aside");
				expect(term.text(100)).toContain("steer");
				expect(term.text(100)).not.toContain("Steers the run.");
				term.press("enter");
			},
			3,
		);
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
