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
const OPENAI_ASTRA = getBundledModel("openai", "gpt-6.3-astra");
const { byteBudget, bytesPerSecond } = resolveDecodedAudioBudget(CODEX_ASTRA)!;
const BUDGET_SECONDS = byteBudget / bytesPerSecond;

function readResult(
	name: string,
	durationSeconds: number | undefined,
	extra?: Partial<AudioContent>,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `call_${name}`,
		toolName: "read",
		content: [
			{ type: "text", text: `runtime/${name}.wav` },
			{
				type: "audio",
				data: Buffer.from(`audio:${name}`).toString("base64"),
				mimeType: "audio/wav",
				...(durationSeconds !== undefined ? { durationSeconds } : {}),
				sourcePath: `runtime/${name}.wav`,
				...extra,
			},
		],
		isError: false,
		timestamp: 0,
	};
}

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

function texts(context: Context): string[] {
	return context.messages.map(message =>
		Array.isArray(message.content)
			? message.content.map(block => (block.type === "text" ? block.text : `<${block.type}>`)).join("|")
			: message.content,
	);
}

/** PCM16 mono WAV with a leading `LIST` chunk; `streamed` writes dataSize = 0. */
function wavBase64(seconds: number, sampleRate = 100, streamed = false): string {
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

function m4aUrl(seconds: number | "open-v1"): string {
	const header = Buffer.alloc(32 + 8 + 120);
	header.writeUInt32BE(32, 0);
	header.write("ftypM4A ", 4, "latin1");
	header.writeUInt32BE(128, 32);
	header.write("moov", 36, "latin1");
	header.writeUInt32BE(120, 40);
	header.write("mvhd", 44, "latin1");
	if (seconds === "open-v1") {
		header[48] = 1;
		header.writeUInt32BE(1000, 68);
		header.writeBigUInt64BE(0xffffffffffffffffn, 72);
	} else {
		header.writeUInt32BE(1000, 60);
		header.writeUInt32BE(seconds * 1000, 64);
	}
	return `data:audio/mp4;base64,${header.toString("base64")}`;
}

describe("clampProviderContextAudio", () => {
	it("drops oldest recordings in cache-stable steps and keeps the newest", () => {
		const messages = reads(...Array(113).fill(12.35));
		const first = clampProviderContextAudio({ messages }, CODEX_ASTRA);

		expect(keptSeconds(first)).toBeLessThanOrEqual(BUDGET_SECONDS);
		const sent = texts(first);
		expect(sent[0]).toBe("runtime/c0.wav|[audio omitted: provider audio limit; 12s; source: runtime/c0.wav]");
		expect(sent.at(-1)).toBe("runtime/c112.wav|<audio>");
		const dropped = sent.map(text => text.includes("audio omitted"));
		expect(dropped.lastIndexOf(true)).toBeLessThan(dropped.indexOf(false));

		// Next clip within the same eviction step preserves the emitted prefix verbatim.
		const next = clampProviderContextAudio({ messages: [...messages, readResult("c113", 12.35)] }, CODEX_ASTRA);
		expect(next.messages.slice(0, first.messages.length)).toEqual(first.messages);
	});

	it("keeps a long recording that fits rather than dropping it to round out a step", () => {
		expect(texts(clampProviderContextAudio({ messages: reads(600, 600, 600) }, CODEX_ASTRA))).toEqual([
			"runtime/c0.wav|[audio omitted: provider audio limit; 600s; source: runtime/c0.wav]",
			"runtime/c1.wav|<audio>",
			"runtime/c2.wav|<audio>",
		]);
	});

	it("charges unprobed compressed audio the max duration without marking it oversize", () => {
		const unprobed = (name: string) =>
			readResult(name, undefined, { mimeType: "audio/mpeg", data: Buffer.alloc(64).toString("base64") });

		expect(texts(clampProviderContextAudio({ messages: [unprobed("take")] }, CODEX_ASTRA))).toEqual([
			"runtime/take.wav|<audio>",
		]);
		expect(texts(clampProviderContextAudio({ messages: [unprobed("a"), unprobed("b")] }, CODEX_ASTRA))).toEqual([
			"runtime/a.wav|[audio omitted: provider audio limit; source: runtime/a.wav]",
			"runtime/b.wav|<audio>",
		]);
	});

	it("reads unprobed WAV duration from fmt past leading chunks and missing data size", () => {
		const wav = (name: string, streamed: boolean) =>
			readResult(name, undefined, { data: wavBase64(700, 100, streamed) });

		expect(texts(clampProviderContextAudio({ messages: [wav("a", true), wav("b", false)] }, CODEX_ASTRA))).toEqual([
			"runtime/a.wav|[audio omitted: provider audio limit; 700s; source: runtime/a.wav]",
			"runtime/b.wav|<audio>",
		]);
	});

	it("drops an oversize recording wherever it sits while keeping the rest", () => {
		// The first is over the 20 minutes one recording may have, the second over the request's total too.
		for (const seconds of [1250, BUDGET_SECONDS + 60]) {
			const context: Context = {
				messages: [readResult("short", 30), readResult("huge", seconds), readResult("newest", 30)],
			};

			expect(texts(clampProviderContextAudio(context, CODEX_ASTRA))).toEqual([
				"runtime/short.wav|<audio>",
				`runtime/huge.wav|[audio omitted: recording exceeds the provider audio limit; ${Math.round(seconds)}s; source: runtime/huge.wav]`,
				"runtime/newest.wav|<audio>",
			]);
		}
	});

	it("evicts audio from replayed native Responses history", async () => {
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
							{ type: "input_audio", audio_url: `data:audio/wav;base64,${wavBase64(1000)}` },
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
		const videoResult = (id: string, audioUrl: string, withFrames: boolean): ToolResultMessage => ({
			role: "toolResult",
			toolCallId: id,
			toolName: "video_read",
			content: [{ type: "text", text: "read" }],
			isError: false,
			timestamp: 0,
			providerMetadata: {
				type: "video_read",
				execution: "client",
				output: { ...(withFrames ? { frames } : {}), audio: { start_seconds: 0, audio_url: audioUrl } },
			},
		});
		const outputs = (context: Context) =>
			context.messages.flatMap(message =>
				message.role === "toolResult" && message.providerMetadata?.type === "video_read"
					? [message.providerMetadata.output as VideoReadMediaWireOutput | string]
					: [],
			);

		it("evicts soundtracks while keeping frames + trailing note, and skips models without native video_read", () => {
			const wav = `data:audio/wav;base64,${wavBase64(700)}`;
			const session = (): Message[] => [
				videoCall("v1", 800),
				videoResult("v1", wav, true),
				videoCall("v2", 800),
				videoResult("v2", wav, false),
				readResult("newest", 700),
			];

			const clamped = clampProviderContextAudio({ messages: session() }, OPENAI_ASTRA);
			expect(outputs(clamped)).toEqual([
				{ frames },
				"[audio omitted: provider audio limit; 700s; source: video talk 0s–800s]",
			]);

			const input = buildResponsesInput({
				model: OPENAI_ASTRA,
				context: clamped,
				strictResponsesPairing: true,
				supportsImageDetailOriginal: false,
			});
			const readIdx = input.findIndex(item => "call_id" in item && item.type === "video_read_call_output");
			expect(input[readIdx]).toMatchObject({ output: { frames } });
			expect(input[readIdx + 1]).toMatchObject({
				role: "user",
				content: [
					{ type: "input_text", text: "[audio omitted: provider audio limit; 700s; source: video talk 0s–800s]" },
				],
			});

			// Codex lacks native video_read: soundtracks are ignored by the budget.
			const [first, second] = outputs(clampProviderContextAudio({ messages: session() }, CODEX_ASTRA));
			expect(typeof first === "object" && first.audio).toBeTruthy();
			expect(typeof second === "object" && second.audio).toBeTruthy();
		});

		it("places evicted replay soundtrack notes after parallel call outputs, not between them", () => {
			const replay: UserMessage = {
				role: "user",
				content: "summary",
				providerPayload: {
					type: "openaiResponsesHistory",
					provider: OPENAI_ASTRA.provider,
					items: [
						{ type: "video_read_call", call_id: "c1", video_id: "talk", end_seconds: 800 },
						{ type: "function_call", call_id: "c2", name: "read", arguments: "{}" },
						{
							type: "video_read_call_output",
							call_id: "c1",
							output: {
								frames,
								audio: { start_seconds: 0, audio_url: `data:audio/wav;base64,${wavBase64(1000)}` },
							},
						},
						{ type: "function_call_output", call_id: "c2", output: "ok" },
						{ type: "compaction", encrypted_content: "enc" },
					],
				},
				timestamp: 0,
			};

			const clamped = clampProviderContextAudio({ messages: [replay, readResult("newest", 400)] }, OPENAI_ASTRA);
			const input = buildResponsesInput({
				model: OPENAI_ASTRA,
				context: clamped,
				strictResponsesPairing: true,
				supportsImageDetailOriginal: false,
				nativeHistory: { replay: true, filterReasoning: false },
			});

			expect(input.slice(0, 6).map(item => ("type" in item ? item.type : undefined))).toEqual([
				"video_read_call",
				"function_call",
				"video_read_call_output",
				"function_call_output",
				"message",
				"compaction",
			]);
			expect(input[4]).toMatchObject({
				role: "user",
				content: [
					{ type: "input_text", text: "[audio omitted: provider audio limit; 1000s; source: video talk 0s–800s]" },
				],
			});
		});

		it("sizes compressed M4A soundtracks from mvhd and treats missing/open duration as estimated", () => {
			const inBudget: Context = { messages: [videoCall("v1", 1800), videoResult("v1", m4aUrl(1000), true)] };
			expect(clampProviderContextAudio(inBudget, OPENAI_ASTRA)).toBe(inBudget);

			const oversize: Context = { messages: [videoCall("v1", 1800), videoResult("v1", m4aUrl(1800), true)] };
			expect(outputs(clampProviderContextAudio(oversize, OPENAI_ASTRA))).toEqual([{ frames }]);

			for (const url of ["data:audio/mp4;base64,AAAAIGZ0eXBNNEEg", m4aUrl("open-v1")]) {
				const alone: Context = { messages: [videoCall("v1", 1800), videoResult("v1", url, true)] };
				expect(clampProviderContextAudio(alone, OPENAI_ASTRA)).toBe(alone);
				const older: Context = { messages: [...alone.messages, readResult("newest", 60)] };
				expect(outputs(clampProviderContextAudio(older, OPENAI_ASTRA))).toEqual([{ frames }]);
			}
		});
	});
});
