/**
 * A URL read of audio or video downloads the bytes into omp's own temp dir and reads them from there.
 * On Linux the sandbox hides the host's temp dir, so that read runs outside the contained call:
 * a contained `read https://…/talk.wav:transcript` and a contained video read still succeed. Skips
 * where no backend exists or ffmpeg/ffprobe are missing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { completeSimple } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as fetchModule from "@oh-my-pi/pi-coding-agent/tools/fetch";
import type { FetchedMedia, ReadUrlEntry } from "@oh-my-pi/pi-coding-agent/tools/fetch";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { findMediaBinary } from "@oh-my-pi/pi-coding-agent/utils/video";
import {
	beginContainedSandboxTest,
	CONTAINED_SOURCE_RUNS,
	type ContainedSandboxTest,
	containedToolSession,
	endContainedSandboxTest,
	SANDBOX_BACKEND_PRESENT,
} from "../helpers/sandbox-test-state";

const hasFfmpeg = Boolean(findMediaBinary("ffmpeg") && findMediaBinary("ffprobe"));

function openaiModel(id: string) {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
		contextWindow: 1_050_000,
		maxTokens: 128_000,
	} as ModelSpec<"openai-responses">);
}

/** The side model that writes transcripts, and the active one: it takes images, not video. */
const visionModel = openaiModel("gpt-6.3-astra");
const activeModel = openaiModel("gpt-6.2-astra");

let fixture: ContainedSandboxTest;

beforeEach(async () => {
	fixture = await beginContainedSandboxTest("contained-fetched-media");
});

afterEach(() => endContainedSandboxTest(fixture));

function ffmpeg(output: string, ...input: string[]): Uint8Array {
	const run = Bun.spawnSync(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", ...input, output]);
	if (run.exitCode !== 0) throw new Error(`ffmpeg: ${run.stderr.toString()}`);
	return fs.readFileSync(output);
}

/** The download `fetchReadUrl` reports for `url`: omp then reads `media` as a local file. */
function fetched(url: string, media: FetchedMedia): ReadUrlEntry {
	return {
		details: { url, finalUrl: url, contentType: "", method: "binary", notes: [] },
		output: "",
		content: "",
		media,
	} as unknown as ReadUrlEntry;
}

describe.skipIf(!SANDBOX_BACKEND_PRESENT || !CONTAINED_SOURCE_RUNS || !hasFfmpeg)(
	"fetched media under the sandbox",
	() => {
		function reader(): ReadTool {
			const session = {
				...containedToolSession(fixture),
				settings: Settings.isolated({ "lsp.enabled": false, modelRoles: { vision: "openai/gpt-6.3-astra" } }),
				getActiveModel: () => activeModel,
				getActiveModelString: () => `${activeModel.provider}/${activeModel.id}`,
				modelRegistry: { getAvailable: () => [activeModel, visionModel], resolver: () => async () => "test-key" },
			} as unknown as ToolSession;
			const noRequest = (() => {
				throw new Error("no model request expected");
			}) as unknown as typeof completeSimple;
			return new ReadTool(session, noRequest);
		}

		function download(url: string, media: FetchedMedia): void {
			vi.spyOn(fetchModule, "fetchReadUrl").mockResolvedValue(fetched(url, media));
		}

		it("transcribes a downloaded recording", async () => {
			const wav = path.join(fixture.outside, "quiet.wav");
			const bytes = ffmpeg(wav, "sine=frequency=440:duration=1,volume=0.0001");
			const url = "https://media.example/talk.wav";
			download(url, { bytes, extension: ".wav" });

			const result = await reader().execute("call-url-transcript", { path: `${url}:transcript` });

			const text = result.content.map(part => (part.type === "text" ? part.text : "")).join("");
			expect(text).toContain(`The audio of ${url} is silent`);
		}, 60_000);

		it("probes a downloaded video", async () => {
			const mp4 = path.join(fixture.outside, "clip.mp4");
			const bytes = ffmpeg(mp4, "testsrc=duration=1:size=64x48:rate=25", "-c:v", "mpeg4");
			const url = "https://media.example/clip.mp4";
			download(url, { bytes, extension: ".mp4" });

			const result = await reader().execute("call-url-video", { path: url });

			expect(result.content.some(part => part.type === "image")).toBe(true);
		}, 60_000);
	},
);
