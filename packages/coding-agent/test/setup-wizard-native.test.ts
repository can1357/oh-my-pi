import { describe, expect, it } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgSetupVersion,
	cfgSteeringTarget,
	cfgThemeDark,
	cfgTuiMotion,
} from "@oh-my-pi/pi-coding-agent/modes/settings";
import {
	ALL_SCENES,
	CURRENT_SETUP_VERSION,
	type DefaultChange,
	readSeenDefaults,
	runDefaultChangePrompts,
	runProviderSetupWizard,
	runSetupWizard,
	runStartupSplash,
	selectDefaultChangeScenes,
} from "@oh-my-pi/pi-coding-agent/modes/setup";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { Shell } from "../src/ui/shell/shell";
import { type NativePage, nativeShell } from "./helpers/native-shell";

const ESCAPE = "\x1b[27u";
const ENTER = "\r";
const SPACE = " ";
const CTRL_C = "\x03";

interface Shape {
	readonly k: string;
	readonly p?: Readonly<Record<string, unknown>>;
	readonly c?: readonly Shape[];
}

/** A region of `page` (the page on top), as Tern holds it. */
function region(page: NativePage | undefined, id: "main" | "dock" | "layer"): readonly Shape[] {
	if (!page) throw new Error("No page is open");
	return page.region(id) as readonly Shape[];
}

/** The first node under `nodes` with `role`. */
function byRole(nodes: readonly Shape[], role: string): Shape | undefined {
	for (const node of nodes) {
		if (node.p?.role === role) return node;
		const hit = node.c && byRole(node.c, role);
		if (hit) return hit;
	}
	return undefined;
}

/** `kind` or `kind:role` of each node. */
function names(nodes: readonly Shape[] | undefined): string[] {
	return (nodes ?? []).map(node => (node.p?.role ? `${node.k}:${String(node.p.role)}` : node.k));
}

/** Which wizard screen `page` shows: what stands under `omp.setup`. */
function screen(page: NativePage | undefined): string[] {
	return names(byRole(region(page, "main"), "omp.setup")?.c);
}

/** Let promise continuations and queued microtasks of the last input run. */
function settle(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

function model(id: string, name: string): Model {
	return buildModel({
		id,
		name,
		api: "openai-completions",
		provider: "parity",
		baseUrl: "http://127.0.0.1/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8192,
	});
}

function setupContext(shell: Shell, models: readonly Model[] = []) {
	const events: string[] = [];
	const settings = Settings.isolated();
	const authStorage = {
		credentials: { has: () => false },
		keys: { source: () => undefined },
		oauth: {
			login: async (_provider: string, callbacks: { onPrompt(prompt: { message: string }): Promise<string> }) => {
				await callbacks.onPrompt({ message: "Paste your API key" });
			},
		},
	};
	const ctx = {
		settings,
		shell,
		playWelcomeIntro: () => void events.push("intro"),
		statusLine: { refresh: () => {} },
		updateEditorBorderColor: () => {},
		openInBrowser: () => {},
		showError: (message: string) => void events.push(`error ${message}`),
		session: {
			model: models[0],
			effectiveServiceTier: () => undefined,
			refreshAfterLogin: async () => {},
			setModel: async (_model: Model, _role: string, options: { selector: string }) => {
				events.push(`setModel ${options.selector}`);
			},
			modelRegistry: {
				authStorage,
				getAvailable: () => [...models],
				getAll: () => [...models],
				refresh: async () => {},
				refreshProvider: async () => {},
			},
		},
	} as unknown as InteractiveModeContext;
	return { ctx, settings, events };
}

describe("the setup page in Tern", () => {
	it("shows /setup as a dedicated page and Escape returns to the session without completing onboarding", async () => {
		await using ui = await nativeShell();
		const before = ui.shell.focused();
		const { ctx, settings, events } = setupContext(ui.shell);
		let closed = false;
		const done = runProviderSetupWizard(ctx).then(() => {
			closed = true;
		});

		expect(ui.page()?.role).toBe("omp.app.setup");
		expect(names(region(ui.page(), "main"))).toEqual(["col:omp.setup"]);
		expect(screen(ui.page())).toEqual(["col:omp.setup.splash"]);
		expect(region(ui.page(), "dock")).toEqual([]);
		expect(region(ui.page(), "layer")).toEqual([]);

		ui.type(ESCAPE);
		await settle();
		expect(screen(ui.page())).toEqual(["col:omp.setup.scene"]);
		expect(names(byRole(region(ui.page(), "main"), "omp.setup.scene")?.c)).toEqual([
			"row:omp.setup.head",
			"col:omp.setup.body",
		]);
		expect(region(ui.page(), "layer")[0]?.p?.title).toBe("Sign in to your providers");
		expect(names(region(ui.page(), "layer"))).toEqual(["picker:omp.setup.sheet"]);

		ui.type(ESCAPE);
		await settle();
		expect(screen(ui.page())).toEqual(["col:omp.setup.outro"]);
		expect(region(ui.page(), "layer")).toEqual([]);
		expect(closed).toBe(false);

		ui.type(ESCAPE);
		await done;
		expect(ui.page()).toBeUndefined();
		expect(ui.shell.overlays.open()).toBe(false);
		expect(ui.shell.focused()).toBe(before);
		// `/setup` is the sign-in step alone: onboarding is neither recorded nor followed by the welcome intro.
		expect(cfgSetupVersion.get(settings)).toBe(0);
		expect(events).toEqual([]);
	});

	it.each(["reduced", "none"] as const)(
		"skips the splash and outro under %s motion: /setup opens on sign-in and Escape returns to the session",
		async motion => {
			await using ui = await nativeShell();
			const { ctx, settings } = setupContext(ui.shell);
			cfgTuiMotion.set(settings, motion);
			const done = runProviderSetupWizard(ctx);
			await settle();

			expect(screen(ui.page())).toEqual(["col:omp.setup.scene"]);
			expect(region(ui.page(), "layer")[0]?.p?.title).toBe("Sign in to your providers");

			ui.type(ESCAPE);
			await done;
			expect(ui.page()).toBeUndefined();
		},
	);

	it.each([false, true])("leaves the setup outro via Space or click (click: %s)", click => exitSetup(click));

	async function exitSetup(click: boolean) {
		await using ui = await nativeShell();
		const done = runProviderSetupWizard(setupContext(ui.shell).ctx);
		if (click) {
			ui.click("col", "splash");
			await settle();
			expect(screen(ui.page())).toEqual(["col:omp.setup.scene"]);
		}
		ui.type(CTRL_C);
		await settle();
		expect(screen(ui.page())).toEqual(["col:omp.setup.outro"]);
		if (click) ui.click("col", "outro");
		else ui.type(SPACE);
		await done;
		expect(ui.page()).toBeUndefined();
	}

	it("walks the first run: sign-in skipped, a chat model saved, the outro naming it, then the session", async () => {
		await using ui = await nativeShell();
		const { ctx, settings, events } = setupContext(ui.shell, [
			model("alpha", "Alpha Local"),
			model("beta", "Beta Local"),
		]);
		const scenes = ALL_SCENES.filter(scene => scene.id === "providers" || scene.id === "model");
		const done = runSetupWizard(ctx, scenes);

		ui.type(ENTER);
		await settle();
		ui.type(ESCAPE);
		await settle();
		const sheet = region(ui.page(), "layer")[0];
		expect(sheet?.k).toBe("picker");
		expect(sheet?.p).toMatchObject({
			role: "omp.setup.sheet",
			title: "Choose your default model",
			selected: "parity/alpha",
			total: 2,
		});
		// The stepper marks the finished step and the current one.
		expect(names(byRole(region(ui.page(), "main"), "omp.setup.steps")?.c)).toEqual([
			"row:omp.setup.step",
			"rule:omp.setup.step.line",
			"row:omp.setup.step",
		]);

		ui.type(ENTER);
		await settle();
		expect(events).toEqual(["setModel parity/alpha"]);
		expect(screen(ui.page())).toEqual(["col:omp.setup.outro"]);
		expect(byRole(region(ui.page(), "main"), "omp.setup.outro.model")?.p?.spans).toEqual([
			{ s: "muted", t: "Default model" },
			{ s: "dim", t: " · " },
			{ s: "muted", t: "Alpha Local" },
		]);

		ui.type(ENTER);
		await done;
		expect(ui.page()).toBeUndefined();
		expect(cfgSetupVersion.get(settings)).toBe(CURRENT_SETUP_VERSION);
		expect(events).toEqual(["setModel parity/alpha", "intro"]);
	});

	it("presents a changed default without splash, outro, or welcome intro, and applies double-click", async () => {
		await using ui = await nativeShell();
		const { ctx, settings, events } = setupContext(ui.shell);
		cfgSteeringTarget.set(settings, "aside");
		const change: DefaultChange = {
			setting: cfgSteeringTarget,
			previous: "aside",
			text: { about: "About.", before: "Before.", now: "Now.", why: "Why." },
		};
		const scenes = await selectDefaultChangeScenes(settings, { isTTY: true }, [change]);
		const done = runDefaultChangePrompts(ctx, scenes);
		await settle();

		// Opens directly on the scene (no splash) with lightweight header chrome.
		expect(screen(ui.page())).toEqual(["col:omp.setup.scene"]);
		expect(byRole(region(ui.page(), "main"), "omp.setup.brand.label")?.p?.spans).toEqual([
			{ s: "muted", t: "Defaults" },
		]);

		ui.click("col", "new");
		await settle();
		expect(ui.node("col", "new").p.tone).toBe("accent");
		expect(ui.node("col", "keep").p.tone).toBeUndefined();
		expect(settings.globalValue(cfgSteeringTarget)).toBe("aside");

		ui.click("col", "new", "dblclick");
		await done;
		expect(ui.page()).toBeUndefined();
		expect(settings.globalValue(cfgSteeringTarget)).toBeUndefined();
		expect((await readSeenDefaults(settings))[cfgSteeringTarget.id]).toBe("steer");
		expect(cfgSetupVersion.get(settings)).toBe(0);
		expect(events).toEqual([]);
	});

	it("aborts changed-default prompts on Ctrl+C without marking unseen prompts as seen", async () => {
		await using ui = await nativeShell();
		const { ctx, settings, events } = setupContext(ui.shell);
		cfgSteeringTarget.set(settings, "aside");
		cfgThemeDark.set(settings, "nord");
		const history: DefaultChange[] = [
			{
				setting: cfgSteeringTarget,
				previous: "aside",
				text: { about: "About steering.", before: "Before.", now: "Now.", why: "Why." },
			},
			{
				setting: cfgThemeDark,
				previous: "dark",
				text: { about: "About theme.", before: "Before.", now: "Now.", why: "Why." },
				audience: "any",
			},
		];
		const scenes = await selectDefaultChangeScenes(settings, { isTTY: true }, history);
		expect(scenes).toHaveLength(2);
		const done = runDefaultChangePrompts(ctx, scenes);
		await settle();

		// Confirm scene 1 (Keep) → marks steeringTarget seen and advances to scene 2.
		ui.type(ENTER);
		await settle();
		expect((await readSeenDefaults(settings))[cfgSteeringTarget.id]).toBe("steer");
		expect((await readSeenDefaults(settings))[cfgThemeDark.id]).toBeUndefined();

		// Abort on scene 2 with Ctrl+C → closes immediately without marking theme.dark seen.
		ui.type(CTRL_C);
		await done;
		expect(ui.page()).toBeUndefined();
		expect((await readSeenDefaults(settings))[cfgThemeDark.id]).toBeUndefined();
		expect((await selectDefaultChangeScenes(settings, { isTTY: true }, history)).map(scene => scene.id)).toEqual([
			"changed-default-theme.dark",
		]);
		expect(events).toEqual([]);
	});

	it("shows the startup splash on the setup page and ends it with a key", async () => {
		await using ui = await nativeShell();
		const done = runStartupSplash(setupContext(ui.shell).ctx);

		expect(ui.page()?.role).toBe("omp.app.setup");
		expect(names(region(ui.page(), "main"))).toEqual(["col:omp.setup.splash"]);
		expect(region(ui.page(), "dock")).toEqual([]);

		ui.type(ENTER);
		await done;
		expect(ui.page()).toBeUndefined();
	});
});
