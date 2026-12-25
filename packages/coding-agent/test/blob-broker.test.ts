import { SentImages } from "@oh-my-pi/pi-coding-agent/session/sent-images";
import { afterAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, AssistantMessageEvent, Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { LocalBlobBackend } from "../src/blob-broker/broker";
import { contextHasImageUrls, supportsRemoteImageUrls } from "../src/blob-broker/context-images";
import type { ProviderFileManager } from "../src/blob-broker/provider-files";
import { ImageUrlService } from "../src/blob-broker/service";
import { type BlobPersistence, BlobRegistry } from "../src/blob-broker/store";
import { wrapStreamFnWithBlobUrlFallback } from "../src/blob-broker/stream-fallback";
import { createCommandUploader, extractUploadUrl, splitCommandTemplate } from "../src/blob-broker/uploaders";
import { BlobStore as SessionBlobStore } from "../src/session/blob-store";
import { writeFakeExecutable } from "./helpers/fake-executable";

const PNG_B64 = Buffer.from("blob-broker-test-bytes-1").toString("base64");
const DIRECT = { kind: "direct", options: {}, credentials: {}, bindHost: "127.0.0.1" } as const;
const PAYLOAD = { bytes: new Uint8Array(Buffer.from("payload")), mimeType: "image/png", extension: "png" };
const cleanups: Array<() => void> = [];
afterAll(() => {
	for (const cleanup of cleanups) cleanup();
});

function makeModel(api: string, provider: string): Model {
	return buildModel({
		id: "test-model",
		name: "Test Model",
		api,
		provider,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100_000,
		maxTokens: 8_192,
	});
}
const anthropicModel = makeModel("anthropic-messages", "anthropic");

function makeContext(): Context {
	return {
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "look" },
					{ type: "image", data: PNG_B64, mimeType: "image/png" },
				],
				timestamp: 0,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "screenshot",
				content: [{ type: "image", data: Buffer.from("other").toString("base64"), mimeType: "image/jpeg" }],
				isError: false,
				timestamp: 0,
			},
		],
	};
}

function imageAt(context: Context, message: number, block: number): ImageContent {
	const content = context.messages[message]?.content;
	const image = typeof content === "string" ? undefined : content?.[block];
	if (image?.type !== "image") throw new Error("expected an image block");
	return image;
}

function makeService(): ImageUrlService {
	const service = new ImageUrlService(process.cwd(), [DIRECT], { daemon: false });
	cleanups.push(() => service.stop());
	return service;
}

const serve = (registry: BlobRegistry, entryPath: string) =>
	registry.serve(new Request(`http://blob.local/${entryPath}`));

describe("LocalBlobBackend (serve mode)", () => {
	it("serves registered blobs over HTTP with stable per-content urls", async () => {
		const backend = new LocalBlobBackend(DIRECT);
		cleanups.push(() => backend.stop());
		const bytes = new Uint8Array(Buffer.from(PNG_B64, "base64"));

		const publication = (await backend.ensureBlob("key-1", "image/png", () => bytes))!;
		expect(publication).toMatchObject({ destination: "direct", bytes: bytes.byteLength });
		expect(publication.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\.png$/);
		// Same content key → same publication, resolved via lookup without re-materializing bytes.
		expect(
			await backend.ensureBlob("key-1", "image/png", () => {
				throw new Error("bytes must not be re-materialized on a key hit");
			}),
		).toEqual(publication);
		expect(await backend.ensureBlob("key-2", "image/jpeg", () => bytes)).not.toEqual(publication);

		const response = await fetch(publication.url, {
			headers: { "user-agent": "OpenAI File Downloader", "openai-internal-smokescreener": "responses-role" },
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toBe("image/png");
		expect(response.headers.get("cache-control")).toMatch(/^public, max-age=\d+$/);
		expect(Buffer.from(await response.arrayBuffer()).toString("base64")).toBe(PNG_B64);
		// OpenAI fetches every image twice; the second GET must serve identically.
		expect(Buffer.from(await (await fetch(publication.url)).arrayBuffer()).toString("base64")).toBe(PNG_B64);

		const head = await fetch(publication.url, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(head.headers.get("content-length")).toBe(String(bytes.byteLength));
		const base = publication.url.slice(0, publication.url.lastIndexOf("/"));
		expect((await fetch(`${base}/${"0".repeat(32)}.png`)).status).toBe(404);
		expect((await fetch(`${base}/anything`, { method: "POST" })).status).toBe(405);
	});
});

describe("LocalBlobBackend (upload mode)", () => {
	const images = ["first-image", "second-image"].map(text => ({
		text,
		key: new Bun.CryptoHasher("sha256").update(text).digest("hex"),
	}));

	async function publishAll(backend: LocalBlobBackend): Promise<Array<string | undefined>> {
		cleanups.push(() => backend.stop());
		const urls: Array<string | undefined> = [];
		for (const { key, text } of images) {
			urls.push((await backend.ensureBlob(key, "image/png", () => Buffer.from(text)))?.url);
		}
		return urls;
	}

	it("keeps same-type images apart in a shared folder", async () => {
		await using dir = TempDir.createSync("omp-blob-shared-folder-");
		const root = dir.path();
		const urls = await publishAll(
			new LocalBlobBackend({
				kind: "shared-folder",
				options: { root, publicBaseUrl: "https://static.test" },
				credentials: {},
				bindHost: "127.0.0.1",
			}),
		);
		expect(new Set(urls).size).toBe(images.length);
		for (const [index, { text }] of images.entries()) {
			const name = new URL(urls[index]!).pathname.slice(1);
			expect(await Bun.file(path.join(root, name)).text()).toBe(text);
		}
	});

	it("keeps same-type images apart in an object-storage bucket", async () => {
		const objects = new Map<string, string>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				objects.set(request.url, await request.text());
				return new Response(null, { status: 200 });
			},
		});
		cleanups.push(() => void server.stop(true));
		const urls = await publishAll(
			new LocalBlobBackend({
				kind: "minio",
				options: { bucket: "assets", endpoint: `http://127.0.0.1:${server.port}`, keyPrefix: "captures" },
				credentials: { accessKeyId: "test-id", secretAccessKey: "test-secret" },
				bindHost: "127.0.0.1",
			}),
		);
		expect(urls.map(url => objects.get(url!))).toEqual(images.map(({ text }) => text));
	});
});

describe("BlobRegistry lazy blobs", () => {
	it("registers lazily without rendering and lets re-registration swap the fetcher", async () => {
		const store = new BlobRegistry();
		let renders = 0;
		const entry = store.registerLazy("lazy-1", "image/png", async () => {
			renders++;
			return new Uint8Array(Buffer.from("0123456789"));
		});
		expect(entry.bytes).toBe(0);
		// Re-registration keeps the token (URL stability across restarts) but takes the newest fetcher.
		expect(store.registerLazy("lazy-1", "image/png", async () => null).path).toBe(entry.path);
		// The replacement reports the source gone (410); the original fetcher never ran.
		expect((await serve(store, entry.path)).status).toBe(410);
		expect(renders).toBe(0);
	});

	it("evicts resident bytes only, re-rendering lazy blobs on the next fetch", async () => {
		const store = new BlobRegistry({ maxBytes: 10 });
		let renders = 0;
		const bytes = new Uint8Array(Buffer.from("0123456789"));
		const lazy = store.registerLazy("lazy", "image/png", async () => {
			renders++;
			return bytes;
		});
		expect(await (await serve(store, lazy.path)).arrayBuffer()).toEqual(bytes.buffer as ArrayBuffer);
		await serve(store, lazy.path);
		expect(renders).toBe(1);
		// A new blob over budget evicts the lazy blob's bytes; the entry survives.
		await store.registerBytes("eager", "image/png", new Uint8Array(Buffer.from("0123456789")));
		expect((await serve(store, lazy.path)).status).toBe(200);
		expect(renders).toBe(2);
	});
});

describe("BlobRegistry persistence", () => {
	let persistSeq = 0;
	function makePersist(ttlMs: number): BlobPersistence {
		const dir = path.join(os.tmpdir(), `omp-blob-registry-${process.pid}-${persistSeq++}`);
		fs.mkdirSync(dir, { recursive: true });
		cleanups.push(() => void fs.promises.rm(dir, { recursive: true, force: true }));
		return { blobsDir: dir, indexPath: path.join(dir, "urls-index.json"), ttlMs };
	}

	it("keeps the same link across registry restarts, serving bytes from the blob store", async () => {
		const persist = makePersist(60_000);
		const bytes = new Uint8Array(Buffer.from("resume-stable-bytes"));
		const first = new BlobRegistry({ persist });
		const entry = await first.registerBytes("conv-image", "image/png", bytes);
		first.flush();

		// A fresh registry resolves the key to the same token without the bytes, serving them from disk.
		const second = new BlobRegistry({ persist });
		expect(second.lookup("conv-image")).toMatchObject({ path: entry.path, bytes: bytes.byteLength });
		const served = await serve(second, entry.path);
		expect(served.status).toBe(200);
		expect(new Uint8Array(await served.arrayBuffer())).toEqual(bytes);
	});

	it("expires links after the window, re-arming it on registration rather than fetch", async () => {
		let clock = 1_000_000;
		const registry = new BlobRegistry({ persist: makePersist(800), now: () => clock });
		const bytes = new Uint8Array(Buffer.from("short-lived"));
		const entry = await registry.registerBytes("image", "image/png", bytes);
		clock += 500;
		// A resumed conversation re-registers (lookup hit) → window re-armed.
		expect(registry.lookup("image")?.path).toBe(entry.path);
		clock += 500;
		expect((await serve(registry, entry.path)).status).toBe(200);
		// 900ms since the re-arm, 400ms since the fetch: fetching did not re-arm.
		clock += 400;
		expect((await serve(registry, entry.path)).status).toBe(410);
		expect(registry.lookup("image")).toBeNull();
		// A post-expiry re-registration is a fresh link.
		expect((await registry.registerBytes("image", "image/png", bytes)).path).not.toBe(entry.path);
	});

	it("serves images the session store already externalized without rewriting them", async () => {
		const persist = makePersist(60_000);
		const sessionStore = new SessionBlobStore(persist.blobsDir);
		const bytes = Buffer.from("already-externalized");
		const { hash } = await sessionStore.put(bytes);
		const registry = new BlobRegistry({ persist });
		const entry = await registry.registerBytes("session-image", "image/png", new Uint8Array(bytes));
		const served = await serve(registry, entry.path);
		expect(served.status).toBe(200);
		expect(Buffer.from(await served.arrayBuffer()).toString()).toBe("already-externalized");
		expect(await sessionStore.has(hash)).toBe(true);
	});

	it("keeps the flushed index when a background save that started earlier finishes later", async () => {
		const persist = makePersist(60_000);
		const write = vi.spyOn(Bun, "write");
		vi.useFakeTimers();
		try {
			const registry = new BlobRegistry({ persist });
			const bytes = new Uint8Array(Buffer.from("shared-index"));
			await registry.registerBytes("first-image", "image/png", bytes);
			// Start the debounced background save, then register again and flush before it lands.
			vi.advanceTimersByTime(1_000);
			await registry.registerBytes("second-image", "image/png", bytes);
			registry.flush();
			await Promise.allSettled(write.mock.results.map(result => result.value));
		} finally {
			vi.useRealTimers();
			write.mockRestore();
		}
		const reloaded = new BlobRegistry({ persist });
		expect(reloaded.lookup("first-image")).not.toBeNull();
		expect(reloaded.lookup("second-image")).not.toBeNull();
	});
});

describe("ImageUrlService", () => {
	it("decorates gated models, dedups by content, and leaves quarantined providers inline", async () => {
		const service = makeService();
		const context = makeContext();
		const decorated = await service.decorateContext(context, anthropicModel);
		const image = imageAt(decorated, 0, 1);
		expect(image.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
		expect(image.data).toBe(PNG_B64);
		expect(imageAt(decorated, 1, 0).url).toMatch(/\.jpg$/);
		// Same bytes on the next turn resolve to the same url.
		expect(imageAt(await service.decorateContext(makeContext(), anthropicModel), 0, 1).url).toBe(image.url);
		// Non-fetching API: untouched context, by reference.
		expect(await service.decorateContext(context, makeModel("ollama-chat", "ollama"))).toBe(context);
		service.quarantine("anthropic", "test");
		expect(await service.decorateContext(context, anthropicModel)).toBe(context);
	});

	describe("sent forms", () => {
		const FILE = { provider: "anthropic", id: "file_test" } as const;
		/** A service whose provider-file upload lands once `upload.landed` flips, attaching `FILE` to every image. */
		const uploadingService = () => {
			const upload = { landed: false };
			const providerFiles = {
				decorateContext: async (context: Context) =>
					upload.landed
						? {
								...context,
								messages: context.messages.map(message =>
									Array.isArray(message.content)
										? {
												...message,
												content: message.content.map(block =>
													block.type === "image" ? { ...block, providerFile: FILE } : block,
												),
											}
										: message,
								),
							}
						: context,
			} as unknown as ProviderFileManager;
			const service = new ImageUrlService(process.cwd(), [], { daemon: false, providerFiles });
			cleanups.push(() => service.stop());
			return { service, upload };
		};

		it("keeps an image sent inline inline for the rest of its epoch after its upload lands", async () => {
			let epoch = 0;
			const sent = new SentImages({ epoch: () => epoch });
			const { service, upload } = uploadingService();
			expect(
				imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).providerFile,
			).toBeUndefined();
			upload.landed = true;
			const sameEpoch = await service.decorateContext(makeContext(), anthropicModel, sent);
			expect(imageAt(sameEpoch, 0, 1)).toEqual({ type: "image", data: PNG_B64, mimeType: "image/png" });
			expect(imageAt(sameEpoch, 1, 0).providerFile).toBeUndefined();
			// A forced event moves the epoch: the new form goes out and holds from then on.
			epoch = 1;
			expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).providerFile).toEqual(
				FILE,
			);
			expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).providerFile).toEqual(
				FILE,
			);
		});

		it("sends references instead of inline images the byte budget would drop", async () => {
			const sent = new SentImages({ epoch: () => 0 });
			const { service, upload } = uploadingService();
			// The official Anthropic endpoint takes 120 MB of inline images per request.
			const official = buildModel({ ...anthropicModel, baseUrl: "https://api.anthropic.com", compat: undefined });
			const big = (index: number) => Buffer.alloc(50_000_000, index).toString("base64").slice(0, 50_000_000);
			const turns = (count: number): Context => ({
				messages: Array.from({ length: count }, (_, index) => ({
					role: "user" as const,
					content: [{ type: "image" as const, data: big(index), mimeType: "image/png" }],
					timestamp: index,
				})),
			});
			const providerFiles = (context: Context) =>
				context.messages.flatMap(message =>
					Array.isArray(message.content)
						? message.content.flatMap(block => (block.type === "image" ? [block.providerFile] : []))
						: [],
				);
			// Uploads are down: two images go inline, within the budget.
			expect(providerFiles(await service.decorateContext(turns(2), official, sent))).toEqual([undefined, undefined]);
			upload.landed = true;
			// Within the budget the sent inline form holds; a new image goes by reference.
			expect(providerFiles(await service.decorateContext(turns(3), official, sent))).toEqual([
				undefined,
				undefined,
				FILE,
			]);
			// Uploads go down again: the next image goes inline too, and three inline images exceed the budget.
			upload.landed = false;
			await service.decorateContext(turns(4), official, sent);
			// Kept inline they would still exceed it, and the clamp would drop one: every image switches
			// to its reference instead, and keeps it.
			upload.landed = true;
			expect(providerFiles(await service.decorateContext(turns(4), official, sent))).toEqual([
				FILE,
				FILE,
				FILE,
				FILE,
			]);
			expect(providerFiles(await service.decorateContext(turns(4), official, sent))).toEqual([
				FILE,
				FILE,
				FILE,
				FILE,
			]);
		});

		it("keeps the forms of a byte-budget switch in the epoch the switch opens", async () => {
			// Uploads land per image: one is attached once its first four base64 characters are in `landed`.
			const landed = new Set<string>();
			const providerFiles = {
				decorateContext: async (context: Context) => ({
					...context,
					messages: context.messages.map(message =>
						Array.isArray(message.content)
							? {
									...message,
									content: message.content.map(block =>
										block.type === "image" && landed.has(block.data.slice(0, 4))
											? { ...block, providerFile: FILE }
											: block,
									),
								}
							: message,
					),
				}),
			} as unknown as ProviderFileManager;
			const service = new ImageUrlService(process.cwd(), [], { daemon: false, providerFiles });
			cleanups.push(() => service.stop());
			const official = buildModel({ ...anthropicModel, baseUrl: "https://api.anthropic.com", compat: undefined });
			const big = (index: number) => Buffer.alloc(50_000_000, index).toString("base64").slice(0, 50_000_000);
			const turns = (count: number): Context => ({
				messages: Array.from({ length: count }, (_, index) => ({
					role: "user" as const,
					content: [{ type: "image" as const, data: big(index), mimeType: "image/png" }],
					timestamp: index,
				})),
			});
			const sentFiles = (context: Context) =>
				context.messages.flatMap(message =>
					Array.isArray(message.content)
						? message.content.flatMap(block => (block.type === "image" ? [block.providerFile] : []))
						: [],
				);
			const sent = new SentImages({ epoch: () => 0 });
			// Two images go inline while uploads are down.
			await service.decorateContext(turns(2), official, sent);
			// The first three uploads land; kept inline, the four images exceed the budget, so the request
			// switches to references and moves the epoch. The fourth, with no upload yet, stays inline.
			for (const index of [0, 1, 2]) landed.add(big(index).slice(0, 4));
			expect(sentFiles(await service.decorateContext(turns(4), official, sent))).toEqual([
				FILE,
				FILE,
				FILE,
				undefined,
			]);
			expect(sent.epoch(official)).toBe(1);
			// Its upload lands later: the next request, in the new epoch, still sends it inline.
			landed.add(big(3).slice(0, 4));
			expect(sentFiles(await service.decorateContext(turns(4), official, sent))).toEqual([
				FILE,
				FILE,
				FILE,
				undefined,
			]);
			expect(sent.epoch(official)).toBe(1);
		});

		it("switches to the renewed URL once the URL first sent has expired", async () => {
			const sent = new SentImages({ epoch: () => 0 });
			let now = Date.now();
			const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
			let url = "https://blobs.test/first.png";
			const ensureBlob = vi
				.spyOn(LocalBlobBackend.prototype, "ensureBlob")
				.mockImplementation(async () => ({ url, destination: "direct", bytes: 24, expiresAt: now + 60_000 }));
			try {
				const service = makeService();
				expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).url).toBe(url);
				now += 120_000;
				url = "https://blobs.test/renewed.png";
				expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).url).toBe(url);
			} finally {
				ensureBlob.mockRestore();
				clock.mockRestore();
			}
		});

		it("sends a re-issued provider file, not the one first sent", async () => {
			const sent = new SentImages({ epoch: () => 0 });
			let handle: { provider: "anthropic"; id: string } = FILE;
			const providerFiles = {
				decorateContext: async (context: Context) => ({
					...context,
					messages: context.messages.map(message =>
						Array.isArray(message.content)
							? {
									...message,
									content: message.content.map(block =>
										block.type === "image" ? { ...block, providerFile: handle } : block,
									),
								}
							: message,
					),
				}),
			} as unknown as ProviderFileManager;
			const service = new ImageUrlService(process.cwd(), [], { daemon: false, providerFiles });
			cleanups.push(() => service.stop());
			expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).providerFile).toEqual(
				FILE,
			);
			handle = { provider: "anthropic", id: "file_reissued" };
			expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).providerFile).toEqual(
				handle,
			);
		});

		it("lets a fork send another form without changing what the conversation sends", async () => {
			const { service, upload } = uploadingService();
			const sent = new SentImages({ epoch: () => 0 });
			const fork = sent.fork();
			// The fork's request sees the image first, before its upload lands.
			await service.decorateContext(makeContext(), anthropicModel, fork);
			upload.landed = true;
			expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).providerFile).toEqual(
				FILE,
			);
		});

		it("freezes nothing without an epoch", async () => {
			const { service, upload } = uploadingService();
			expect(
				imageAt(await service.decorateContext(makeContext(), anthropicModel), 0, 1).providerFile,
			).toBeUndefined();
			upload.landed = true;
			expect(imageAt(await service.decorateContext(makeContext(), anthropicModel), 0, 1).providerFile).toEqual(FILE);
		});

		it("does not let an unepoched call freeze the cached requests' form", async () => {
			const sent = new SentImages({ epoch: () => 0 });
			const { service, upload } = uploadingService();
			// An uncached side request (no epoch) sees the image inline first.
			await service.decorateContext(makeContext(), anthropicModel);
			upload.landed = true;
			expect(imageAt(await service.decorateContext(makeContext(), anthropicModel, sent), 0, 1).providerFile).toEqual(
				FILE,
			);
		});
	});

	it("serves lazy snapcompact frames on fetch and materializes them for inline retries", async () => {
		const service = makeService();
		const frames = (await service.frameSink.framesFor(
			"lazy frame body\n".repeat(40),
			snapcompact.resolveShape(),
			2,
		))!;
		for (const frame of frames) {
			expect(frame).toMatchObject({ data: "", mimeType: "image/png" });
			expect(frame.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
		}
		// Fetching the URL triggers the render and yields a real PNG.
		const served = await fetch(frames[0].url!);
		expect(served.status).toBe(200);
		expect(Array.from(new Uint8Array(await served.arrayBuffer()).slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
		// Inline retry: placeholder frames gain data and lose their urls.
		const inlined = await service.inlineContext({
			messages: [{ role: "user", content: [{ type: "text", text: "ctx" }, ...frames], timestamp: 0 }],
		});
		expect(contextHasImageUrls(inlined)).toBe(false);
		expect(imageAt(inlined, 0, 1).data.length).toBeGreaterThan(0);
	});
});

it.each([
	["anthropic-messages", "anthropic", true],
	["openai-codex-responses", "openai-codex", true],
	["openai-responses", "xai", true],
	// Same API shape, backend that cannot fetch arbitrary URLs.
	["anthropic-messages", "opencode", false],
	// Moonshot-native hosts reject remote image URLs on both transports despite the catalog api.
	["openai-completions", "kimi-code", false],
	["anthropic-messages", "kimi-code", false],
	["openai-completions", "moonshot", false],
	["openai-completions", "refuseless", false],
	["bedrock-converse-stream", "amazon-bedrock", false],
])("supportsRemoteImageUrls(%s via %s) is %p", (api, provider, expected) => {
	expect(supportsRemoteImageUrls(makeModel(api, provider))).toBe(expected);
});

describe("uploaders", () => {
	it("splits command templates and extracts the last uploaded url", () => {
		expect(splitCommandTemplate(`pasta -b -f {file}`)).toEqual(["pasta", "-b", "-f", "{file}"]);
		expect(splitCommandTemplate(`up --name "two words" '{file}'`)).toEqual(["up", "--name", "two words", "{file}"]);
		expect(splitCommandTemplate(`a\\ b c`)).toEqual(["a b", "c"]);
		// Windows paths keep their separators; backslash still escapes quotes and spaces.
		expect(splitCommandTemplate(`C:\\tools\\up.exe -f {file}`, "win32")).toEqual([
			"C:\\tools\\up.exe",
			"-f",
			"{file}",
		]);
		expect(splitCommandTemplate(`"C:\\Program Files\\up.exe" a\\ b \\"q\\"`, "win32")).toEqual([
			"C:\\Program Files\\up.exe",
			"a b",
			'"q"',
		]);
		expect(extractUploadUrl("uploading...\ndone: https://i.example/x.png.\n")).toBe("https://i.example/x.png");
		expect(extractUploadUrl("progress 10%\nprogress 99%")).toBeNull();
	});

	it("runs a command uploader end to end against a stub binary", async () => {
		const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-test-uploader-"));
		cleanups.push(() => void fs.promises.rm(stubDir, { recursive: true, force: true }));
		const stub = writeFakeExecutable(
			stubDir,
			"uploader",
			`import * as fs from "node:fs";
const [, file, ext] = process.argv.slice(2);
if (fs.statSync(file, { throwIfNoEntry: false })?.size) {
	console.log(\`uploaded \${file}\`);
	console.log(\`https://files.example/abc.\${ext}\`);
} else {
	process.exitCode = 3;
}
`,
		);
		// Quoted, not escaped: a native Windows path must survive template splitting.
		expect(await createCommandUploader(`"${stub}" --x {file} {ext}`).upload(PAYLOAD)).toEqual({
			url: "https://files.example/abc.png",
			destination: "command",
			bytes: 7,
		});
	});

	it("rejects command uploads when the project directory becomes inaccessible", async () => {
		const projectDir = getProjectDir();
		const accessSync = fs.accessSync;
		const access = vi.spyOn(fs, "accessSync").mockImplementation((target, mode) => {
			if (target === projectDir) throw Object.assign(new Error("operation not permitted"), { code: "EACCES" });
			return accessSync(target, mode);
		});
		const uploader = createCommandUploader(
			`${process.execPath} -e "console.log('https://files.example/' + process.cwd())" {file}`,
		);
		try {
			await expect(uploader.upload(PAYLOAD)).rejects.toThrow(`Project directory is not accessible: ${projectDir}`);
		} finally {
			access.mockRestore();
		}
	});
});

describe("wrapStreamFnWithBlobUrlFallback", () => {
	function message(stopReason: "stop" | "error", errorMessage?: string): AssistantMessage {
		return {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason,
			errorMessage,
			timestamp: 0,
		};
	}
	/** Wraps a base stream fn that answers call N with `responses[N]` (the last one repeats). */
	function wrap(responses: AssistantMessageEvent[][]) {
		const service = makeService();
		const calls: Context[] = [];
		const base = (_model: Model, context: Context) => {
			const stream = new AssistantMessageEventStream();
			for (const event of responses[Math.min(calls.push(context) - 1, responses.length - 1)]) stream.push(event);
			return stream;
		};
		return { service, calls, wrapped: wrapStreamFnWithBlobUrlFallback(base as never, () => service) };
	}
	const failure = (text: string): AssistantMessageEvent => ({
		type: "error",
		reason: "error",
		error: message("error", text),
	});

	it("retries an error-first decorated request inline and quarantines on success", async () => {
		const done = message("stop");
		const { service, calls, wrapped } = wrap([
			[{ type: "start", partial: message("error", "") }, failure("Could not fetch image")],
			[
				{ type: "start", partial: done },
				{ type: "done", reason: "stop", message: done },
			],
		]);
		const stream = await wrapped(
			anthropicModel,
			await service.decorateContext(makeContext(), anthropicModel),
			undefined,
		);
		const events: string[] = [];
		for await (const event of stream) events.push(event.type);
		expect(calls.map(contextHasImageUrls)).toEqual([true, false]);
		expect(events).toEqual(["start", "done"]);
		expect((await stream.result()).stopReason).toBe("stop");
		expect(service.isQuarantined("anthropic")).toBe(true);
	});

	it("clamps the inline retry with the configured eviction step", async () => {
		// The official Anthropic endpoint takes 120 MB of inline images: five 25 MB images exceed it by 5 MB.
		const official = buildModel({ ...anthropicModel, baseUrl: "https://api.anthropic.com", compat: undefined });
		const data = "A".repeat(25_000_000);
		const context: Context = {
			messages: Array.from({ length: 5 }, (_, index) => ({
				role: "user" as const,
				content: [{ type: "image" as const, data, mimeType: "image/png", url: `https://blobs.test/${index}.png` }],
				timestamp: index,
			})),
		};
		const done = message("stop");
		const responses: AssistantMessageEvent[][] = [
			[{ type: "start", partial: message("error", "") }, failure("Could not fetch image")],
			[
				{ type: "start", partial: done },
				{ type: "done", reason: "stop", message: done },
			],
		];
		const retriedImages = async (evictionStep: number) => {
			const service = makeService();
			const calls: Context[] = [];
			const base = (_model: Model, sent: Context) => {
				const stream = new AssistantMessageEventStream();
				for (const event of responses[calls.push(sent) - 1]) stream.push(event);
				return stream;
			};
			const wrapped = wrapStreamFnWithBlobUrlFallback(
				base as never,
				() => service,
				() => evictionStep,
			);
			await (await wrapped(official, context, undefined)).result();
			return calls[1].messages.filter(
				sent => Array.isArray(sent.content) && sent.content.some(block => block.type === "image"),
			).length;
		};
		// A zero step drops only the excess (one image); the default 25% step drops a quarter of the budget.
		expect(await retriedImages(0)).toBe(4);
		expect(await retriedImages(25)).toBe(3);
	});

	it("hands a context overflow back without an inline retry", async () => {
		const { service, calls, wrapped } = wrap([
			[
				{ type: "start", partial: message("error", "") },
				failure(
					'400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 2800111 tokens > 1000000 maximum"}}',
				),
			],
		]);
		const decorated = await service.decorateContext(makeContext(), anthropicModel);
		const result = await (await wrapped(anthropicModel, decorated, undefined)).result();
		expect(result.errorMessage).toContain("prompt is too long");
		expect(calls).toHaveLength(1);
		expect(service.isQuarantined("anthropic")).toBe(false);
	});

	it("does not retry once content streamed, and passes undecorated contexts through", async () => {
		const partial = message("error", "");
		const { service, calls, wrapped } = wrap([
			[{ type: "start", partial }, { type: "text_start", contentIndex: 0, partial }, failure("mid-stream failure")],
		]);
		const decorated = await service.decorateContext(makeContext(), anthropicModel);
		expect((await (await wrapped(anthropicModel, decorated, undefined)).result()).stopReason).toBe("error");
		expect(calls).toHaveLength(1);
		expect(service.isQuarantined("anthropic")).toBe(false);
		// No urls in the context → wrapper is a pass-through, single call.
		const plain = makeContext();
		expect((await (await wrapped(anthropicModel, plain, undefined)).result()).stopReason).toBe("error");
		expect(calls).toHaveLength(2);
		expect(calls[1]).toBe(plain);
	});
});
