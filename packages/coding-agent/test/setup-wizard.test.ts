import { afterEach, beforeEach, describe, expect, it, mock, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as updateCli from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import { runOnboardingSetup } from "@oh-my-pi/pi-coding-agent/commands/setup";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgSetupVersion, cfgSymbolPreset } from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	ALL_SCENES,
	CURRENT_SETUP_VERSION,
	createSetupHost,
	runSetupWizard,
	type SetupScene,
	selectSetupScenes,
} from "@oh-my-pi/pi-coding-agent/modes/setup";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { jsx, signal } from "@oh-my-pi/pi-tui";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import type { SceneResult, SetupHost } from "../src/ui/setup/types";
import { SetupWizard, type SetupWizardModel } from "../src/ui/setup/wizard";
import type { SetupSceneSelectionOptions } from "../src/modes/view-model/setup/wizard";
import { firstOfKind, type LayerTerminal, mountLayer } from "./helpers/layer-terminal";
import { fakeHost } from "./ui/setup/host";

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

describe("setup wizard composer scene", () => {
	it("moves the sample status from above the Status Band prompt to below the Borderless prompt", async () => {
		await withScene("composer-shape", fakeHost({ composerShape: "band" }), async term => {
			const terminalPreview = () => {
				const lines = term.lines();
				const heading = lines.findIndex(line => line.trim() === "Preview:");
				expect(heading).toBeGreaterThanOrEqual(0);
				return lines.slice(heading + 1);
			};
			const nativePreview = () => {
				const root = term.term.surface.layer()[0];
				const props = root && firstOfKind(root, "ansi")?.props();
				const text = props && "text" in props ? props.text : undefined;
				if (typeof text !== "string") throw new Error("Missing native composer preview");
				return stripEscapes(text).split("\n");
			};

			for (const rows of [terminalPreview(), nativePreview()]) {
				expect(rows[0]).toContain("Example Model");
				expect(rows[1]).toContain("╰─ Ask anything");
			}

			term.handleInput("5");
			for (const rows of [terminalPreview(), nativePreview()]) {
				expect(rows[0]).toContain("Ask anything");
				expect(rows[1]).toContain("Example Model");
			}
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
