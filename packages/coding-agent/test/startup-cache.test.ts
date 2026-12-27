import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import * as startupCache from "../src/modes/interactive/startup-cache";
import { beginStartupComposer } from "../src/modes/startup-composer";
import { stopPendingStartupComposer, takeStartupComposerLease } from "../src/modes/startup-frame";
import { getCurrentThemeName, initTheme } from "../src/ui/theme/service";
import { StartupCache } from "../src/modes/interactive/startup-cache";
import { predictedStatusLine, type StatusPrediction } from "../src/modes/interactive/status-prediction";
import { effectiveStatusSettings, segmentView } from "../src/ui/status/segments";
import { createModeTerminal } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/tcodingagen19";
import { createTestSession } from "./utilities";

const prediction: StatusPrediction = {
	settings: { preset: "custom", leftSegments: ["pi", "model"], rightSegments: ["context_pct"] },
	facts: {
		model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
		thinkingLevel: "high",
		usingSubscription: true,
		autoCompact: true,
		fastTier: "ultrafast",
		context: { tokens: 6_000, window: 200_000, percent: 3 },
	},
};

describe("startup cache status prediction", () => {
	let dir: TempDir | undefined;
	let cache: StartupCache | undefined;

	afterEach(() => {
		cache?.close();
		dir?.removeSync();
	});

	function open(): StartupCache {
		dir ??= TempDir.createSync("pi-startup-cache-status-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		return cache;
	}

	it("predicts the bar for the project it was written in and for projects that never ran", () => {
		open().writeStatus("/work/alpha", prediction);
		cache?.close();
		const reopened = open();
		expect(reopened.read("/work/alpha").status).toEqual(prediction);
		expect(reopened.read("/work/never-ran").status).toEqual(prediction);
	});

	it("keeps a project's own prediction over the newest one from elsewhere", () => {
		const store = open();
		store.writeStatus("/work/alpha", prediction);
		const beta = { ...prediction, facts: { ...prediction.facts, thinkingLevel: "low" } };
		store.writeStatus("/work/beta", beta);
		expect(store.read("/work/alpha").status?.facts.thinkingLevel).toBe("high");
		expect(store.read("/work/gamma").status?.facts.thinkingLevel).toBe("low");
	});

	it("remembers the screen mode for the next first frame; older entries start inline", () => {
		const store = open();
		const older = {
			quiet: false,
			composerShape: "box",
			resizeScrollback: "rebuild",
			autocompleteMaxVisible: 5,
			vim: false,
			imeSafeCursor: false,
		} as const;
		store.write("/work/alpha", { ...older, screen: "fullscreen" }, {});
		expect(store.read("/work/alpha").preferences?.screen).toBe("fullscreen");
		// An entry written before the setting existed carries no screen field.
		store.write("/work/gamma", older as startupCache.StartupPreferences, {});
		expect(store.read("/work/gamma").preferences?.screen).toBe("inline");
	});

	it("remembers the role painters extensions registered across launches", () => {
		const store = open();
		const painters = [
			{ kind: "card", role: "omp.welcome", prefix: false },
			{ kind: "card", role: "demo", prefix: true },
		];
		store.writeRolePainters("/work/alpha", painters);
		cache?.close();
		const reopened = open();
		expect(reopened.read("/work/alpha").rolePainters).toEqual(painters);
		// Another project without its own row uses the last recorded set.
		expect(reopened.read("/work/never-ran").rolePainters).toEqual(painters);
	});

	it("ignores a stored prediction that names segments the bar does not have", () => {
		const store = open();
		store.writeStatus("/work/alpha", {
			...prediction,
			settings: JSON.parse('{"leftSegments":["pi","retired_segment"]}'),
		});
		expect(store.read("/work/alpha").status).toBeUndefined();
	});
});

describe("interactive mode status prediction", () => {
	const h = useModeHarness({
		terminal: { columns: 120, rows: 24 },
		settingsOverrides: {
			"git.enabled": false,
			"statusLine.segmentOptions": { model: { showProvider: true } },
		},
	});
	afterEach(() => vi.restoreAllMocks());

	/** Run init()'s deferred startup pass, which writes the prediction, against a temporary cache. */
	async function predictOnStartup(): Promise<StartupCache> {
		const cache = StartupCache.open(h.tempDir.join("composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		// The pass ends with the model-connection prewarm.
		const startupRan = Promise.withResolvers<void>();
		vi.spyOn(h.session, "prewarmModelConnection").mockImplementation(() => startupRan.resolve());
		try {
			await h.mode.init();
			await startupRan.promise;
		} finally {
			h.mode.stop();
		}
		return cache;
	}

	it("caches the configured default model, not the model this session switched to", async () => {
		h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
		h.session.settings.setModelRole("default", "anthropic/claude-opus-4-5");
		const cache = await predictOnStartup();
		const predicted = cache.read(getProjectDir()).status!;
		// The other project's first frame shares a global default.
		const elsewhere = cache.read(h.tempDir.join("never-ran")).status;
		cache.close();
		// The live session runs claude-sonnet-4-5 (a `--model` launch, a temporary switch, a focused agent).
		expect(predicted.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toEqual(predicted);
		const bar = predictedStatusLine(predicted, h.dir);
		const label = segmentView("model", bar.facts(), effectiveStatusSettings(bar.settings()))
			?.spans.map(part => part.t)
			.join("");
		expect(label).toContain("Anthropic/");
	});

	it("keeps a project-scoped default out of other folders' first frame", async () => {
		h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
		h.session.settings.setProjectModelRole("default", "anthropic/claude-opus-4-5");
		const cache = await predictOnStartup();
		const own = cache.read(getProjectDir()).status;
		const elsewhere = cache.read(h.tempDir.join("never-ran")).status;
		cache.close();
		expect(own?.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toBeUndefined();
	});

	it("records the role painters extensions registered for the next prepaint", async () => {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => pi.registerRolePainter("card", "omp.welcome", () => ({ rows: [] })),
			h.dir,
			new EventBus(),
			runtime,
			"welcome-painter",
		);
		const runner = new ExtensionRunner([extension], runtime, h.dir, h.session.sessionManager, h.session.modelRegistry);
		const fixture = await createTestSession({ inMemory: true, extensionRunner: runner });
		const term = createModeTerminal({ columns: 120, rows: 24 });
		const mode = new InteractiveMode(fixture.session, "test", undefined, undefined, undefined, undefined, term.frame);
		const cache = StartupCache.open(path.join(h.dir, "composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		try {
			await mode.init();
			expect(cache.read(fixture.tempDir).rolePainters).toEqual([
				{ kind: "card", role: "omp.welcome", prefix: false },
			]);
		} finally {
			mode.stop();
			await mode.shell.stop();
			cache.close();
			term.dispose();
			await fixture.cleanup();
		}
	});
});

describe("startup frame appearance", () => {
	let dir: TempDir | undefined;
	let cache: StartupCache | undefined;

	afterEach(async () => {
		stopPendingStartupComposer();
		vi.restoreAllMocks();
		cache?.close();
		dir?.removeSync();
		initTheme();
	});

	/** Start a startup frame on a fresh memory terminal against the temporary cache. */
	async function startFrame(cwd: string) {
		const term = createModeTerminal({ columns: 80, rows: 24 });
		beginStartupComposer({ driver: term.memory.options, version: "test", cwd, exit: () => {} });
		const lease = takeStartupComposerLease();
		if (!lease) throw new Error("no startup frame");
		await lease.ready;
		return { term, lease };
	}

	it("holds the welcome card for the live session when an extension role painter covers it", async () => {
		dir = TempDir.createSync("pi-startup-painters-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		const cwd = dir.path();
		cache.writeRolePainters(cwd, [{ kind: "card", role: "omp.welcome", prefix: false }]);

		const { term, lease } = await startFrame(cwd);
		await term.settle();
		// The prepaint frame runs before any extension exists: the built-in welcome stays off screen.
		expect(term.screen().join("\n")).not.toContain("vtest");

		// The live session owns the frame and its extension painter: the welcome card appears now.
		lease.frame.revealWelcome();
		await term.waitFor(rows => rows.some(row => row.includes("vtest")));
		await lease.frame.shell.stop();
		term.dispose();
	});

	it("holds the welcome card on the first launch when an installed plugin manifest declares the painter", async () => {
		dir = TempDir.createSync("pi-startup-painters-manifest-");
		// No startup-cache record yet: the manifest hint is what covers the first launch.
		await Bun.write(
			path.join(dir.path(), ".omp", "plugins", "node_modules", "welcome-plugin", "package.json"),
			JSON.stringify({
				name: "welcome-plugin",
				version: "1.0.0",
				omp: { rolePainters: [{ kind: "card", role: "omp.welcome" }] },
			}),
		);

		const { term, lease } = await startFrame(dir.path());
		await term.settle();
		expect(term.screen().join("\n")).not.toContain("vtest");
		lease.frame.revealWelcome();
		await term.waitFor(rows => rows.some(row => row.includes("vtest")));
		await lease.frame.shell.stop();
		term.dispose();
	});

	it("paints the welcome card in prepaint when no extension covers its role", async () => {
		dir = TempDir.createSync("pi-startup-painters-none-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		const cwd = dir.path();
		cache.writeRolePainters(cwd, [{ kind: "card", role: "demo.other", prefix: true }]);

		const { term, lease } = await startFrame(cwd);
		await term.waitFor(rows => rows.some(row => row.includes("vtest")));
		await lease.frame.shell.stop();
		term.dispose();
	});

	it("paints the next launch for the background the terminal reported", async () => {
		dir = TempDir.createSync("pi-startup-appearance-");
		cache = StartupCache.open(path.join(dir.path(), "composer.db"));
		vi.spyOn(startupCache, "sharedStartupCache").mockReturnValue(cache);
		const cwd = dir.path();

		const first = await startFrame(cwd);
		expect(getCurrentThemeName()).toBe("dark");
		first.term.feed("\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
		await first.term.settle();
		expect(cache.read(cwd).appearance).toBe("light");
		await first.lease.frame.shell.stop();
		first.term.dispose();

		const second = await startFrame(cwd);
		expect(getCurrentThemeName()).toBe("light");
		await second.lease.frame.shell.stop();
		second.term.dispose();
	});
});
