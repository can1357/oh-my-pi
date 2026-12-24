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
import { createGenerateSoundTool, type GenerateSoundParams } from "@oh-my-pi/pi-coding-agent/tools/generate-sound";
import { decodeWav, joinWav, readPcm16Wav } from "@oh-my-pi/pi-coding-agent/tts/wav";
import { writeBytesAtomically } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const FRAMES = 480;
const taskId = (digit: number) => `audiogen_${String(digit).repeat(32)}`;
const model = buildModel(seedModels("openai-codex").find(seed => seed.id === "sound")!);
const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } };
const token = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const tool = createGenerateSoundTool(() => cwd);

let dir: TempDir;
let cwd: string;
/** Tool names and arguments the fake service received. */
let calls: { name: string; args: Record<string, unknown> }[];
let ctx: CustomToolContext;

/** Small 48 kHz stereo PCM16 WAV with every sample set to `amplitude`, the format OpenAI Sound returns. */
function stereoWav(amplitude: number): Uint8Array {
	const samples = new Int16Array(FRAMES * 2).fill(Math.round(amplitude * 32_767));
	return joinWav([{ channels: 2, sampleRate: 48_000, samples: new Uint8Array(samples.buffer) }]).wav;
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

async function run(params: GenerateSoundParams): Promise<string> {
	const { content } = await tool.execute("sound", params, undefined, ctx);
	return content.map(part => (part.type === "text" ? part.text : "")).join("");
}

const inCwd = (name: string) => path.join(cwd, name);
const clip = { op: "generate", description: "hum", seconds: 1 } as const;

describe("generate_sound", () => {
	test("extends a clip from its file alone and writes the whole recording", async () => {
		await run({ ...clip, output_path: "hum.wav" });
		await run({ ...clip, output_path: "long.wav", extend_path: "hum.wav" });
		expect(calls.map(call => call.name)).toEqual([
			"sound.generate_audio",
			"sound.get_audio_result",
			"sound.extend_audio",
		]);
		expect(calls[1]!.args).toEqual({ task_id: taskId(1) });

		const { pcm } = decodeWav(await fs.readFile(inCwd("long.wav")));
		expect(pcm).toHaveLength(2 * FRAMES);
		expect(pcm[0]).toBeCloseTo(0.1, 3);
		expect(pcm.at(-1)).toBeCloseTo(0.3, 3);

		// The joined file continues from the extension, not from the first clip.
		await run({ ...clip, output_path: "end.wav", extend_path: "long.wav" });
		expect(calls[3]!.args).toEqual({ task_id: taskId(3) });
	});

	test("rejects bad paths, edited clips and invalid arguments before the service is asked", async () => {
		await run({ ...clip, output_path: "hum.wav" });
		const { comment, ...hum } = readPcm16Wav(await fs.readFile(inCwd("hum.wav")));
		// ffmpeg keeps the comment when it changes the volume or trims a clip.
		await Bun.write(inCwd("louder.wav"), joinWav([readPcm16Wav(stereoWav(0.4))], comment).wav);
		await Bun.write(inCwd("trimmed.wav"), joinWav([{ ...hum, samples: hum.samples.subarray(40) }], comment).wav);
		await Bun.write(inCwd("other.wav"), stereoWav(0.1));
		await Bun.write(inCwd("notes.wav"), "not a wav");
		await fs.mkdir(inCwd("existing-dir.wav"));
		await Bun.write(inCwd("not-a-dir"), "x");
		calls = [];

		const guidance = (...until: number[]) => until.map(end => ({ until: end, scale: 1 }));
		const badCases: [Partial<GenerateSoundParams>, string][] = [
			[{ output_path: "hum.mp3" }, "must end in .wav"],
			[{ output_path: "existing-dir.wav" }, "is a directory"],
			[{ output_path: "not-a-dir/a.wav" }, "Cannot use the folder of output_path"],
			[{ extend_path: "" }, "is not a file"],
			[{ extend_path: "existing-dir.wav" }, "is not a file"],
			[{ extend_path: "missing.wav" }, "not found"],
			[{ extend_path: "notes.wav" }, "Not a WAVE file"],
			[{ extend_path: "other.wav" }, "Only an unmodified WAV"],
			[{ extend_path: "louder.wav" }, "Only an unmodified WAV"],
			[{ extend_path: "trimmed.wav" }, "Only an unmodified WAV"],
			[{ extend_path: "other.wav", voice_id: "voice_a" }, "not both"],
			[{ voice_id: "" }, "voice_id cannot be empty"],
			[{ seconds: 1.25 }, "0.1-second"],
			[{ sections: [] }, "cannot be empty"],
			[{ sections: [{ description: "x", start: 1 }] }, "both start and end"],
			[{ sections: [{ description: "x", start: 2, end: 1 }] }, "end > start"],
			[{ transcript_mode: "description" }, "Omit transcript_mode"],
			[{ sampling: { guidance: guidance(10) } }, "need sampling.steps"],
			[{ sampling: { steps: 20, guidance: guidance(10, 10) } }, "increasing until"],
			[{ sampling: { steps: 20, guidance: guidance(10, 15) } }, "must end at sampling.steps (20)"],
			[{ sampling: { steps: 20, transcript: [] } }, "must end at sampling.steps (20)"],
		];
		for (const [args, message] of badCases) {
			await expect(run({ ...clip, output_path: "a.wav", ...args })).rejects.toThrow(message);
		}
		expect(calls).toHaveLength(0);
	});

	test("matches whole words in voice search and asks only the chosen source", async () => {
		const male = await run({ op: "voices", query: "male" });
		expect(male.split("\n").slice(1)).toEqual(["voice_b: Calm male British narrator"]);
		calls = [];
		const saved = await run({ op: "voices", source: "saved" });
		expect(saved.split("\n").slice(1)).toEqual(["voice_saved (saved): Saved studio host"]);
		expect(calls).toHaveLength(1);
	});

	test("a pending extension joins the earlier clip once, when fetched through result", async () => {
		await run({ ...clip, output_path: "hum.wav" });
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
			const link = (extension: string) => ({
				type: "resource_link",
				name: `clip.${extension}`,
				uri: `sediment://${extension}`,
				_meta: { "openai/downloadUrl": wavUrl },
			});
			return Response.json({
				jsonrpc: "2.0",
				id: 1,
				result: {
					content: [
						link("wav"),
						link("dat"),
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
		const pending = await run({ ...clip, output_path: "hum.wav", extend_path: "hum.wav" });
		expect(pending).toContain(taskId(2));
		expect(pending).toContain('extend_path="hum.wav"');
		// Earlier clip is untouched while pending.
		expect(decodeWav(await fs.readFile(inCwd("hum.wav"))).pcm).toHaveLength(FRAMES);

		const fetchIt = { op: "result", task_id: taskId(2), extend_path: "hum.wav", output_path: "hum.wav" } as const;
		// The service says to append the file by hand; it is already joined, but its other notes still matter.
		const [saved, ...notes] = (await run(fetchIt)).split("\n");
		expect(saved).toContain("the earlier clip followed by its extension");
		expect(notes).toEqual(["The ending was shortened."]);
		const joined = await fs.readFile(inCwd("hum.wav"));
		const { pcm } = decodeWav(joined);
		expect(pcm).toHaveLength(2 * FRAMES);
		expect(pcm[0]).toBeCloseTo(0.1, 3);
		expect(pcm.at(-1)).toBeCloseTo(0.5, 3);

		await expect(run(fetchIt)).rejects.toThrow("already ends with this clip");
		expect(await fs.readFile(inCwd("hum.wav"))).toEqual(joined);
	});

	test("keeps the earlier clip and the task ID when the extension arrives incomplete", async () => {
		await run({ ...clip, output_path: "hum.wav" });
		const before = await fs.readFile(inCwd("hum.wav"));
		ctx.fetch = async (input, init) =>
			String(input).startsWith("https://files.example/")
				? new Response(stereoWav(0.3).slice(0, 100))
				: fetchImpl(input, init);
		const failure = run({ ...clip, output_path: "hum.wav", extend_path: "hum.wav" });
		await expect(failure).rejects.toThrow(/incomplete.*audiogen_3+.*extend_path="hum\.wav"/);
		expect(await fs.readFile(inCwd("hum.wav"))).toEqual(before);
	});

	test("says how to find out what happened when the answer to a paid request is lost", async () => {
		await run({ ...clip, output_path: "hum.wav" });
		const loseReplyTo =
			(lost: string): FetchImpl =>
			async (input, init) => {
				if (String(init?.body).includes(lost)) throw new TypeError("The socket connection was closed unexpectedly");
				return fetchImpl(input, init);
			};
		ctx.fetch = loseReplyTo("sound.generate_audio");
		await expect(run({ ...clip, output_path: "a.wav" })).rejects.toThrow('check op="result" without task_id');
		ctx.fetch = loseReplyTo("sound.extend_audio");
		await expect(run({ ...clip, output_path: "hum.wav", extend_path: "hum.wav" })).rejects.toThrow(
			/check op="result" without task_id.*task_id="<its ID>", extend_path="hum\.wav"/,
		);
		// Looking up the clip to extend comes before the paid request, so nothing can have been made.
		ctx.fetch = loseReplyTo("sound.get_audio_result");
		await expect(run({ ...clip, output_path: "a.wav", extend_path: "hum.wav" })).rejects.toThrow(
			/could not be loaded .*Clips belong to the ChatGPT login that made them\.$/,
		);
	});

	test("keeps the earlier clip when an extension is fetched again after its download failed", async () => {
		await run({ ...clip, output_path: "hum.wav" });
		const before = await fs.readFile(inCwd("hum.wav"));
		ctx.fetch = async (input, init) =>
			String(input).startsWith("https://files.example/")
				? new Response("expired", { status: 410 })
				: fetchImpl(input, init);
		const failure = run({ ...clip, output_path: "hum.wav", extend_path: "hum.wav" });
		await expect(failure).rejects.toThrow(/HTTP 410.*op="result", task_id="audiogen_3+", extend_path="hum\.wav"/);
		expect(await fs.readFile(inCwd("hum.wav"))).toEqual(before);

		// Following that advice into the same file adds the new part instead of replacing the clip.
		const advice = { op: "result", task_id: taskId(3), extend_path: "hum.wav", output_path: "hum.wav" } as const;
		await expect(run(advice)).rejects.toThrow('extend_path="hum.wav"');
		ctx.fetch = fetchImpl;
		await run(advice);
		expect(decodeWav(await fs.readFile(inCwd("hum.wav"))).pcm).toHaveLength(2 * FRAMES);
	});

	test.skipIf(process.platform === "win32")("extending in place keeps an owner-only file private", async () => {
		await run({ ...clip, output_path: "hum.wav" });
		await fs.chmod(inCwd("hum.wav"), 0o600);
		await run({ ...clip, output_path: "hum.wav", extend_path: "hum.wav" });
		expect((await fs.stat(inCwd("hum.wav"))).mode & 0o777).toBe(0o600);
	});

	test("an aborted write keeps the earlier file and leaves nothing behind", async () => {
		await Bun.write(inCwd("hum.wav"), "earlier");
		const write = writeBytesAtomically(inCwd("hum.wav"), stereoWav(0.1), 0o644, AbortSignal.abort());
		await expect(write).rejects.toThrow("aborted");
		expect(await fs.readdir(cwd)).toEqual(["hum.wav"]);
		expect(await Bun.file(inCwd("hum.wav")).text()).toBe("earlier");
	});

	test("waits for earlier batch writes before extending a clip", async () => {
		await run({ ...clip, output_path: "hum.wav" });
		await fs.rename(inCwd("hum.wav"), inCwd("later.wav"));
		calls = [];
		const { promise: earlierDone, resolve: finishEarlier } = Promise.withResolvers<void>();
		let sawWait = false;
		ctx.toolCall = {
			earlierSettled: matches => {
				sawWait = matches({ id: "prev", name: "generate_sound", effect: "write", args: {}, tool: undefined });
				return earlierDone;
			},
		} as CustomToolContext["toolCall"];
		const pending = run({ ...clip, output_path: "out.wav", extend_path: "hum.wav" });
		// Put the clip in place only after the call is already waiting on the batch barrier.
		await fs.rename(inCwd("later.wav"), inCwd("hum.wav"));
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

	test("lets lookups through as reads and treats everything that writes a file as a write", () => {
		for (const [args, tier] of [
			[{ op: "voices" }, "read"],
			[{ op: "result" }, "read"],
			[{ op: "voices", voice_id: "voice_b", output_path: "b.wav" }, "write"],
			[clip, "write"],
			[undefined, "write"],
		] as const) {
			expect(resolveApproval(tool, args, "yolo")).toMatchObject({ tier, policy: "allow" });
		}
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
