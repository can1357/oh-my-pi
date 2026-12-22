import { describe, expect, it } from "bun:test";
import type {
	AssistantMessage,
	AudioContent,
	Context,
	Message,
	Model,
	ToolResultMessage,
	UserMessage,
	VideoReadMediaWireOutput,
} from "@oh-my-pi/pi-ai";
import { emptyUsage } from "@oh-my-pi/pi-ai/images/shared";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { resolveDecodedAudioBudget } from "@oh-my-pi/pi-catalog/compat/request-size";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { clampProviderContextAudio } from "@oh-my-pi/pi-coding-agent/session/provider-audio-budget";

const CODEX_ASTRA = getBundledModel("openai-codex", "gpt-6.3-astra");
/** The first-party API, where `video_read` sends native soundtracks. */
const OPENAI_ASTRA = getBundledModel("openai", "gpt-6.3-astra");
const { byteBudget, bytesPerSecond } = resolveDecodedAudioBudget(CODEX_ASTRA)!;
/** Seconds of audio the budget holds. */
const BUDGET_SECONDS = byteBudget / bytesPerSecond;

function clip(name: string, durationSeconds: number | undefined, extra?: Partial<AudioContent>): AudioContent {
	return {
		type: "audio",
		data: Buffer.from(`audio:${name}`).toString("base64"),
		mimeType: "audio/wav",
		...(durationSeconds !== undefined ? { durationSeconds } : {}),
		sourcePath: `runtime/${name}.wav`,
		...extra,
	};
}

function readResult(
	name: string,
	durationSeconds: number | undefined,
	extra?: Partial<AudioContent>,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call_${name}`,
		toolName: "read",
		content: [{ type: "text", text: `runtime/${name}.wav` }, clip(name, durationSeconds, extra)],
		isError: false,
		timestamp: 0,
	};
}

/** Reads of the given lengths, named c0, c1, … oldest first. */
function reads(...seconds: number[]): Message[] {
	return seconds.map((length, i) => readResult(`c${i}`, length));
}

function keptSeconds(context: Context): number {
	let seconds = 0;
	for (const message of context.messages) {
		if (message.role === "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) if (block.type === "audio") seconds += block.durationSeconds ?? 0;
	}
	return seconds;
}

/** Each message's text, with an audio block shown as `<audio>`. */
function texts(context: Context): string[] {
	return context.messages.map(message =>
		Array.isArray(message.content)
			? message.content.map(block => (block.type === "text" ? block.text : `<${block.type}>`)).join("|")
			: message.content,
	);
}

/**
 * A canonical-but-for-a-leading-`LIST` PCM16 mono WAV of `seconds` at `sampleRate`, as base64; `streamed` declares no
 * data size, as an unfinalised recording does.
 */
function wavBase64(seconds: number, sampleRate: number, streamed = false): string {
	const list = Buffer.alloc(8 + 26);
	list.write("LIST", 0, "latin1");
	list.writeUInt32LE(26, 4);
	const fmt = Buffer.alloc(8 + 16);
	fmt.write("fmt ", 0, "latin1");
	fmt.writeUInt32LE(16, 4);
	fmt.writeUInt16LE(1, 8);
	fmt.writeUInt16LE(1, 10);
	fmt.writeUInt32LE(sampleRate, 12);
	fmt.writeUInt32LE(sampleRate * 2, 16);
	fmt.writeUInt16LE(2, 20);
	fmt.writeUInt16LE(16, 22);
	const dataSize = seconds * sampleRate * 2;
	const data = Buffer.alloc(8);
	data.write("data", 0, "latin1");
	data.writeUInt32LE(streamed ? 0 : dataSize, 4);
	const riff = Buffer.alloc(12);
	riff.write("RIFF", 0, "latin1");
	riff.writeUInt32LE(4 + list.length + fmt.length + data.length + dataSize, 4);
	riff.write("WAVE", 8, "latin1");
	return Buffer.concat([riff, list, fmt, data, Buffer.alloc(dataSize)]).toString("base64");
}

describe("clampProviderContextAudio", () => {
	it("unblocks a session past the limit by dropping the oldest recordings, keeping the newest", () => {
		// The stuck session: 113 reads of ~12.35 s, 1,396 s against a 1,398 s (64 MiB) provider limit.
		const clamped = clampProviderContextAudio({ messages: reads(...Array(113).fill(12.35)) }, CODEX_ASTRA);

		expect(keptSeconds(clamped)).toBeLessThanOrEqual(BUDGET_SECONDS);
		const sent = texts(clamped);
		expect(sent[0]).toBe("runtime/c0.wav|[audio omitted: provider audio limit; 12s; source: runtime/c0.wav]");
		expect(sent.at(-1)).toBe("runtime/c112.wav|<audio>");
		// Oldest first: no kept recording is older than a dropped one.
		const dropped = sent.map(text => text.includes("audio omitted"));
		expect(dropped.lastIndexOf(true)).toBeLessThan(dropped.indexOf(false));
	});

	it("keeps sending the same notes until the next eviction step, so requests extend the cached prefix", () => {
		const messages = reads(...Array(113).fill(12.35));
		const first = clampProviderContextAudio({ messages }, CODEX_ASTRA);

		const next = clampProviderContextAudio({ messages: [...messages, readResult("c113", 12.35)] }, CODEX_ASTRA);

		expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
	});

	it("keeps a long recording that fits rather than dropping it to round out a step", () => {
		// Three 10-minute takes: dropping the first fits two; the step must not take the second too.
		expect(texts(clampProviderContextAudio({ messages: reads(600, 600, 600) }, CODEX_ASTRA))).toEqual([
			"runtime/c0.wav|[audio omitted: provider audio limit; 600s; source: runtime/c0.wav]",
			"runtime/c1.wav|<audio>",
			"runtime/c2.wav|<audio>",
		]);
		// A recording that lost newest-protection keeps its place while it still fits.
		expect(texts(clampProviderContextAudio({ messages: reads(200, 1200, 1) }, CODEX_ASTRA))).toEqual([
			"runtime/c0.wav|[audio omitted: provider audio limit; 200s; source: runtime/c0.wav]",
			"runtime/c1.wav|<audio>",
			"runtime/c2.wav|<audio>",
		]);
	});

	it("charges a recording by its decoded length, not its compressed payload", () => {
		// 2 × 700 s of MP3: a few MB on the wire, 1,400 s decoded, over the budget.
		const mp3 = { mimeType: "audio/mpeg" };
		const context: Context = { messages: [readResult("a", 700, mp3), readResult("b", 700, mp3)] };

		expect(texts(clampProviderContextAudio(context, CODEX_ASTRA))).toEqual([
			"runtime/a.wav|[audio omitted: provider audio limit; 700s; source: runtime/a.wav]",
			"runtime/b.wav|<audio>",
		]);
	});

	it("charges an unprobed compressed recording the longest one read accepts, whatever its size", () => {
		// No ffprobe: an MP3's size says nothing about its length. Two small 12-minute 16 kbps takes decode to 1,440 s.
		const unprobed = (name: string) =>
			readResult(name, undefined, { mimeType: "audio/mpeg", data: Buffer.alloc(1_440_000).toString("base64") });

		expect(texts(clampProviderContextAudio({ messages: [unprobed("take")] }, CODEX_ASTRA))).toEqual([
			"runtime/take.wav|<audio>",
		]);
		expect(texts(clampProviderContextAudio({ messages: [unprobed("a"), unprobed("b")] }, CODEX_ASTRA))).toEqual([
			"runtime/a.wav|[audio omitted: provider audio limit; source: runtime/a.wav]",
			"runtime/b.wav|<audio>",
		]);
	});

	it("reads an unprobed WAV's length from its fmt chunk, past leading chunks and a missing data size", () => {
		// 8 kHz mono: 16,000 B/s on disk, but the decoder counts it at 24 kHz, so its size alone undercharges it 3×.
		const wav = (name: string, streamed: boolean) =>
			readResult(name, undefined, { data: wavBase64(700, 8000, streamed) });

		expect(texts(clampProviderContextAudio({ messages: [wav("a", true), wav("b", false)] }, CODEX_ASTRA))).toEqual([
			"runtime/a.wav|[audio omitted: provider audio limit; 700s; source: runtime/a.wav]",
			"runtime/b.wav|<audio>",
		]);
	});

	it("drops a recording too long to ever send, wherever it sits, and keeps the rest", () => {
		const context: Context = {
			messages: [readResult("short", 30), readResult("huge", BUDGET_SECONDS + 60), readResult("newest", 30)],
		};

		expect(texts(clampProviderContextAudio(context, CODEX_ASTRA))).toEqual([
			"runtime/short.wav|<audio>",
			"runtime/huge.wav|[audio omitted: recording exceeds the provider audio limit; 1371s; source: runtime/huge.wav]",
			"runtime/newest.wav|<audio>",
		]);
	});

	it("drops audio that replays from stored native history from the serialized request", async () => {
		// Replacement history from an older compaction replays in place of the summary's content.
		const summary: UserMessage = {
			role: "user",
			content: "summary",
			providerPayload: {
				type: "openaiResponsesHistory",
				provider: CODEX_ASTRA.provider,
				items: [
					{
						role: "user",
						content: [
							{ type: "input_text", text: "old take" },
							{ type: "input_audio", audio_url: `data:audio/wav;base64,${wavBase64(1000, 8000)}` },
						],
					},
					{ type: "compaction", encrypted_content: "enc" },
				],
			},
			timestamp: 0,
		};

		const context = clampProviderContextAudio({ messages: [summary, readResult("newest", 400)] }, CODEX_ASTRA);
		const { input } = await buildTransformedCodexRequestBody(
			CODEX_ASTRA as Model<"openai-codex-responses">,
			context,
			{},
		);

		expect(input?.[0]).toMatchObject({
			role: "user",
			content: [
				{ type: "input_text", text: "old take" },
				{ type: "input_text", text: "[audio omitted: provider audio limit; 1000s]" },
			],
		});
	});

	describe("video_read soundtracks", () => {
		const videoCall = (id: string, endSeconds: number): AssistantMessage => ({
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id,
					name: "video_read",
					arguments: {},
					providerMetadata: {
						type: "video_read",
						providerItemId: id,
						execution: "client",
						videoId: "talk",
						startSeconds: 0,
						endSeconds,
						modalities: ["frames", "audio"],
					},
				},
			],
			api: OPENAI_ASTRA.api,
			provider: OPENAI_ASTRA.provider,
			model: OPENAI_ASTRA.id,
			usage: emptyUsage(),
			stopReason: "toolUse",
			timestamp: 0,
		});
		const frames = [{ timestamp_seconds: 0, image_url: "data:image/jpeg;base64,AAAA" }];
		const videoResult = (id: string, seconds: number, withFrames: boolean): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "video_read",
			content: [{ type: "text", text: "read" }],
			isError: false,
			timestamp: 0,
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: {
					...(withFrames ? { frames } : {}),
					audio: { start_seconds: 0, audio_url: `data:audio/wav;base64,${wavBase64(seconds, 8000)}` },
				},
			},
		});
		const session = (): Message[] => [
			videoCall("v1", 800),
			videoResult("v1", 700, true),
			videoCall("v2", 800),
			videoResult("v2", 700, false),
			readResult("newest", 700),
		];
		const outputs = (context: Context) =>
			context.messages.flatMap(message =>
				message.role === "toolResult" && message.providerMetadata?.type === "video_read"
					? [message.providerMetadata.output as VideoReadMediaWireOutput | string]
					: [],
			);

		/** The start of an M4A as the read writes it: `ftyp`, then a movie header giving `seconds`. */
		const m4aUrl = (seconds: number) => {
			const header = Buffer.alloc(32 + 8 + 108);
			header.writeUInt32BE(32, 0);
			header.write("ftypM4A ", 4, "latin1");
			header.writeUInt32BE(116, 32);
			header.write("moov", 36, "latin1");
			header.writeUInt32BE(108, 40);
			header.write("mvhd", 44, "latin1");
			header.writeUInt32BE(1000, 60);
			header.writeUInt32BE(seconds * 1000, 64);
			return `data:audio/mp4;base64,${header.toString("base64")}`;
		};
		const m4aResult = (id: string, audioUrl: string): ToolResultMessage => ({
			...videoResult(id, 1, true),
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: { frames, audio: { start_seconds: 0, audio_url: audioUrl } },
			},
		});

		it("drops a soundtrack by its own length, keeping frames or naming the range a soundtrack-only read covered", () => {
			expect(outputs(clampProviderContextAudio({ messages: session() }, OPENAI_ASTRA))).toEqual([
				{ frames },
				"[audio omitted: provider audio limit; 700s; source: video talk 0s–800s]",
			]);
		});

		it("tells the model why a read's frames came without their soundtrack", () => {
			const input = buildResponsesInput({
				model: OPENAI_ASTRA,
				context: clampProviderContextAudio({ messages: session() }, OPENAI_ASTRA),
				strictResponsesPairing: true,
				supportsImageDetailOriginal: false,
			});
			const read = input.findIndex(item => "call_id" in item && item.type === "video_read_call_output");

			expect(input[read]).toMatchObject({ output: { frames } });
			expect(input[read + 1]).toMatchObject({
				role: "user",
				content: [
					{ type: "input_text", text: "[audio omitted: provider audio limit; 700s; source: video talk 0s–800s]" },
				],
			});
		});

		it("keeps a compressed soundtrack that ends with the video, however long a range was asked for", () => {
			const context: Context = { messages: [videoCall("v1", 1800), m4aResult("v1", m4aUrl(1000))] };
			expect(clampProviderContextAudio(context, OPENAI_ASTRA)).toBe(context);
		});

		it("drops a compressed soundtrack too long to ever send", () => {
			const context: Context = { messages: [videoCall("v1", 1800), m4aResult("v1", m4aUrl(1800))] };
			expect(outputs(clampProviderContextAudio(context, OPENAI_ASTRA))).toEqual([{ frames }]);
		});

		it("charges a soundtrack of unknown length its requested range without calling it too long to send", () => {
			const unknown = m4aResult("v1", "data:audio/mp4;base64,AAAAIGZ0eXBNNEEg");
			const alone: Context = { messages: [videoCall("v1", 1800), unknown] };
			expect(clampProviderContextAudio(alone, OPENAI_ASTRA)).toBe(alone);

			const older: Context = { messages: [...alone.messages, readResult("newest", 60)] };
			expect(outputs(clampProviderContextAudio(older, OPENAI_ASTRA))).toEqual([{ frames }]);
		});

		it("leaves soundtracks to the text summary on a model without native video reads", () => {
			const [first, second] = outputs(clampProviderContextAudio({ messages: session() }, CODEX_ASTRA));
			expect(typeof first === "object" && first.audio).toBeTruthy();
			expect(typeof second === "object" && second.audio).toBeTruthy();
		});
	});
});
