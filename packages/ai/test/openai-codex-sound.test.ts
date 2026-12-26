import { afterEach, describe, expect, test, vi } from "bun:test";
import type { ApiKeyResolver, FetchImpl } from "@oh-my-pi/pi-ai";
import { createSoundClient, SoundApiError, SoundLostReplyError } from "@oh-my-pi/pi-ai/sound";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";

const TASK = `audiogen_${"a".repeat(32)}`;
const model = buildModel(seedModels("openai-codex").find(seed => seed.id === "sound")!);

function codexToken(account: string): string {
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: account } };
	return `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

const clipContent = [
	{
		type: "resource_link",
		name: "clip.wav",
		uri: "sediment://file_wav",
		mimeType: "audio/wav",
		_meta: { "openai/downloadUrl": "https://files.example/clip.wav?sig=1" },
	},
	{
		type: "resource_link",
		name: "clip.dat",
		uri: "sediment://file_dat",
		mimeType: "application/octet-stream",
		_meta: { "openai/downloadUrl": "https://files.example/clip.dat?sig=1" },
	},
	{ type: "text", text: `Task ID: ${TASK}` },
];

function reply(result: Record<string, unknown>): Response {
	return Response.json({ jsonrpc: "2.0", id: 1, result: { structuredContent: null, ...result } });
}

interface SoundCall {
	url: string;
	headers: Headers;
	name?: string;
	args?: Record<string, unknown>;
}

/** Client whose service calls are answered by `respond`; file downloads return the bytes 1, 2, 3. */
function connect(
	respond: (call: SoundCall) => Response,
	options: { model?: Model<Api>; apiKey?: string | ApiKeyResolver } = {},
) {
	const calls: SoundCall[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		const url = String(input);
		const call: SoundCall = { url, headers: new Headers(init?.headers) };
		calls.push(call);
		if (url.startsWith("https://files.example/")) return new Response(new Uint8Array([1, 2, 3]));
		const { params } = JSON.parse(String(init?.body));
		call.name = params.name;
		call.args = params.arguments;
		return respond(call);
	};
	const client = createSoundClient(options.model ?? model, {
		apiKey: options.apiKey ?? codexToken("acct-1"),
		fetch: fetchImpl,
	});
	return { calls, client };
}

describe("OpenAI Sound client", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("generates a clip and downloads it without sending the login to the file host", async () => {
		const { calls, client } = connect(() => reply({ content: clipContent }));
		const clip = await client.generate({
			description: "rain",
			seconds: 4,
			sections: [{ description: "steady rain" }, { description: "thunder", start: 1, end: 3 }],
		});
		expect(clip).toEqual({ taskId: TASK, audio: new Uint8Array([1, 2, 3]) });
		expect(calls[0]).toMatchObject({
			name: "sound.generate_audio",
			args: {
				caption: { description: "rain" },
				seconds: 4,
				sections: [
					{ description: "steady rain", throughout: true },
					{ description: "thunder", start: 1, end: 3 },
				],
			},
		});
		expect(calls[0]!.headers.get("chatgpt-account-id")).toBe("acct-1");
		expect(calls[1]!.headers.get("authorization")).toBeNull();
	});

	test("reads the reply from an event stream", async () => {
		const message = { jsonrpc: "2.0", id: 1, result: { content: clipContent } };
		const { client } = connect(
			() =>
				new Response(`event: message\ndata: ${JSON.stringify(message)}\n\n`, {
					headers: { "content-type": "text/event-stream; charset=utf-8" },
				}),
		);
		expect((await client.clip(TASK)).taskId).toBe(TASK);
	});

	test("continues a task from the state file the service keeps for it", async () => {
		const { calls, client } = connect(() => reply({ content: clipContent }));
		await client.generate({ description: "more rain", seconds: 2, continueTaskId: TASK });
		expect(calls[0]).toMatchObject({ name: "sound.get_audio_result", args: { task_id: TASK } });
		expect(calls[1]).toMatchObject({
			name: "sound.extend_audio",
			args: { source_state: { file_id: "file_dat", download_url: "https://files.example/clip.dat?sig=1" } },
		});
	});

	test("speech in a chosen voice goes to the endpoint that takes voices", async () => {
		const { calls, client } = connect(() => reply({ content: clipContent }));
		const transcript = [{ text: "Hello.", start: 0, end: 1 }];
		await client.generate({ description: "quiet room", seconds: 1, voiceId: "voice_1", transcript });
		expect(calls[0]).toMatchObject({ name: "sound.extend_audio", args: { voice_id: "voice_1", transcript } });
	});

	test("sends every tuning option in the service's own terms", async () => {
		const { calls, client } = connect(() => reply({ content: clipContent }));
		await client.generate({
			description: "crowd",
			seconds: 2,
			transcript: [{ text: "a murmuring crowd" }],
			transcriptMode: "description",
			sampling: {
				steps: 40,
				guidance: [
					{ until: 10, scale: 3 },
					{ until: 40, scale: 1 },
				],
				noise: 0,
				transcript: [{ until: 40, keep: true }],
			},
			retryTaskId: TASK,
		});
		expect(calls[0]!.args).toEqual({
			caption: { description: "crowd" },
			seconds: 2,
			transcript: [{ text: "a murmuring crowd", throughout: true }],
			transcript_mode: "description",
			sampling: {
				n_steps: 40,
				audio_guidance: [
					{ end_step: 10, scale: 3 },
					{ end_step: 40, scale: 1 },
				],
				s_churn: 0,
				cfg_keep_transcript_schedule: [{ end_step: 40, keep: true }],
			},
			retry_task_id: TASK,
		});
	});

	test("an unfinished task returns its ID and the service's note, without audio", async () => {
		const { client } = connect(() =>
			reply({ content: [{ type: "text", text: `Still working.\nTask ID: ${TASK}` }] }),
		);
		expect(await client.clip(TASK)).toEqual({ taskId: TASK, note: "Still working." });
	});

	test("surfaces the service's own reason for a refusal", async () => {
		const { client } = connect(() =>
			reply({ isError: true, content: [{ type: "text", text: "McpServerError: No audio request was sent." }] }),
		);
		await expect(client.generate({ description: "x", seconds: 1 })).rejects.toThrow(/^No audio request was sent\.$/);
	});

	test("a rejected login is refreshed; a 403 or 429 never rotates, which would block chat", async () => {
		for (const [status, expectedKeys] of [
			[401, 2],
			[403, 1],
			[429, 1],
		] as const) {
			let keys = 0;
			const { client } = connect(
				call =>
					call.headers.get("chatgpt-account-id") === "acct-1"
						? Response.json({ error: { message: "usage limit reached" } }, { status })
						: reply({ content: clipContent }),
				{ apiKey: async () => codexToken(`acct-${++keys}`) },
			);
			const clip = client.clip(TASK);
			if (status === 401) expect((await clip).taskId).toBe(TASK);
			else await expect(clip).rejects.toBeInstanceOf(SoundApiError);
			expect(keys).toBe(expectedKeys);
		}
	});

	test("an API key fails before any request, so it never reaches ChatGPT", async () => {
		const { calls, client } = connect(() => reply({ content: clipContent }), { apiKey: "sk-proxy" });
		await expect(client.clip(TASK)).rejects.toThrow("needs a ChatGPT login");
		expect(calls).toHaveLength(0);
	});

	test("a chat proxy configured for the provider is bypassed", async () => {
		const proxied = { ...model, baseUrl: "http://localhost:8787/v1" };
		const { calls, client } = connect(() => reply({ content: clipContent }), { model: proxied });
		await client.clip(TASK);
		expect(calls[0]!.url).toBe("https://chatgpt.com/backend-api/ps/mcp");
	});

	test("says that a saved voice has no preview when the service only rejects the arguments", async () => {
		const { client } = connect(() =>
			reply({ isError: true, content: [{ type: "text", text: "get_voice received invalid arguments." }] }),
		);
		await expect(client.previewVoice("voice_1")).rejects.toThrow("only catalog voices do");
	});
	test("does not mistake a rate limit on a preview for a missing preview", async () => {
		const { client } = connect(() =>
			reply({ isError: true, content: [{ type: "text", text: "Rate limit exceeded." }] }),
		);
		await expect(client.previewVoice("voice_1")).rejects.toThrow(/^Rate limit exceeded\.$/);
	});

	test("keeps the reply when trailing notifications, keepalives or null fields arrive in an event stream", async () => {
		const withNulls = {
			jsonrpc: "2.0",
			id: 1,
			result: {
				content: [
					{ ...clipContent[0], mimeType: null },
					{ type: "text", text: `Task ID: ${TASK}  \r`, _meta: null },
				],
				isError: null,
				structuredContent: null,
			},
			error: null,
		};
		const notice = { jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } };
		const stream = [
			"event: ping\ndata: keepalive\n\n",
			`event: message\ndata: ${JSON.stringify(withNulls)}\n\n`,
			`event: message\ndata: ${JSON.stringify(notice)}\n\n`,
		].join("");
		const { client } = connect(
			() => new Response(stream, { headers: { "content-type": "Text/Event-Stream; charset=utf-8" } }),
		);
		expect(await client.clip(TASK)).toEqual({ taskId: TASK, audio: new Uint8Array([1, 2, 3]) });
	});

	test("keeps the task ID when the download itself throws a network error", async () => {
		const fetchImpl: FetchImpl = async input => {
			if (String(input).startsWith("https://files.example/")) throw new TypeError("fetch failed: ECONNRESET");
			return reply({ content: clipContent });
		};
		const client = createSoundClient(model, { apiKey: codexToken("acct-1"), fetch: fetchImpl });
		const generated = client.generate({ description: "rain", seconds: 1 });
		await expect(generated).rejects.toMatchObject({ name: "SoundDownloadError", taskId: TASK });
	});

	test("takes the reply to its own request and stops listening, even if the stream stays open", async () => {
		const event = (message: object) =>
			new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: "2.0", ...message })}\n\n`);
		const { promise: closed, resolve: close } = Promise.withResolvers<void>();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(event({ id: 1, method: "ping" }));
				controller.enqueue(event({ id: 7, result: { content: [] } }));
				controller.enqueue(event({ id: 1, result: { content: clipContent } }));
			},
			cancel: () => close(),
		});
		const { client } = connect(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
		expect((await client.clip(TASK)).audio).toHaveLength(3);
		await closed;
	});

	test("reports a lost answer as such, since the service may have acted on the request", async () => {
		const lost: (() => Response)[] = [
			() => {
				throw new TypeError("The socket connection was closed unexpectedly");
			},
			() => new Response("Bad Gateway", { status: 502 }),
			() => new Response("<html></html>"),
			() => new Response("data: keepalive\n\n", { headers: { "content-type": "text/event-stream" } }),
		];
		for (const respond of lost) {
			const { client } = connect(respond);
			await expect(client.generate({ description: "rain", seconds: 1 })).rejects.toBeInstanceOf(SoundLostReplyError);
		}
	});

	test("a fetched clip keeps the ID it was asked for when the service leaves it out", async () => {
		const { client } = connect(() => reply({ content: clipContent.slice(0, 2) }));
		expect((await client.clip(TASK)).taskId).toBe(TASK);
	});

	test("a download has its own deadline, however long the generation took", async () => {
		const deadlines: AbortController[] = [];
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const controller = new AbortController();
			deadlines.push(controller);
			return controller.signal;
		});
		const fetchImpl: FetchImpl = async (input, init) => {
			if (!String(input).startsWith("https://files.example/")) return reply({ content: clipContent });
			for (const earlier of deadlines.slice(0, -1)) earlier.abort();
			init?.signal?.throwIfAborted();
			return new Response(new Uint8Array([1, 2, 3]));
		};
		const client = createSoundClient(model, { apiKey: codexToken("acct-1"), fetch: fetchImpl });
		expect((await client.generate({ description: "rain", seconds: 1 })).audio).toHaveLength(3);
		expect(deadlines.length).toBeGreaterThan(1);
	});

	test("stops reading a download larger than any clip the service makes", async () => {
		let megabytes = 0;
		const fetchImpl: FetchImpl = async input => {
			if (!String(input).startsWith("https://files.example/")) return reply({ content: clipContent });
			return new Response(
				new ReadableStream<Uint8Array>({
					pull(controller) {
						megabytes += 1;
						controller.enqueue(new Uint8Array(1024 * 1024));
					},
				}),
			);
		};
		const client = createSoundClient(model, { apiKey: codexToken("acct-1"), fetch: fetchImpl });
		await expect(client.clip(TASK)).rejects.toThrow("larger than any clip");
		expect(megabytes).toBeLessThan(40);
	});

	test("summarizes an HTML error page instead of dumping it into the message", async () => {
		const html = `<html><head><title>Access denied</title></head><body>${"x".repeat(2000)}</body></html>`;
		const { client } = connect(() => new Response(html, { status: 403, headers: { "content-type": "text/html" } }));
		try {
			await client.clip(TASK);
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(SoundApiError);
			expect((error as Error).message).toContain("Access denied");
			expect((error as Error).message.length).toBeLessThan(200);
		}
	});

	test("stops paging saved voices if the server repeats a cursor", async () => {
		let pages = 0;
		const { client } = connect(({ args }) => {
			if (args?.source === "voicecaster") return reply({ content: [], structuredContent: { voices: [] } });
			pages += 1;
			return reply({
				content: [],
				structuredContent: {
					voices: [{ voice_id: `v${pages}`, description: "d" }],
					next_after: "voice_loop",
				},
			});
		});
		expect((await client.voices()).map(voice => voice.id)).toEqual(["v1", "v2"]);
	});

	test("lists every page of saved voices before the shared catalog", async () => {
		const { client } = connect(({ args }) => {
			const page = (id: string, next: string | null) =>
				reply({
					content: [],
					structuredContent: { voices: [{ voice_id: id, description: id }], next_after: next },
				});
			if (args?.source === "voicecaster") return page("catalog", null);
			return args?.after ? page("saved-2", null) : page("saved-1", "voice_saved-1");
		});
		expect(await client.voices()).toEqual([
			{ id: "saved-1", description: "saved-1", saved: true },
			{ id: "saved-2", description: "saved-2", saved: true },
			{ id: "catalog", description: "catalog" },
		]);
	});
});
