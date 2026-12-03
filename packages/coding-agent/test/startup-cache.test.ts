import { afterEach, describe, expect, it, vi } from "bun:test";
import { Database } from "bun:sqlite";
import * as path from "node:path";
import { getProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import * as startupCache from "../src/modes/interactive/startup-cache";
import { beginStartupComposer } from "../src/modes/startup-composer";
import { stopPendingStartupComposer, takeStartupComposerLease } from "../src/modes/startup-frame";
import { getCurrentThemeName, initTheme } from "../src/ui/theme/service";
import { StartupCache } from "../src/modes/interactive/startup-cache";
import { predictedStatusLine, type StatusPrediction } from "../src/modes/interactive/status-prediction";
import { effectiveStatusSettings, segmentView } from "../src/ui/status/segments";
import { createModeTerminal } from "./helpers/mode-terminal";
import { useModeHarness } from "./helpers/ucodingagen28";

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
		dir ??= TempDir.createSync("@pi-startup-cache-status-");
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

	it.each([
		["another host", "json_set(value, '$.hostname', 'elsewhere.invalid')"],
		["no host", "json_remove(value, '$.hostname')"],
	])("drops a prediction stamped by %s", (_, rewrite) => {
		const store = open();
		store.writeStatus("/work/alpha", prediction);
		expect(store.read("/work/alpha").status).toEqual(prediction);
		store.close();
		// A shared ~/.omp hands this host rows another machine (or an older build) wrote.
		const db = new Database(path.join(dir!.path(), "composer.db"));
		db.run(`UPDATE entries SET value = ${rewrite} WHERE kind = 'status'`);
		db.close();
		expect(open().read("/work/alpha").status).toBeUndefined();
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
	const h = useModeHarness("@pi-status-prediction-", 24, {
		"statusLine.segmentOptions": { model: { showProvider: true } },
	});
	afterEach(() => vi.restoreAllMocks());

	/** Run init()'s deferred startup pass, which writes the prediction, against a temporary cache. */
	async function predictOnStartup(): Promise<StartupCache> {
		const cache = StartupCache.open(h.dir.join("composer.db"));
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
		const elsewhere = cache.read(h.dir.join("never-ran")).status;
		cache.close();
		// The live session runs claude-sonnet-4-5 (a `--model` launch, a temporary switch, a focused agent).
		expect(predicted.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toEqual(predicted);
		const bar = predictedStatusLine(predicted, h.dir.path());
		const label = segmentView("model", bar.facts(), effectiveStatusSettings(bar.settings()))
			?.spans.map(part => part.t)
			.join("");
		expect(label).toContain("anthropic/");
	});

	it("keeps a project-scoped default out of other folders' first frame", async () => {
		h.session.modelRegistry.authStorage.keys.setRuntime("anthropic", "test-key");
		h.session.settings.setProjectModelRole("default", "anthropic/claude-opus-4-5");
		const cache = await predictOnStartup();
		const own = cache.read(getProjectDir()).status;
		const elsewhere = cache.read(h.dir.join("never-ran")).status;
		cache.close();
		expect(own?.facts.model?.id).toBe("claude-opus-4-5");
		expect(elsewhere).toBeUndefined();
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

	it("paints the next launch for the background the terminal reported", async () => {
		dir = TempDir.createSync("@pi-startup-appearance-");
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
