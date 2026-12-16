/**
 * `STTController.warm`: the startup warm-up of the dictation model waits for the catalog's background
 * discovery, loads only a downloaded local model (never a download, a cloud model, or a disabled warm),
 * and swallows failures without showing the user anything.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings, settings } from "../src/config/settings";
import * as asrClient from "../src/stt/asr-client";
import * as downloader from "../src/stt/downloader";
import { cfgSttEnabled, cfgSttKeepLoaded } from "../src/stt/settings";
import { STTController, type STTControllerDependencies } from "../src/stt/stt-controller";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const WHISPER = getBundledModel("local", "whisper-base");
const GIGAAM = getBundledModel("local", "gigaam-multilingual-v2");
const DEFAULT_LOCAL = getBundledModel("local", "fluid-speech-pro");
const LOCAL_MODELS = [WHISPER, getBundledModel("openai", "whisper-1")];
const registry: STTControllerDependencies["registry"] = {
	getError: () => undefined,
	getAvailable: () => LOCAL_MODELS,
	getAll: () => LOCAL_MODELS,
	resolver: () => () => "test-key",
};

/** Flush promise continuations, including the controller's await chain. */
function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

describe("STTController warm-at-start", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttEnabled.set(settings, true);
		cfgSttKeepLoaded.set(settings, true);
		settings.setModelRole("dictation", "local/whisper-base");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
	});
	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
	});

	function harness(reg: STTControllerDependencies["registry"] = registry) {
		const warmModel = vi.spyOn(asrClient.sttClient, "warmModel").mockResolvedValue(true);
		controller?.dispose();
		controller = new STTController(async () => ({ stop: vi.fn() }), { settings, registry: reg });
		return { warmModel, controller };
	}

	it("waits for model discovery before resolving and loading the dictation model", async () => {
		let discovered = false;
		const pending = Promise.withResolvers<void>();
		const reg: STTControllerDependencies["registry"] = {
			...registry,
			// Discovery adds the model the role names; until it settles nothing lists it.
			getAvailable: () => (discovered ? [WHISPER] : []),
			getAll: () => (discovered ? [WHISPER] : []),
			awaitBackgroundRefresh: () =>
				pending.promise.then(() => {
					discovered = true;
				}),
		};
		const { warmModel, controller } = harness(reg);
		const warming = controller.warm();
		await nextTurn();
		expect(warmModel).not.toHaveBeenCalled();
		pending.resolve();
		await warming;
		expect(warmModel).toHaveBeenCalledWith("whisper-base", {
			signal: expect.any(AbortSignal),
			keepLoaded: true,
		});
	}, 30_000);

	it("skips the warm instead of loading the built-in default when the configured model is missing and no discovery is in flight", async () => {
		settings.setModelRole("dictation", `local/${GIGAAM.id}`);
		// No awaitBackgroundRefresh: the host has no discovery to wait for. The catalog lists only the role's
		// fallback default, and separately lists nothing at all; neither may warm the default in its place.
		const fallback = harness({
			...registry,
			getAvailable: () => [DEFAULT_LOCAL],
			getAll: () => [DEFAULT_LOCAL],
		});
		await expect(fallback.controller.warm()).resolves.toBeUndefined();
		expect(fallback.warmModel).not.toHaveBeenCalled();

		const empty = harness({
			...registry,
			getAvailable: () => [],
			getAll: () => [],
			awaitBackgroundRefresh: () => Promise.resolve(),
		});
		await expect(empty.controller.warm()).resolves.toBeUndefined();
		expect(empty.warmModel).not.toHaveBeenCalled();
	}, 30_000);

	it("does not warm the built-in default when discovery settles and the configured model is still missing", async () => {
		settings.setModelRole("dictation", `local/${GIGAAM.id}`);
		const discovery = Promise.withResolvers<void>();
		const listed = [DEFAULT_LOCAL];
		const { warmModel, controller } = harness({
			...registry,
			getAvailable: () => listed,
			getAll: () => listed,
			awaitBackgroundRefresh: () => discovery.promise,
		});
		const warming = controller.warm();
		await nextTurn();
		expect(warmModel).not.toHaveBeenCalled();
		discovery.resolve();
		await expect(warming).resolves.toBeUndefined();
		expect(warmModel).not.toHaveBeenCalled();
	}, 30_000);

	it("warms the configured model once discovery adds it", async () => {
		settings.setModelRole("dictation", `local/${GIGAAM.id}`);
		const discovery = Promise.withResolvers<void>();
		let listed = [DEFAULT_LOCAL];
		const { warmModel, controller } = harness({
			...registry,
			getAvailable: () => listed,
			getAll: () => listed,
			awaitBackgroundRefresh: () =>
				discovery.promise.then(() => {
					listed = [DEFAULT_LOCAL, GIGAAM];
				}),
		});
		const warming = controller.warm();
		await nextTurn();
		expect(warmModel).not.toHaveBeenCalled();
		discovery.resolve();
		await warming;
		expect(warmModel).toHaveBeenCalledTimes(1);
		expect(warmModel).toHaveBeenCalledWith("gigaam-multilingual-v2", {
			signal: expect.any(AbortSignal),
			keepLoaded: true,
		});
	}, 30_000);

	it("warms the built-in default when no dictation role is configured", async () => {
		settings.setModelRole("dictation", undefined);
		const { warmModel, controller } = harness({
			...registry,
			getAvailable: () => [],
			getAll: () => [],
		});
		await expect(controller.warm()).resolves.toBeUndefined();
		expect(warmModel).toHaveBeenCalledWith("fluid-speech-pro", {
			signal: expect.any(AbortSignal),
			keepLoaded: true,
		});
	}, 30_000);

	it("loads nothing when the files are not downloaded, the model is a cloud model, or the warm is off", async () => {
		// Files not on disk: warm never starts a download.
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(false);
		const uncached = harness();
		await uncached.controller.warm();
		expect(uncached.warmModel).not.toHaveBeenCalled();

		// A cloud dictation model has nothing to load locally.
		settings.setModelRole("dictation", "openai/whisper-1");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		const cloud = harness();
		await cloud.controller.warm();
		expect(cloud.warmModel).not.toHaveBeenCalled();

		// `stt.keepLoaded` off, or `stt.enabled` off: no warm.
		settings.setModelRole("dictation", "local/whisper-base");
		cfgSttKeepLoaded.set(settings, false);
		const off = harness();
		await off.controller.warm();
		expect(off.warmModel).not.toHaveBeenCalled();
		cfgSttKeepLoaded.set(settings, true);
		cfgSttEnabled.set(settings, false);
		const disabled = harness();
		await disabled.controller.warm();
		expect(disabled.warmModel).not.toHaveBeenCalled();
	}, 30_000);

	it("swallows a failed warm without throwing, and cancels a pending warm on dispose", async () => {
		const { warmModel, controller: ctrl } = harness();
		warmModel.mockRejectedValue(new Error("worker unavailable"));
		await expect(ctrl.warm()).resolves.toBeUndefined();

		const called = Promise.withResolvers<void>();
		warmModel.mockImplementation((_key, options) => {
			called.resolve();
			const { promise, reject } = Promise.withResolvers<boolean>();
			options?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			return promise;
		});
		const warming = ctrl.warm();
		await called.promise;
		ctrl.dispose();
		await expect(warming).resolves.toBeUndefined();
	}, 30_000);
});
