import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings, settings } from "../src/config/settings";
import * as asrClient from "../src/stt/asr-client";
import * as downloader from "../src/stt/downloader";
import { STTController, type STTControllerDependencies } from "../src/stt/stt-controller";
import { evaluateSubmitTrigger, type SttSubmitTrigger } from "../src/stt/submit-trigger";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

import { cfgSttSubmitTrigger } from "@oh-my-pi/pi-coding-agent/stt/settings";

import { dictationEditor, dictationOptions } from "./helpers/Ucodingagen26";

const DICTATION_MODELS = [getBundledModel("local", "whisper-base")];
const registry: STTControllerDependencies["registry"] = {
	getError: () => undefined,
	getAvailable: () => DICTATION_MODELS,
	getAll: () => DICTATION_MODELS,
	getDiscoveryProviderId: () => undefined,
	resolver: () => () => "test-key",
};

describe("evaluateSubmitTrigger", () => {
	it.each<[SttSubmitTrigger, string, boolean, number?]>([
		["never", "submit.", false],
		["release", "", false],
		["release", "  hello  ", false],
		["release", "hello world", true],
		["release-complete", "hello world", false],
		["release-complete", "hello.", true],
		["release-complete", "hello？", true],
		["release-complete", "hello！", true],
		["release-complete", "hello。", true],
		["release-complete", "hello…", true],
		["say-submit", "SUBMIT", true, 6],
		["say-submit", "submit!", true, 7],
		["say-submit", "please submit", true, 7],
		["say-submit", "please submit.", true, 8],
		["say-submit", "please submit  ", true, 9],
		["say-submit", "please autosubmit", true, 11],
		["say-submit", "please submitting", true, 11],
		["say-submit", "submit please", false],
		["say-submit", "", false],
	])("%s evaluates %j", (trigger, text, submit, trimTrailing = 0) => {
		expect(evaluateSubmitTrigger(text, trigger)).toEqual({ submit, trimTrailing });
	});
});

describe("STTController submit trigger integration", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	async function transcribeStream(transcript: string, trigger: SttSubmitTrigger, manualSubmit?: boolean) {
		cfgSttSubmitTrigger.set(settings, trigger);
		vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
			pushAudio: vi.fn(),
			stop: vi.fn().mockResolvedValue(transcript),
			cancel: vi.fn(),
		});
		const editor = dictationEditor();
		const options = { ...dictationOptions(), manualSubmit };
		controller = new STTController(async () => ({ stop: vi.fn() }), { settings, registry });

		await controller.toggle(editor, options);
		expect(controller.state).toBe("recording");
		await controller.toggle(editor, options);
		expect(controller.state).toBe("idle");

		return editor;
	}

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		settings.setModelRole("dictation", "local/whisper-base");
		cfgSttSubmitTrigger.set(settings, "never");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
	});

	it.each<[string, SttSubmitTrigger, boolean, number, number?]>([
		["hello world", "release", false, 1],
		["hello", "release", false, 0],
		["please review this submit.", "say-submit", false, 1, 8],
		["please review this submit.", "say-submit", true, 0],
	])("commits %j with %s (manual submit: %s)", async (text, trigger, manualSubmit, submissions, trim = undefined) => {
		const editor = await transcribeStream(text, trigger, manualSubmit);
		expect(editor.commitVolatileText).toHaveBeenCalledWith(text);
		expect(editor.submit).toHaveBeenCalledTimes(submissions);
		if (trim === undefined) expect(editor.deleteBeforeCursor).not.toHaveBeenCalled();
		else expect(editor.deleteBeforeCursor).toHaveBeenCalledWith(trim);
	});
});
