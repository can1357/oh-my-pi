import { afterEach, expect, it, spyOn, vi } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as audioModule from "@oh-my-pi/pi-coding-agent/utils/audio";
import * as videoModule from "@oh-my-pi/pi-coding-agent/utils/video";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Composer } from "../src/ui/composer/composer";

afterEach(() => {
	vi.restoreAllMocks();
});

const SAMPLE_PREPARED: audioModule.PreparedAudioResult = {
	audio: { type: "audio", data: "UklGRg==", mimeType: "audio/wav", durationSeconds: 2 },
	meta: {
		durationSec: 2,
		audioCodec: "pcm_s16le",
		sampleRate: 16000,
		channels: 1,
		bitrate: 256000,
		formatName: "wav",
	},
	transcoded: false,
	waveform: [0.5, 1],
};

function createHarness(dir: TempDir) {
	const oldArtifactsDir = dir.join("artifacts-old");
	const newArtifactsDir = dir.join("artifacts-new");
	const currentSession = { id: "sess-old", artifactsDir: oldArtifactsDir };
	const composer = new Composer();
	const showStatus = vi.fn();
	const ctx = {
		composer,
		shell: { focused: () => composer.field },
		sessionManager: {
			getCwd: () => dir.path(),
			getSessionId: () => currentSession.id,
			getArtifactsDir: () => currentSession.artifactsDir,
		},
		showStatus,
		session: { model: undefined },
	} as unknown as InteractiveModeContext;
	return {
		controller: new InputController(ctx),
		composer,
		showStatus,
		oldArtifactsDir,
		newArtifactsDir,
		switchSession() {
			currentSession.id = "sess-new";
			currentSession.artifactsDir = newArtifactsDir;
		},
	};
}

async function listAttachedAudio(artifactsDir: string): Promise<string[]> {
	const entries = await fsp.readdir(artifactsDir, { recursive: true });
	return entries.filter(entry => path.basename(entry).startsWith("attached-audio-"));
}

it("does not copy or attach a pasted recording into the next session after /new", async () => {
	using dir = TempDir.createSync("omp-audio-paste-");
	const h = createHarness(dir);
	await fsp.mkdir(h.oldArtifactsDir, { recursive: true });
	await fsp.mkdir(h.newArtifactsDir, { recursive: true });
	const wavPath = dir.join("note.wav");
	await Bun.write(wavPath, "RIFFtest");

	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<audioModule.PreparedAudioResult>();
	spyOn(audioModule, "prepareAudioContent").mockImplementation(async () => {
		started.resolve();
		return finish.promise;
	});

	const pasting = h.controller.handleImagePathPaste(wavPath);
	await started.promise;
	// User clears the loading chip and switches to a new session while preparation is running.
	h.composer.clearDraft({ recall: false });
	h.switchSession();
	finish.resolve(SAMPLE_PREPARED);
	await pasting;

	expect(await listAttachedAudio(h.oldArtifactsDir)).toEqual([]);
	expect(await listAttachedAudio(h.newArtifactsDir)).toEqual([]);
	expect(h.composer.pendingAudios).toHaveLength(0);
	expect(h.showStatus).not.toHaveBeenCalled();
});

it("drops a stale AudioError after a session switch instead of writing into the new composer", async () => {
	using dir = TempDir.createSync("omp-audio-paste-err-");
	const h = createHarness(dir);
	const wavPath = dir.join("note.wav");
	await Bun.write(wavPath, "RIFFtest");

	const started = Promise.withResolvers<void>();
	const finish = Promise.withResolvers<audioModule.PreparedAudioResult>();
	spyOn(audioModule, "prepareAudioContent").mockImplementation(async () => {
		started.resolve();
		return finish.promise;
	});

	const pasting = h.controller.handleImagePathPaste(wavPath);
	await started.promise;
	h.switchSession();
	finish.reject(new audioModule.AudioError("too long"));
	await pasting;

	expect(h.composer.pendingAudios).toHaveLength(0);
	expect(h.composer.text()).toBe("");
	expect(h.showStatus).not.toHaveBeenCalled();
});

it("skips preparing an audio-only WebM paste if the session changed while probing", async () => {
	using dir = TempDir.createSync("omp-audio-paste-webm-");
	const h = createHarness(dir);
	await fsp.mkdir(h.oldArtifactsDir, { recursive: true });
	await fsp.mkdir(h.newArtifactsDir, { recursive: true });
	const webmPath = dir.join("voice.webm");
	await Bun.write(webmPath, "webm");

	const started = Promise.withResolvers<void>();
	const finishProbe = Promise.withResolvers<videoModule.VideoMetadata>();
	spyOn(videoModule, "probeVideo").mockImplementation(async () => {
		started.resolve();
		return finishProbe.promise;
	});
	const prepare = spyOn(audioModule, "prepareAudioContent").mockResolvedValue(SAMPLE_PREPARED);

	const pasting = h.controller.handleImagePathPaste(webmPath);
	await started.promise;
	h.switchSession();
	finishProbe.resolve({
		durationSec: 2,
		videoCodec: undefined,
		audioCodec: "opus",
		width: undefined,
		height: undefined,
		fps: undefined,
		formatName: "matroska,webm",
	});
	await pasting;

	expect(prepare).not.toHaveBeenCalled();
	expect(await listAttachedAudio(h.oldArtifactsDir)).toEqual([]);
	expect(await listAttachedAudio(h.newArtifactsDir)).toEqual([]);
	expect(h.composer.pendingAudios).toHaveLength(0);
});
