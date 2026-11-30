import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { resolveAgentModelSelection } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { effect } from "@oh-my-pi/pi-coding-agent/config/registry";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { createAuthStorageSettingsSync } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { getRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import { cfgRetryUsageReservePct, cfgTemperature } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTaskAgentModelOverrides } from "@oh-my-pi/pi-coding-agent/task/settings";
import { getProjectAgentDir, logger, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const fs = nodeFs.promises;

const routing = (model: string, reservePct = 10, priority = 1) => ({
	modelRoles: { smol: `anthropic/${model}`, slow: "anthropic/strong" },
	retry: { fallbackChains: { smol: [`anthropic/${model}-fallback`] }, usageReservePct: reservePct },
	task: { agentModelOverrides: { worker: "@smol" } },
	auth: { accountPolicies: [{ provider: "live-routing-test", account: { accountId: "routing-test" }, priority }] },
});

// Stat polls run on real timers outside fake ones; wait for observed
// settings/log transitions while exercising the production poll and debounce.
async function waitFor(check: () => boolean): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for live config reload");
		await Bun.sleep(10);
	}
}

// Windows cannot rename a directory link over an existing one (EPERM), so it swaps non-atomically.
async function retargetDirLink(link: string, target: string): Promise<void> {
	if (process.platform === "win32") {
		await fs.unlink(link);
		await fs.symlink(target, link, "dir");
		return;
	}
	await fs.symlink(target, `${link}.next`, "dir");
	await fs.rename(`${link}.next`, link);
}

function selection(settings: Settings) {
	return resolveAgentModelSelection({
		settingsOverride: cfgTaskAgentModelOverrides.get(settings).worker,
		agentModel: "anthropic/agent-default",
		settings,
	});
}

describe("live routing config files", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let settings: Settings;
	const cleanups: Array<() => void> = [];

	beforeEach(() => {
		state = beginSettingsTest();
		delete process.env.PI_CONFIG_FILES;
		tempDir = TempDir.createSync("@pi-live-routing-");
	});

	afterEach(async () => {
		settings?.cancelPendingSaves();
		for (const cleanup of cleanups.splice(0)) cleanup();
		AgentStorage.close();
		restoreSettingsTestState(state);
		await tempDir.remove();
	});

	const writeRouting = (file: string, model: string) => Bun.write(file, YAML.stringify(routing(model)));
	const waitForRole = (role: string) => waitFor(() => settings.getModelRole("smol") === `anthropic/${role}`);

	async function start(file: string, watch = true) {
		settings = await Settings.init({ cwd: tempDir.path(), agentDir: tempDir.join("agent"), configFiles: [file] });
		if (watch) settings.startWatching();
	}

	async function cloneProject(name: string): Promise<Settings> {
		const cwd = tempDir.join(name);
		await fs.mkdir(cwd);
		const scoped = await settings.cloneForCwd(cwd);
		cleanups.push(() => scoped.cancelPendingSaves());
		return scoped;
	}

	// A clone watching the shared global file, recording each smol-role value it is notified of.
	async function scopedWithRoleLog() {
		const globalFile = tempDir.join("agent", "config.yml");
		const overlayFile = tempDir.join("overlay.yml");
		await writeRouting(globalFile, "first");
		await Bun.write(overlayFile, "{}\n");
		await start(overlayFile, false);
		const scoped = await cloneProject("scoped");
		const seen: Array<string | undefined> = [];
		cleanups.push(cfgModelRoles.listen(scoped, roles => void seen.push(roles.smol)));
		return { globalFile, scoped, seen };
	}

	// Holds the first read of `file` open after its content is captured, so a reload stays in flight.
	function pauseFirstRead(file: string) {
		const resume = Promise.withResolvers<void>();
		const readFile = fs.readFile;
		let reads = 0;
		const pausedRead: (...args: Parameters<typeof readFile>) => Promise<string | Buffer> = async (
			target,
			options,
		) => {
			const content = await readFile(target, options);
			if (target === file && ++reads === 1) await resume.promise;
			return content;
		};
		vi.spyOn(fs, "readFile").mockImplementation(pausedRead as typeof readFile);
		return { reached: () => reads > 0, reads: () => reads, resume: () => resume.resolve() };
	}

	// Resolves once every timer that `arm` schedules has run its callback.
	function timersFiredBy(arm: () => void): Promise<void> {
		const realSetTimeout = globalThis.setTimeout;
		const fired: Array<Promise<void>> = [];
		const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, delay?: number) => {
			const done = Promise.withResolvers<void>();
			fired.push(done.promise);
			return realSetTimeout(() => {
				callback();
				done.resolve();
			}, delay);
		}) as unknown as typeof setTimeout);
		try {
			arm();
		} finally {
			spy.mockRestore();
		}
		return Promise.all(fired).then(() => undefined);
	}

	it("shares global edits and writes across watchers without sharing project settings or process effects", async () => {
		const globalFile = tempDir.join("agent", "config.yml");
		const overlayFile = tempDir.join("overlay.yml");
		await writeRouting(globalFile, "first");
		await Bun.write(overlayFile, "{}\n");
		await start(overlayFile, false);
		const a = await cloneProject("a");
		const b = await cloneProject("b");
		let processReserve: number | undefined;
		cleanups.push(effect(cfgRetryUsageReservePct, value => void (processReserve = value)));
		cfgTaskAgentModelOverrides.override(a, { worker: "anthropic/session" });
		a.startWatching();
		a.startWatching();
		b.startWatching();

		const bothSee = (role: string) =>
			waitFor(() => [a, b].every(scope => scope.getModelRole("smol") === `anthropic/${role}`));
		await writeRouting(globalFile, "second");
		await bothSee("second");
		const projectFile = path.join(getProjectAgentDir(a.getCwd()), "config.yml");
		await Bun.write(projectFile, "modelRoles: { review: anthropic/project }\n");
		await waitFor(() => a.getModelRole("review") === "anthropic/project");

		cfgRetryUsageReservePct.set(a, 20);
		cfgTemperature.set(b, 0.7);
		await Promise.all([a.flush(), b.flush()]);
		await waitFor(() => cfgRetryUsageReservePct.get(b) === 20 && cfgTemperature.get(a) === 0.7);
		expect(processReserve).toBe(10);

		await Bun.write(globalFile, "modelRoles: [\n");
		await Bun.write(overlayFile, "retry: { usageReservePct: 30 }\n");
		await waitFor(() => [a, b].every(scope => cfgRetryUsageReservePct.get(scope) === 30));
		expect(a.getModelRole("smol")).toBe("anthropic/second");
		expect(b.getModelRole("smol")).toBe("anthropic/second");
		expect(b.getModelRole("review")).toBeUndefined();
		expect(selection(a).patterns).toEqual(["anthropic/session"]);

		a.stopWatching();
		a.stopWatching();
		await writeRouting(globalFile, "third");
		await waitFor(() => b.getModelRole("smol") === "anthropic/third");
		expect(a.getModelRole("smol")).toBe("anthropic/second");
	});

	it("never publishes a stopped watcher's in-flight reload after restarting it", async () => {
		const { globalFile, scoped, seen } = await scopedWithRoleLog();
		const read = pauseFirstRead(globalFile);
		await writeRouting(globalFile, "stale");
		scoped.startWatching();
		try {
			await waitFor(read.reached);
			scoped.stopWatching();
			await writeRouting(globalFile, "fresh");
			scoped.startWatching();
		} finally {
			read.resume();
		}
		await waitFor(() => scoped.getModelRole("smol") === "anthropic/fresh");
		expect(seen).toEqual(["anthropic/fresh"]);
	});

	it("drops a watch reload queued behind another reload when the watcher stops before it runs", async () => {
		const { globalFile, scoped } = await scopedWithRoleLog();
		const read = pauseFirstRead(globalFile);
		await writeRouting(globalFile, "strict");
		const strict = scoped.reloadFromDisk();
		try {
			await waitFor(read.reached);
			await writeRouting(globalFile, "queued");
			// Once the debounce callback has run, the watch reload is waiting behind the strict reload.
			await timersFiredBy(() => scoped.startWatching());
			scoped.stopWatching();
		} finally {
			read.resume();
		}
		await strict;
		await Bun.sleep(0); // microtasks drain: a reload that was not dropped has claimed the reload slot
		await scoped.reloadFromDisk(); // queues behind any such reload
		expect(read.reads()).toBe(2); // the strict reload and this one; a surviving watch reload would add a third
	});

	it("applies atomic overlay edits to subsequent model selection, fallbacks and account health", async () => {
		const file = tempDir.join("routing.yml");
		await writeRouting(file, "first");
		await start(file);
		const storage = new AuthStorage(await SqliteAuthCredentialStore.open(tempDir.join("auth.db")), {
			defaultReservePct: cfgRetryUsageReservePct.get(settings),
			usageProviderResolver: () => ({
				id: "live-routing-test",
				fetchUsage: async () => ({
					provider: "live-routing-test",
					fetchedAt: Date.now(),
					limits: [
						{
							id: "quota",
							label: "Quota",
							scope: { provider: "live-routing-test" },
							amount: { usedFraction: 0.8, unit: "percent" },
							status: "ok",
						},
					],
				}),
			}),
		});
		await storage.credentials.set("live-routing-test", {
			type: "oauth",
			access: "test-access",
			refresh: "test-refresh",
			expires: Date.now() + 3600000,
			accountId: "routing-test",
		});
		const sync = createAuthStorageSettingsSync(settings, storage);
		cleanups.push(
			() => sync.stop(),
			() => storage.close(),
		);
		expect(selection(settings).patterns).toEqual(["anthropic/first"]);
		// A non-finite per-call threshold uses the storage's configured reserve.
		expect((await storage.health.model("live-routing-test", { reserveFraction: Number.NaN })).state).toBe("healthy");

		const next = routing("second", 30, 7);
		next.task.agentModelOverrides.worker = "@slow";
		await Bun.write(`${file}.next`, YAML.stringify(next));
		await fs.rename(`${file}.next`, file);
		await waitForRole("second");
		await sync.settled();

		expect(selection(settings).patterns).toEqual(["anthropic/strong"]);
		expect(getRetryFallbackChains(settings).smol).toEqual(["anthropic/second-fallback"]);
		expect(storage.oauth.policy("live-routing-test", { accountId: "routing-test" })?.priority).toBe(7);
		expect((await storage.health.model("live-routing-test", { reserveFraction: Number.NaN })).state).toBe("reserve");
	});

	it("applies an edit that landed before the watch was armed", async () => {
		const file = tempDir.join("routing.yml");
		await writeRouting(file, "first");
		await start(file, false);
		await writeRouting(file, "second");
		// Real-time wait, not fake timers: macOS FSEvents can still hand a just-journaled
		// write to a stream created right after it. Once journaled, only a re-read on
		// arming can apply the edit. A slow journal makes this pass vacuously, never flake.
		await Bun.sleep(100);
		settings.startWatching();
		await waitForRole("second");
		expect(getRetryFallbackChains(settings).smol).toEqual(["anthropic/second-fallback"]);
	});

	it("follows replacement of a profile ancestor symlink and watches the new target", async () => {
		const first = tempDir.join("profile-a");
		const second = tempDir.join("profile-b");
		await writeRouting(path.join(first, "config", "routing.yml"), "first");
		await writeRouting(path.join(second, "config", "routing.yml"), "second");
		const profile = tempDir.join("profile");
		await fs.symlink(first, profile, "dir");
		await start(path.join(profile, "config", "routing.yml"));
		await retargetDirLink(profile, second);
		await waitForRole("second");
		expect(selection(settings).patterns).toEqual(["anthropic/second"]);
		await writeRouting(path.join(second, "config", "routing.yml"), "third");
		await waitForRole("third");
		expect(getRetryFallbackChains(settings).smol).toEqual(["anthropic/third-fallback"]);
	});

	it("follows an intermediate file symlink replaced without touching the logical overlay", async () => {
		const first = tempDir.join("first.yml");
		const second = tempDir.join("second.yml");
		await writeRouting(first, "first");
		await writeRouting(second, "second");
		const managed = tempDir.join("managed", "current.yml");
		await fs.mkdir(path.dirname(managed));
		await fs.symlink(first, managed, "file");
		const file = tempDir.join("routing.yml");
		await fs.symlink(managed, file, "file");
		await start(file);
		await fs.symlink(second, `${managed}.next`, "file");
		await fs.rename(`${managed}.next`, managed);
		await waitForRole("second");
		expect(selection(settings).patterns).toEqual(["anthropic/second"]);
		await writeRouting(second, "third");
		await waitForRole("third");
	});

	it("keeps a value this build cannot read at its last good value while the rest of the edit applies", async () => {
		// A newer omp wrote an `edit.mode` this build lacks. Reading it would fall back to the
		// default and switch every running session's edit tool, rewriting its cached tool prefix.
		delete process.env.PI_EDIT_VARIANT;
		const file = tempDir.join("routing.yml");
		await Bun.write(file, YAML.stringify({ ...routing("first"), edit: { mode: "replace" } }));
		await start(file);
		expect(cfgEditMode.get(settings)).toBe("replace");

		await Bun.write(file, YAML.stringify({ ...routing("second"), edit: { mode: "from-a-newer-omp" } }));
		await waitForRole("second");
		expect(cfgEditMode.get(settings)).toBe("replace");

		await Bun.write(file, YAML.stringify({ ...routing("third"), edit: { mode: "patch" } }));
		await waitForRole("third");
		expect(cfgEditMode.get(settings)).toBe("patch");
	});

	it("keeps last good routing on malformed target replacement and preserves runtime overrides on recovery", async () => {
		const first = tempDir.join("profile-a");
		const second = tempDir.join("profile-b");
		await writeRouting(path.join(first, "routing.yml"), "first");
		await Bun.write(path.join(second, "routing.yml"), "modelRoles: [\n");
		const profile = tempDir.join("profile");
		await fs.symlink(first, profile, "dir");
		await start(path.join(profile, "routing.yml"));
		cfgTaskAgentModelOverrides.override(settings, { worker: "anthropic/runtime" });
		const warnings = vi.spyOn(logger, "warn");
		await retargetDirLink(profile, second);
		await waitFor(() => warnings.mock.calls.some(([message]) => message.includes("keeping last good config")));
		expect(settings.getModelRole("smol")).toBe("anthropic/first");
		expect(await Bun.file(path.join(second, "routing.yml")).text()).toBe("modelRoles: [\n");
		await writeRouting(path.join(second, "routing.yml"), "recovered");
		await waitForRole("recovered");
		expect(selection(settings).patterns).toEqual(["anthropic/runtime"]);
		expect(getRetryFallbackChains(settings).smol).toEqual(["anthropic/recovered-fallback"]);
	});
});
