import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaKind } from "@oh-my-pi/pi-coding-agent/stencil/media-roster";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { resolveApproval } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { mediaAvailability } from "@oh-my-pi/pi-coding-agent/tools/media/availability";
import { createMediaPrelude } from "@oh-my-pi/pi-coding-agent/tools/media/prelude-definition";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media/types";
import { decodeWav, joinWav, readPcm16Wav } from "@oh-my-pi/pi-coding-agent/tts/wav";
import { writeBytesAtomically } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const FRAMES = 480;
const taskId = (digit: number) => `audiogen_${String(digit).repeat(32)}`;
const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } };
const token = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
const SOUND_ON = { "media.sound.enabled": true };

let dir: TempDir;
let cwd: string;
/** Tool names and arguments the fake service received. */
let calls: { name: string; args: Record<string, unknown> }[];
let ctx: MediaContext;
/** Hosted kinds of the session's Stencil login. */
let kinds: MediaKind[];

const prelude = createMediaPrelude({
	available: () => mediaAvailability(ctx.settings!, ctx.modelRegistry, ctx.model, kinds),
	context: () => ctx,
});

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
	const digit = name === "sound.get_audio_result" ? Number(String(args.task_id).at(-1)) : calls.length;
	const link = (extension: string) => ({
		type: "resource_link",
		name: `clip.${extension}`,
		uri: `sediment://file_${digit}`,
		mimeType: extension === "wav" ? "audio/wav" : "application/octet-stream",
		_meta: { "openai/downloadUrl": `https://files.example/clip-${digit}.${extension}` },
	});
	const structured: Record<string, unknown> = {
		"sound.list_voices": { voices },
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
	dir = TempDir.createSync("@omp-media-sound-");
	cwd = dir.path();
	calls = [];
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("openai-codex", token);
	kinds = [];
	ctx = {
		fetch: fetchImpl,
		sessionManager: SessionManager.inMemory(cwd),
		modelRegistry: new ModelRegistry(authStorage),
		model: undefined,
		settings: Settings.isolated(SOUND_ON),
	};
});

afterEach(async () => {
	await dir.remove();
});

type Options = Record<string, unknown>;

/** Call `media.sound.<action>` the way the eval kernels do. */
async function call(op: string, args: unknown[], kwargs: Options = {}) {
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: ctx.settings!,
		getEvalPreludes: () => [prelude],
	};
	const { content, details } = await invokeEvalPrelude(
		"media",
		{ op, args, kwargs },
		{ session, toolCallId: `prelude-media-${crypto.randomUUID()}` },
	);
	return { text: content.map(part => (part.type === "text" ? part.text : "")).join(""), details };
}

const gen = (options: Options) => call("sound.gen", ["hum", { duration: 1, ...options }]);
const extend = (audio: unknown, options: Options) => call("sound.extend", [audio, "hum", { after: 1, ...options }]);
const fetchClip = (id: unknown, options: Options) => call("sound.fetch", [id, options]);

const inCwd = (name: string) => path.join(cwd, name);
const samplesOf = async (name: string) => decodeWav(await fs.readFile(inCwd(name))).pcm;
const savedFile = (details: unknown) => (details as { files: { path: string }[] }).files[0]!.path;
/** The `media.sound.fetch(…)` call an answer tells the model to make next, run as written. */
function followAdvice(advice: string) {
	const [, args] = /media\.sound\.fetch\((.*?)\)[;.]/.exec(advice) ?? [];
	return call("sound.fetch", JSON.parse(`[${args}]`));
}
const failureOf = (failing: Promise<unknown>): Promise<string> =>
	failing.then(
		() => "",
		error => String(error),
	);

describe("media.sound", () => {
	test("extends a clip from its file alone and writes the whole recording", async () => {
		const { details } = await gen({ outputPath: "hum.wav" });
		await call("sound.extend", [(details as { files: unknown[] }).files[0], "hum", { outputPath: "long.wav" }]);
		expect(calls.map(({ name }) => name)).toEqual([
			"sound.generate_audio",
			"sound.get_audio_result",
			"sound.extend_audio",
		]);
		expect(calls[1]!.args).toEqual({ task_id: taskId(1) });

		const pcm = await samplesOf("long.wav");
		expect(pcm).toHaveLength(2 * FRAMES);
		expect(pcm[0]).toBeCloseTo(0.1, 3);
		expect(pcm.at(-1)).toBeCloseTo(0.3, 3);

		// The joined file continues from the extension, not from the first clip.
		await extend("long.wav", { outputPath: "end.wav" });
		expect(calls[3]!.args).toEqual({ task_id: taskId(3) });
	});

	test("rejects bad paths, edited clips and invalid arguments before the service is asked", async () => {
		await gen({ outputPath: "hum.wav" });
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
		const badOptions: [Options, string][] = [
			[{ outputPath: "not-a-dir/a.wav" }, "Cannot use the folder of outputPath"],
			[{ duration: undefined }, "duration"],
			[{ duration: 1.25 }, "0.1-second"],
			[{ duration: "4m" }, "0.1 to 180 seconds"],
			[{ voice: " " }, "voice cannot be empty"],
			[{ voiceId: "voice_a" }, "voiceId"],
			[{ genres: ["a", "b", "c", "d", "e", "f"] }, "genres"],
			[{ sections: [] }, "sections"],
			[{ sections: [{ description: "x", start: 1 }] }, "both start and end"],
			[{ sections: [{ description: "x", start: 2, end: 1 }] }, "end > start"],
			[{ transcript: [{ text: "Hi", from: 1 }] }, "from"],
			[{ transcriptMode: "description" }, "Omit transcriptMode"],
			[{ sampling: { guidance: guidance(10) } }, "need sampling.steps"],
			[{ sampling: { steps: 20, guidance: guidance(10, 10) } }, "increasing until"],
			[{ sampling: { steps: 20, guidance: guidance(10, 15) } }, "must end at sampling.steps (20)"],
			[{ sampling: { steps: 20, transcript: [] } }, "must end at sampling.steps (20)"],
		];
		for (const [options, message] of badOptions) {
			await expect(gen({ outputPath: "a.wav", ...options })).rejects.toThrow(message);
		}
		const badClips: [string, string][] = [
			["existing-dir.wav", "is not a file"],
			["missing.wav", "not found"],
			["notes.wav", "Not a WAVE file"],
			["other.wav", "Only an unmodified WAV"],
			["louder.wav", "Only an unmodified WAV"],
			["trimmed.wav", "Only an unmodified WAV"],
		];
		for (const [audio, message] of badClips) {
			await expect(extend(audio, { outputPath: "a.wav" })).rejects.toThrow(message);
		}
		await expect(extend("hum.wav", { voice: "voice_a" })).rejects.toThrow("keeps the voice of its clip");
		expect(calls).toHaveLength(0);
	});

	test("takes snake_case options and None from Python", async () => {
		await call("sound.gen", ["hum"], {
			duration: "2s",
			output_path: "hum.wav",
			transcript: [{ text: "Hi", start: 0, end: 1 }],
			transcript_mode: "description",
			retry_id: taskId(7),
			voice: null,
		});
		expect(calls[0]).toMatchObject({
			name: "sound.generate_audio",
			args: { seconds: 2, transcript_mode: "description", retry_task_id: taskId(7) },
		});
		expect(await samplesOf("hum.wav")).toHaveLength(FRAMES);
	});

	test("gives clips saved to the same folder separate files", async () => {
		await Promise.all([gen({ outputPath: "takes/" }), gen({ outputPath: "takes/" })]);
		expect(await fs.readdir(inCwd("takes"))).toHaveLength(2);
	});

	test("matches whole words in voice search and asks only the chosen source", async () => {
		const male = await call("sound.voices", ["male"]);
		expect(male.details).toMatchObject({
			files: [],
			voices: [{ id: "voice_b", description: "Calm male British narrator" }],
		});
		calls = [];
		const saved = await call("sound.voices", [{ source: "saved" }]);
		expect(saved.details).toMatchObject({ voices: [{ id: "voice_saved", saved: true }] });
		expect(calls).toHaveLength(1);
	});

	test("ranks voices by how many query words they match and drops the rest", async () => {
		const { text } = await call("sound.voices", ["calm, British"]);
		expect(text.split("\n").slice(1)).toEqual([
			"voice_b: Calm male British narrator",
			"voice_c: Calm sleepy whisper",
		]);
	});

	test.each(["hum.wav", "./hum.wav", undefined])(
		"fetch keeps its source even for an unrelated ID (outputPath: %s)",
		async outputPath => {
			await gen({ outputPath: "hum.wav" });
			const original = await fs.readFile(inCwd("hum.wav"));
			await Bun.write(inCwd("hum-2.wav"), "another take");
			const { text, details } = await fetchClip(taskId(8), { audio: "hum.wav", outputPath });
			expect(savedFile(details)).toBe(inCwd("hum-3.wav"));
			expect(text).toContain("hum-3.wav");
			expect(text).toContain("kept hum.wav");
			expect(await fs.readFile(inCwd("hum.wav"))).toEqual(original);
			expect(await Bun.file(inCwd("hum-2.wav")).text()).toBe("another take");
			const samples = await samplesOf("hum-3.wav");
			expect(samples[0]).toBeCloseTo(0.1, 3);
			expect(samples.at(-1)).toBeCloseTo(0.8, 3);
		},
	);

	test.skipIf(process.platform === "win32")("fetch preserves a symlink to the earlier clip", async () => {
		await gen({ outputPath: "hum.wav" });
		await fs.symlink("hum.wav", inCwd("alias.wav"));
		const { details } = await fetchClip(taskId(8), { audio: "hum.wav", outputPath: "alias.wav" });
		expect(savedFile(details)).not.toBe(inCwd("alias.wav"));
		expect(await fs.readlink(inCwd("alias.wav"))).toBe("hum.wav");
		expect(await samplesOf("hum.wav")).toHaveLength(FRAMES);
	});

	test("rejects corrupt voice previews before replacing a file", async () => {
		await Bun.write(inCwd("voice.wav"), "original");
		ctx.fetch = async () => Response.json({ result: { content: [{ type: "audio", data: "YmFk" }] } });
		await expect(call("sound.preview", ["voice_a", { outputPath: "voice.wav" }])).rejects.toThrow("WAVE");
		expect(await Bun.file(inCwd("voice.wav")).text()).toBe("original");
	});

	test.each(["gen", "extend"])("%s warns when the saved clip has no task ID", async action => {
		await gen({ outputPath: "hum.wav" });
		ctx.fetch = async (input, init) => {
			const response = await fetchImpl(input, init);
			if (!String(init?.body).includes('_audio"')) return response;
			const message = (await response.json()) as { result: { content: unknown[] } };
			message.result.content.pop();
			return Response.json(message);
		};
		const options = { outputPath: "new.wav" };
		const { text, details } = await (action === "gen" ? gen(options) : extend("hum.wav", options));
		expect(text).toMatch(/saved.*cannot be extended or fetched again/i);
		expect(details).not.toHaveProperty("jobId");
		expect(await samplesOf("new.wav")).toHaveLength(action === "gen" ? FRAMES : 2 * FRAMES);
	});

	test("a pending extension joins the earlier clip once, when fetched", async () => {
		await gen({ outputPath: "hum.wav" });
		const link = (extension: string, url: string) => ({
			type: "resource_link",
			name: `clip.${extension}`,
			uri: `sediment://${extension}`,
			_meta: { "openai/downloadUrl": url },
		});
		let pending = true;
		ctx.fetch = async (input, init) => {
			if (String(input).endsWith("ext.wav")) return new Response(stereoWav(0.5));
			const { name } = JSON.parse(String(init?.body)).params;
			const done = [
				link("wav", "https://files.example/ext.wav"),
				link("dat", "https://files.example/ext.dat"),
				{
					type: "text",
					text: "This WAV contains only the extension. Append it to the previous recording for full playback. Keep the matching continuation file to extend this clip.",
				},
				{ type: "text", text: "The ending was shortened." },
				{ type: "text", text: `Task ID: ${taskId(2)}` },
			];
			const working = [{ type: "text", text: `Still working.\nTask ID: ${taskId(2)}` }];
			const content = name === "sound.extend_audio" && pending ? working : done;
			return Response.json({ jsonrpc: "2.0", id: 1, result: { content } });
		};
		const waiting = await extend("hum.wav", { outputPath: "hum.wav" });
		expect(waiting.details).toMatchObject({ files: [], status: "running", jobId: taskId(2) });
		// Earlier clip is untouched while pending.
		expect(await samplesOf("hum.wav")).toHaveLength(FRAMES);

		pending = false;
		// The service says to append the file by hand; it is already joined, but its other notes still matter.
		const joined = await followAdvice(waiting.text);
		expect(joined.details).toMatchObject({ status: "succeeded", text: "The ending was shortened." });
		expect(savedFile(joined.details)).toBe(inCwd("hum-2.wav"));
		const pcm = await samplesOf("hum-2.wav");
		expect(pcm).toHaveLength(2 * FRAMES);
		expect(pcm[0]).toBeCloseTo(0.1, 3);
		expect(pcm.at(-1)).toBeCloseTo(0.5, 3);

		expect(await samplesOf("hum.wav")).toHaveLength(FRAMES);
		await expect(fetchClip(taskId(2), { audio: "hum-2.wav" })).rejects.toThrow("already ends with this clip");
	});

	test("never loses the clip an extension continues when its download failed", async () => {
		await gen({ outputPath: "hum.wav" });
		const before = await fs.readFile(inCwd("hum.wav"));
		ctx.fetch = async (input, init) =>
			String(input).startsWith("https://files.example/")
				? new Response("expired", { status: 410 })
				: fetchImpl(input, init);
		const failure = await failureOf(extend("hum.wav", { outputPath: "hum.wav" }));
		expect(failure).toContain("HTTP 410");
		expect(await fs.readFile(inCwd("hum.wav"))).toEqual(before);

		// A result handed to fetch carries only its ID, so nothing says that hum.wav holds the first part.
		ctx.fetch = fetchImpl;
		calls = [];
		const refusal = await failureOf(fetchClip({ jobId: taskId(3), files: [] }, { outputPath: "hum.wav" }));
		expect(refusal).toContain("already exists");
		expect(calls).toHaveLength(0);
		expect(await fs.readFile(inCwd("hum.wav"))).toEqual(before);

		for (const advice of [failure, refusal]) {
			const joined = await followAdvice(advice);
			expect(savedFile(joined.details)).not.toBe(inCwd("hum.wav"));
			expect(decodeWav(await fs.readFile(savedFile(joined.details))).pcm).toHaveLength(2 * FRAMES);
			expect(await fs.readFile(inCwd("hum.wav"))).toEqual(before);
		}
	});

	test("recovers a clip that was to replace a file without touching that file", async () => {
		await Bun.write(inCwd("old.wav"), "earlier");
		ctx.fetch = async (input, init) =>
			String(input).startsWith("https://files.example/")
				? new Response(stereoWav(0.3).slice(0, 100))
				: fetchImpl(input, init);
		const failure = await failureOf(gen({ outputPath: "old.wav" }));
		expect(failure).toContain("incomplete");
		ctx.fetch = fetchImpl;
		const { details } = await followAdvice(failure);
		const [file] = (details as { files: { path: string }[] }).files;
		expect(decodeWav(await fs.readFile(file!.path)).pcm).toHaveLength(FRAMES);
		expect(await Bun.file(inCwd("old.wav")).text()).toBe("earlier");
		await fs.rm(path.dirname(file!.path), { recursive: true });
	});

	test("says how to find out what happened when the answer to a paid request is lost", async () => {
		await gen({ outputPath: "hum.wav" });
		const loseReplyTo =
			(lost: string): FetchImpl =>
			async (input, init) => {
				if (String(init?.body).includes(lost)) throw new TypeError("The socket connection was closed unexpectedly");
				return fetchImpl(input, init);
			};
		ctx.fetch = loseReplyTo("sound.generate_audio");
		await expect(gen({ outputPath: "a.wav" })).rejects.toThrow("check media.sound.clips() before generating again");
		ctx.fetch = loseReplyTo("sound.extend_audio");
		await expect(extend("hum.wav", { outputPath: "hum.wav" })).rejects.toThrow(
			/check media\.sound\.clips\(\).*fetch\("<its ID>", \{"audio":"hum\.wav"\}\)/,
		);
		// Looking up the clip to extend comes before the paid request, so nothing can have been made.
		ctx.fetch = loseReplyTo("sound.get_audio_result");
		await expect(extend("hum.wav", { outputPath: "a.wav" })).rejects.toThrow(
			/could not be loaded .*Clips belong to the ChatGPT login that made them\.$/,
		);
	});

	test("keeps a file that was edited while its extension was made, and the extension too", async () => {
		await gen({ outputPath: "hum.wav" });
		if (process.platform !== "win32") await fs.chmod(inCwd("hum.wav"), 0o600);
		ctx.fetch = async (input, init) => {
			if (String(init?.body).includes("sound.extend_audio")) await Bun.write(inCwd("hum.wav"), "my edit");
			return fetchImpl(input, init);
		};
		const { text, details } = await extend("hum.wav", { outputPath: "hum.wav" });
		expect(await Bun.file(inCwd("hum.wav")).text()).toBe("my edit");
		expect(savedFile(details)).toBe(inCwd("hum-2.wav"));
		expect(await samplesOf("hum-2.wav")).toHaveLength(2 * FRAMES);
		expect(text).toContain("hum.wav changed");
		// The copy is as private as the file it was meant to replace.
		if (process.platform !== "win32") expect((await fs.stat(inCwd("hum-2.wav"))).mode & 0o777).toBe(0o600);
	});

	test.each<[string, string[], () => Promise<{ details?: unknown }>[]]>([
		[
			"extensions of one file onto itself",
			["hum-2.wav", "hum.wav"],
			() => [extend("hum.wav", { outputPath: "hum.wav" }), extend("hum.wav", { outputPath: "hum.wav" })],
		],
		[
			"fetches to one new path",
			["hum.wav", "x-2.wav", "x.wav"],
			() => [fetchClip(taskId(2), { outputPath: "x.wav" }), fetchClip(taskId(3), { outputPath: "x.wav" })],
		],
		[
			"clips named without an extension",
			["hum.wav", "take-2.wav", "take.wav"],
			() => [gen({ outputPath: "take" }), gen({ outputPath: "take" })],
		],
	])("keeps both of two parallel %s", async (_what, files, start) => {
		await gen({ outputPath: "hum.wav" });
		const saved = (await Promise.all(start())).map(({ details }) => savedFile(details));
		expect(new Set(saved).size).toBe(2);
		expect((await fs.readdir(cwd)).sort()).toEqual(files);
		// Every answer names the file that really holds its own clip.
		const endings = await Promise.all(saved.map(async file => decodeWav(await fs.readFile(file)).pcm.at(-1)));
		expect(new Set(endings).size).toBe(2);
	});

	test("refuses an extension past 180 seconds in all before the service is asked", async () => {
		const long = joinWav([{ channels: 1, sampleRate: 100, samples: new Uint8Array(170 * 100 * 2) }]).wav;
		ctx.fetch = async (input, init) =>
			String(input).endsWith("clip-1.wav") ? new Response(long) : fetchImpl(input, init);
		await gen({ outputPath: "long.wav" });
		calls = [];
		await expect(call("sound.extend", ["long.wav", "more"])).rejects.toThrow("at most 10.0 s");
		expect(calls).toHaveLength(0);
		await call("sound.extend", ["long.wav", "more", { after: 10 }]).catch(() => {});
		expect(calls.map(({ name }) => name)).toContain("sound.extend_audio");
	});

	test("asks to repeat a fetch whose answer is lost, since it generates nothing", async () => {
		ctx.fetch = async () => {
			throw new TypeError("The socket connection was closed unexpectedly");
		};
		const failure = await failureOf(fetchClip(taskId(4), { outputPath: "rain.wav" }));
		expect(failure).not.toContain("generating");
		ctx.fetch = fetchImpl;
		await followAdvice(failure);
		expect(await samplesOf("rain.wav")).toHaveLength(FRAMES);
	});

	test.skipIf(process.platform === "win32")("extending in place keeps an owner-only file private", async () => {
		await gen({ outputPath: "hum.wav" });
		await fs.chmod(inCwd("hum.wav"), 0o600);
		await extend("hum.wav", { outputPath: "hum.wav" });
		expect((await fs.stat(inCwd("hum.wav"))).mode & 0o777).toBe(0o600);
	});

	test("an aborted write keeps the earlier file and leaves nothing behind", async () => {
		await Bun.write(inCwd("hum.wav"), "earlier");
		const write = writeBytesAtomically(inCwd("hum.wav"), stereoWav(0.1), 0o644, async () => {
			throw new Error("aborted");
		});
		await expect(write).rejects.toThrow("aborted");
		expect(await fs.readdir(cwd)).toEqual(["hum.wav"]);
		expect(await Bun.file(inCwd("hum.wav")).text()).toBe("earlier");
	});

	test("pages through past clips, whose entries fetch accepts", async () => {
		const newest = await call("sound.clips", []);
		expect(newest.details).toMatchObject({ clips: [{ jobId: taskId(1), prompt: "rain" }], nextCursor: "cursor-1" });
		const older = await call("sound.clips", [{ cursor: "cursor-1" }]);
		expect(older.details).not.toHaveProperty("nextCursor");
		const { clips } = older.details as { clips: { jobId: string; createdAt: string }[] };
		expect(clips[0]!.createdAt).toBe("older");
		await fetchClip(clips[0], { outputPath: "rain.wav" });
		expect(await samplesOf("rain.wav")).toHaveLength(FRAMES);
	});

	test("lets lookups through as reads and treats everything that writes a file as a write", () => {
		for (const [op, tier] of [
			["sound.voices", "read"],
			["sound.clips", "read"],
			["sound.preview", "write"],
			["sound.fetch", "write"],
			["sound.gen", "write"],
		] as const) {
			expect(resolveApproval(prelude, { op, args: [] }, "yolo")).toMatchObject({ tier, policy: "allow" });
		}
	});

	test("asks before touching a restricted folder outside the session's, however the path is given", async () => {
		await gen({ outputPath: "hum.wav" });
		const restricted = TempDir.createSync("@omp-media-sound-restricted-");
		try {
			await fs.copyFile(inCwd("hum.wav"), path.join(restricted.path(), "hum.wav"));
			ctx.settings = Settings.isolated({
				...SOUND_ON,
				"tools.approvalMode": "yolo",
				"tools.restrictedFolders": [restricted.path()],
			});
			calls = [];
			const inside = path.join(restricted.path(), "hum.wav");
			for (const blocked of [
				() => gen({ outputPath: inside }),
				() => call("sound.gen", ["hum"], { duration: 1, output_path: inside }),
				() => extend({ path: inside }, { outputPath: "long.wav" }),
			]) {
				await expect(blocked()).rejects.toThrow("requires approval");
			}
			expect(calls).toHaveLength(0);
			await gen({ outputPath: "allowed.wav" });
			expect(calls).toHaveLength(1);
		} finally {
			await restricted.remove();
		}
	});

	test.skipIf(process.platform === "win32")("asks before replacing a link inside a restricted folder", async () => {
		const restricted = TempDir.createSync("@omp-media-sound-restricted-");
		try {
			await Bun.write(inCwd("public.wav"), "earlier");
			const link = path.join(restricted.path(), "link.wav");
			await fs.symlink(inCwd("public.wav"), link);
			ctx.settings = Settings.isolated({
				...SOUND_ON,
				"tools.approvalMode": "yolo",
				"tools.restrictedFolders": [restricted.path()],
			});
			await expect(gen({ outputPath: link })).rejects.toThrow("requires approval");
			expect(calls).toHaveLength(0);
		} finally {
			await restricted.remove();
		}
	});

	test.each([
		["it is turned off", {}],
		["another provider's session is offline", { ...SOUND_ON, "models.offline": true }],
	])("neither offers Sound nor reaches the service when %s", async (_when, settings) => {
		kinds = ["audio"];
		expect(prelude.documentation).toContain("media.sound");
		// A function captured while Sound was on stays callable.
		ctx.settings = Settings.isolated(settings);
		await expect(gen({ outputPath: "a.wav" })).rejects.toThrow(/not (available|enabled)/);
		expect(calls).toHaveLength(0);
		expect([prelude.documentation, ...Object.values(prelude.topics ?? {})].join("\n")).not.toContain("media.sound");
	});

	test("is not offered without a ChatGPT login", async () => {
		ctx.modelRegistry = new ModelRegistry(createInMemoryAuthStorage());
		kinds = ["audio"];
		expect(prelude.documentation).not.toContain("media.sound");
	});

	test("leaves media.audio on its hosted models when both logins are there", async () => {
		kinds = ["audio"];
		await ctx.modelRegistry.authStorage.credentials.set("stencil", [{ type: "api_key", key: "sk-omp-test" }]);
		const paths: string[] = [];
		ctx.fetch = async input => {
			paths.push(new URL(String(input)).pathname);
			return Response.json({ error: { type: "not_found", message: "no such model" } }, { status: 404 });
		};
		await expect(call("audio.sfx", ["boom", { outputPath: "boom.mp3" }])).rejects.toThrow();
		expect(paths.length).toBeGreaterThan(0);
		expect(paths.filter(route => !route.startsWith("/v1/media/"))).toEqual([]);
	});
});
