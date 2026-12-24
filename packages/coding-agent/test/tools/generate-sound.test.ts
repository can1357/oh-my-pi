import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { generateSoundTool } from "@oh-my-pi/pi-coding-agent/tools/generate-sound";
import { decodeWav, encodeWav, joinWav, readWavComment } from "@oh-my-pi/pi-coding-agent/tts/wav";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const RATE = 48_000;
const FRAMES = 480;
const taskId = (digit: number) => `audiogen_${String(digit).repeat(32)}`;
const model = buildModel(seedModels("openai-codex").find(seed => seed.id === "sound")!);
const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } };
const token = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

let dir: TempDir;
let cwd: string;
/** Tool names and arguments the fake service received. */
let calls: { name: string; args: Record<string, unknown> }[];
let ctx: CustomToolContext;

/** Small 48 kHz stereo PCM16 WAV with every sample set to `amplitude` (same format OpenAI Sound returns). */
function stereoWav(amplitude: number, frames = FRAMES): Uint8Array {
	const dataBytes = frames * 4;
	const wav = new Uint8Array(44 + dataBytes);
	const view = new DataView(wav.buffer);
	const write = (offset: number, text: string) => {
		for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
	};
	write(0, "RIFF");
	view.setUint32(4, wav.length - 8, true);
	write(8, "WAVE");
	write(12, "fmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 2, true);
	view.setUint32(24, RATE, true);
	view.setUint32(28, RATE * 4, true);
	view.setUint16(32, 4, true);
	view.setUint16(34, 16, true);
	write(36, "data");
	view.setUint32(40, dataBytes, true);
	const sample = Math.round(amplitude * 32_767);
	for (let offset = 44; offset < wav.length; offset += 2) view.setInt16(offset, sample, true);
	return wav;
}

/** Fake service: clip N has amplitude N/10; voices include opposite-gender wording to test whole-word search. */
const fetchImpl: FetchImpl = async (input, init) => {
	const url = String(input);
	const file = /clip-(\d)\.wav$/.exec(url);
	if (file) return new Response(stereoWav(Number(file[1]) / 10));
	const { name, arguments: args } = JSON.parse(String(init?.body)).params;
	calls.push({ name, args });
	const voices = args.source
		? [
				{ voice_id: "voice_a", description: "Loud female announcer" },
				{ voice_id: "voice_b", description: "Calm male British narrator" },
				{ voice_id: "voice_c", description: "Calm sleepy whisper" },
			]
		: [{ voice_id: "voice_saved", description: "Saved studio host" }];
	const digit = name === "sound.get_audio_result" ? 1 : calls.filter(call => call.name !== name).length + 1;
	const link = (extension: string) => ({
		type: "resource_link",
		name: `clip.${extension}`,
		uri: `sediment://file_${digit}`,
		mimeType: extension === "wav" ? "audio/wav" : "application/octet-stream",
		_meta: { "openai/downloadUrl": `https://files.example/clip-${digit}.${extension}` },
	});
	const structured: Record<string, unknown> = {
		"sound.list_voices": { voices },
		"sound.get_voice": { voice_id: args.voice_id, description: "Calm British\nnarrator" },
		"sound.create_voice": { voice_id: "voice_new" },
		"sound.list_generations": {
			generations: [{ task_id: taskId(1), created_at: args.after ? "older" : "newer", prompt_preview: "rain" }],
			next_cursor: args.after ? null : "cursor-1",
		},
	};
	const structuredContent = structured[name];
	const content = structuredContent
		? []
		: [link("wav"), link("dat"), { type: "text", text: `Task ID: ${taskId(digit)}` }];
	return Response.json({ jsonrpc: "2.0", id: 1, result: { content, structuredContent } });
};

beforeEach(async () => {
	dir = TempDir.createSync("@omp-generate-sound-");
	cwd = dir.path();
	calls = [];
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("openai-codex", token);
	const modelRegistry = new ModelRegistry(authStorage);
	modelRegistry.getAvailable = (kind = "chat") => (kind === "all" || modelKind(model) === kind ? [model] : []);
	ctx = {
		fetch: fetchImpl,
		sessionManager: SessionManager.inMemory(cwd),
		modelRegistry,
		model: undefined,
		settings: Settings.isolated(),
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
});

afterEach(async () => {
	await dir.remove();
});

async function run(params: Parameters<typeof generateSoundTool.execute>[1]): Promise<string> {
	const { content } = await generateSoundTool.execute("sound", params, undefined, ctx);
	return content.map(part => (part.type === "text" ? part.text : "")).join("");
}

describe("generate_sound", () => {
	test("extends a clip from its file alone and writes the whole recording", async () => {
		await run({ op: "generate", description: "hum", seconds: 1, output_path: "hum.wav" });
		await run({ op: "generate", description: "hum on", seconds: 1, output_path: "long.wav", extend: "hum.wav" });
		expect(calls.map(call => call.name)).toEqual([
			"sound.generate_audio",
			"sound.get_audio_result",
			"sound.extend_audio",
		]);
		expect(calls[1]!.args).toEqual({ task_id: taskId(1) });

		const { pcm } = decodeWav(await fs.readFile(path.join(cwd, "long.wav")));
		expect(pcm).toHaveLength(2 * FRAMES);
		expect(pcm[0]).toBeCloseTo(0.1, 3);
		expect(pcm.at(-1)).toBeCloseTo(0.3, 3);

		// The joined file continues from the extension, not from the first clip.
		await run({ op: "generate", description: "hum end", seconds: 1, output_path: "end.wav", extend: "long.wav" });
		expect(calls[3]!.args).toEqual({ task_id: taskId(3) });
	});

	test("rejects bad paths, converted clips and invalid arguments before the service is asked", async () => {
		const clip = { op: "generate", description: "hum", seconds: 1 } as const;
		await Bun.write(path.join(cwd, "other.wav"), stereoWav(0.1));
		const monoWithTag = joinWav([encodeWav(new Float32Array(10), 16_000)], `omp generate_sound ${taskId(1)}`).wav;
		await Bun.write(path.join(cwd, "mono.wav"), monoWithTag);
		await fs.mkdir(path.join(cwd, "existing-dir.wav"));
		await Bun.write(path.join(cwd, "not-a-dir"), "x");

		const badCases: [Parameters<typeof generateSoundTool.execute>[1], string][] = [
			[{ ...clip, output_path: "hum.mp3" }, "must end in .wav"],
			[{ ...clip, output_path: "existing-dir.wav" }, "is a directory"],
			[{ ...clip, output_path: "not-a-dir/a.wav" }, "ENOTDIR"],
			[{ ...clip, output_path: "a.wav", extend: "" }, "must be a path"],
			[{ ...clip, output_path: "a.wav", extend: "missing.wav" }, "not found"],
			[{ ...clip, output_path: "a.wav", extend: "other.wav" }, "Only a WAV written"],
			[{ ...clip, output_path: "a.wav", extend: "mono.wav" }, "48 kHz stereo"],
			[{ ...clip, output_path: "a.wav", extend: "other.wav", voice_id: "voice_a" }, "not both"],
			[{ ...clip, output_path: "a.wav", voice_id: "" }, "voice_id cannot be empty"],
			[{ ...clip, output_path: "a.wav", seconds: 1.25 }, "0.1-second"],
			[{ ...clip, output_path: "a.wav", sections: [] }, "cannot be empty"],
			[{ ...clip, output_path: "a.wav", sections: [{ description: "x", start: 1 }] }, "both start and end"],
			[{ ...clip, output_path: "a.wav", sections: [{ description: "x", start: 2, end: 1 }] }, "end > start"],
			[{ ...clip, output_path: "a.wav", transcript_mode: "description" }, "Omit transcript_mode"],
		];
		for (const [args, message] of badCases) {
			await expect(run(args)).rejects.toThrow(message);
		}
		expect(calls).toHaveLength(0);
	});

	test("matches whole words in voice search and filters by source", async () => {
		const male = await run({ op: "voices", query: "male" });
		expect(male.split("\n").slice(1)).toEqual(["voice_b: Calm male British narrator"]);
		const saved = await run({ op: "voices", source: "saved" });
		expect(saved.split("\n").slice(1)).toEqual(["voice_saved (saved): Saved studio host"]);
	});

	test("pending extensions can be joined when fetched through result, without losing the earlier audio", async () => {
		await run({ op: "generate", description: "hum", seconds: 1, output_path: "hum.wav" });
		let step = 0;
		ctx.fetch = async (input, init) => {
			const url = String(input);
			if (url.endsWith("ext.wav")) return new Response(stereoWav(0.5));
			const { name } = JSON.parse(String(init?.body)).params;
			step += 1;
			if (name === "sound.extend_audio") {
				return Response.json({
					jsonrpc: "2.0",
					id: 1,
					result: { content: [{ type: "text", text: `Still working.\nTask ID: ${taskId(2)}` }] },
				});
			}
			const wavUrl = step === 1 ? "https://files.example/clip-1.wav" : "https://files.example/ext.wav";
			return Response.json({
				jsonrpc: "2.0",
				id: 1,
				result: {
					content: [
						{
							type: "resource_link",
							name: "clip.wav",
							uri: "sediment://w",
							_meta: { "openai/downloadUrl": wavUrl },
						},
						{
							type: "resource_link",
							name: "clip.dat",
							uri: "sediment://d",
							_meta: { "openai/downloadUrl": wavUrl },
						},
						{
							type: "text",
							text: "This WAV contains only the extension. Append it to the previous recording for full playback. Keep the matching continuation file to extend this clip.",
						},
						{ type: "text", text: "The ending was shortened." },
						{ type: "text", text: `Task ID: ${taskId(2)}` },
					],
				},
			});
		};
		const pending = await run({
			op: "generate",
			description: "hum on",
			seconds: 1,
			output_path: "hum.wav",
			extend: "hum.wav",
		});
		expect(pending).toContain(taskId(2));
		expect(pending).toContain('extend="hum.wav"');
		// Earlier clip is untouched while pending.
		expect(decodeWav(await fs.readFile(path.join(cwd, "hum.wav"))).pcm).toHaveLength(FRAMES);

		const finished = await run({ op: "result", task_id: taskId(2), extend: "hum.wav", output_path: "hum.wav" });
		// The service says to append the file by hand; it is already joined, but its other notes still matter.
		const [saved, ...notes] = finished.split("\n");
		expect(saved).toContain("the earlier clip followed by its extension");
		expect(notes).toEqual(["The ending was shortened."]);
		const joined = await fs.readFile(path.join(cwd, "hum.wav"));
		const { pcm } = decodeWav(joined);
		expect(pcm).toHaveLength(2 * FRAMES);
		expect(pcm[0]).toBeCloseTo(0.1, 3);
		expect(pcm.at(-1)).toBeCloseTo(0.5, 3);
		expect(readWavComment(joined)).toBe(`omp generate_sound ${taskId(2)}`);
	});

	test("keeps the task ID if saving a paid clip fails (e.g. a non-WAV body)", async () => {
		ctx.fetch = async (input, init) => {
			if (String(input).startsWith("https://files.example/")) return new Response("not a wav");
			return fetchImpl(input, init);
		};
		await expect(run({ op: "generate", description: "hum", seconds: 1, output_path: "hum.wav" })).rejects.toThrow(
			taskId(1),
		);
	});

	test("waits for earlier batch writes before extending a clip", async () => {
		const { promise: earlierDone, resolve: finishEarlier } = Promise.withResolvers<void>();
		let sawWait = false;
		ctx.toolCall = {
			earlierSettled: matches => {
				sawWait = matches({ id: "prev", name: "generate_sound", effect: "write", args: {}, tool: undefined });
				return earlierDone;
			},
		} as CustomToolContext["toolCall"];
		const pending = run({
			op: "generate",
			description: "hum on",
			seconds: 1,
			output_path: "out.wav",
			extend: "hum.wav",
		});
		// Write the clip only after the call is already waiting on the batch barrier.
		await Bun.write(path.join(cwd, "hum.wav"), joinWav([stereoWav(0.1)], `omp generate_sound ${taskId(1)}`).wav);
		finishEarlier();
		await pending;
		expect(sawWait).toBe(true);
		expect(calls.map(call => call.name)).toEqual(["sound.get_audio_result", "sound.extend_audio"]);
	});

	test("ranks voices by how many query words they match and drops the rest", async () => {
		const text = await run({ op: "voices", query: "calm, British" });
		expect(text.split("\n").slice(1)).toEqual([
			"voice_b: Calm male British narrator",
			"voice_c: Calm sleepy whisper",
		]);
	});

	test("shows one voice without writing a file", async () => {
		expect(await run({ op: "voices", voice_id: "voice_b" })).toBe("voice_b: Calm British narrator");
		expect(calls).toEqual([{ name: "sound.get_voice", args: { voice_id: "voice_b" } }]);
	});

	test("saves a voice only from a complete request, and asks first wherever approvals apply", async () => {
		await expect(run({ op: "create_voice", description: "Old sailor" })).rejects.toThrow("needs script");
		expect(calls).toHaveLength(0);
		const request = { op: "create_voice", description: "Old sailor", script: "The harbor was quiet." } as const;
		expect(await run(request)).toContain("voice_new");
		expect(calls).toEqual([
			{ name: "sound.create_voice", args: { description: "Old sailor", script_hint: "The harbor was quiet." } },
		]);

		expect(resolveApproval(generateSoundTool, request, "write").policy).toBe("prompt");
		expect(resolveApproval(generateSoundTool, { op: "voices" }, "write").policy).toBe("allow");
		expect(resolveApproval(generateSoundTool, undefined, "write").tier).toBe("write");
	});

	test("pages through past clips with the cursor it prints", async () => {
		const newest = await run({ op: "result" });
		expect(newest).toBe(`${taskId(1)} newer: rain\nOlder clips: after="cursor-1"`);
		expect(await run({ op: "result", after: "cursor-1" })).toBe(`${taskId(1)} older: rain`);
	});

	test("offline mode never reaches the service from another provider's session", async () => {
		ctx.settings = Settings.isolated({ "models.offline": true });
		await expect(run({ op: "voices" })).rejects.toThrow("offline mode");
		expect(calls).toHaveLength(0);
	});
});
