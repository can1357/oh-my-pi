/**
 * A fresh TUI mode with `stt.keepLoaded` warms its configured dictation model once the deferred startup work
 * starts catalog discovery, and never warms the built-in default before the catalog lists the configured model.
 */
import { describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as asrClient from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { createModeHarness } from "./helpers/tcodingagen19";

const GIGAAM = getBundledModel("local", "gigaam-multilingual-v2");

describe("InteractiveMode dictation warm at startup", () => {
	it("waits for startup catalog discovery and warms the configured model, never the built-in default", async () => {
		const warmed = Promise.withResolvers<void>();
		const warmModel = vi.spyOn(asrClient.sttClient, "warmModel").mockImplementation(async () => {
			warmed.resolve();
			return true;
		});
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		const discovery = Promise.withResolvers<void>();
		const waitingForRefresh = Promise.withResolvers<void>();
		let discovered = false;
		let refreshStarted = false;
		const settings = Settings.isolated({ "stt.enabled": true, "stt.keepLoaded": true });
		settings.setModelRole("dictation", `local/${GIGAAM.id}`);
		const h = await createModeHarness({
			session: ({ modelRegistry }) => {
				const realGetAvailable = modelRegistry.getAvailable.bind(modelRegistry);
				vi.spyOn(modelRegistry, "getAvailable").mockImplementation((kind = "chat") => {
					const models = realGetAvailable(kind);
					if (kind !== "all") return models;
					if (!discovered) return models.filter(model => model.provider !== "local");
					return models.some(model => model.provider === "local" && model.id === GIGAAM.id)
						? models
						: [...models, GIGAAM];
				});
				vi.spyOn(modelRegistry, "awaitBackgroundRefresh").mockImplementation(() => {
					if (!refreshStarted) return Promise.resolve();
					waitingForRefresh.resolve();
					return discovery.promise;
				});
				vi.spyOn(modelRegistry, "refreshInBackground").mockImplementation(() => {
					refreshStarted = true;
				});
				return { settings };
			},
		});
		try {
			await h.mode.init({
				suppressWelcomeIntro: true,
				startupBackgroundWork: () => {
					h.session.modelRegistry.refreshInBackground();
				},
			});
			// The init-time warm ran before any refresh was in flight: it skipped instead of warming the default.
			expect(warmModel).not.toHaveBeenCalled();

			await waitingForRefresh.promise;
			expect(warmModel).not.toHaveBeenCalled();

			discovered = true;
			discovery.resolve();
			await warmed.promise;
			expect(warmModel).toHaveBeenCalledTimes(1);
			expect(warmModel).toHaveBeenCalledWith("gigaam-multilingual-v2", {
				signal: expect.any(AbortSignal),
				keepLoaded: true,
			});
		} finally {
			await h.dispose();
		}
	}, 10_000);
});
