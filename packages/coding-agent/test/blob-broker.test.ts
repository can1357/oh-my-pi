import { afterAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, AssistantMessageEvent, Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getProjectDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { LocalBlobBackend } from "../src/blob-broker/broker";
import { contextHasImageUrls, supportsRemoteImageUrls } from "../src/blob-broker/context-images";
import { ImageUrlService } from "../src/blob-broker/service";
import { type BlobPersistence, BlobRegistry, type LazyBlobFetcher } from "../src/blob-broker/store";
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

describe("LocalBlobBackend liveness", () => {
	/**
	 * Park the next registry `lookup` until the returned gate opens, so a
	 * request sits past the backend's liveness check while `stop()` runs.
	 */
	function gateLookup() {
		const original = BlobRegistry.prototype.lookup;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const spy = vi.spyOn(BlobRegistry.prototype, "lookup").mockImplementation(async function (
			this: BlobRegistry,
			key: string,
		) {
			entered.resolve();
			await gate.promise;
			return await original.call(this, key);
		});
		return { entered: entered.promise, open: () => gate.resolve(), restore: () => spy.mockRestore() };
	}

	it("returns no url when the backend stops while a lookup is in flight", async () => {
		const backend = new LocalBlobBackend({ kind: "direct", options: {}, credentials: {}, bindHost: "127.0.0.1" });
		cleanups.push(() => backend.stop());
		const getBytes = () => new Uint8Array(Buffer.from(PNG_B64, "base64"));
		expect(await backend.ensureBlob("in-flight", "image/png", getBytes)).not.toBeNull();

		const lookup = gateLookup();
		try {
			// Both calls re-resolve the already published entry, so a resumed
			// request would hand back the old url without touching the server.
			const ensure = backend.ensureBlob("in-flight", "image/png", getBytes);
			const probe = backend.lookupBlob("in-flight");
			await lookup.entered;

			backend.stop();
			lookup.open();

			// stop() tore the server down, so the url is unreachable and both
			// callers must fall back to inline bytes.
			expect(await ensure).toBeNull();
			expect(await probe).toBeNull();
		} finally {
			lookup.restore();
		}
	});

	it("returns no url when the backend stops while a lazy registration is in flight", async () => {
		const backend = new LocalBlobBackend({ kind: "direct", options: {}, credentials: {}, bindHost: "127.0.0.1" });
		cleanups.push(() => backend.stop());
		const fetcher = async () => new Uint8Array(Buffer.from("lazy-bytes"));
		expect(await backend.ensureLazy("lazy-in-flight", "image/png", fetcher)).not.toBeNull();

		const original = BlobRegistry.prototype.registerLazy;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const spy = vi.spyOn(BlobRegistry.prototype, "registerLazy").mockImplementation(async function (
			this: BlobRegistry,
			key: string,
			mimeType: string,
			lazyFetcher: LazyBlobFetcher,
		) {
			entered.resolve();
			await gate.promise;
			return await original.call(this, key, mimeType, lazyFetcher);
		});
		try {
			const pending = backend.ensureLazy("lazy-in-flight", "image/png", fetcher);
			await entered.promise;

			backend.stop();
			gate.resolve();

			expect(await pending).toBeNull();
		} finally {
			spy.mockRestore();
		}
	});
});

describe("BlobRegistry lazy blobs", () => {
	it("registers lazily without rendering and lets re-registration swap the fetcher", async () => {
		const store = new BlobRegistry();
		let renders = 0;
		const entry = await store.registerLazy("lazy-1", "image/png", async () => {
			renders++;
			return new Uint8Array(Buffer.from("0123456789"));
		});
		expect(entry.bytes).toBe(0);
		// Re-registration keeps the token (URL stability across restarts) but takes the newest fetcher.
		expect((await store.registerLazy("lazy-1", "image/png", async () => null)).path).toBe(entry.path);
		// The replacement reports the source gone (410); the original fetcher never ran.
		expect((await serve(store, entry.path)).status).toBe(410);
		expect(renders).toBe(0);
	});

	it("evicts resident bytes only, re-rendering lazy blobs on the next fetch", async () => {
		const store = new BlobRegistry({ maxBytes: 10 });
		let renders = 0;
		const bytes = new Uint8Array(Buffer.from("0123456789"));
		const lazy = await store.registerLazy("lazy", "image/png", async () => {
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

describe("BlobRegistry memory mode", () => {
	it("mints one token when the same key registers concurrently", async () => {
		const store = new BlobRegistry();
		const bytes = new Uint8Array(Buffer.from("concurrent-dedup"));
		// Dedup depends on the lookup and the insert running without an await
		// between them: a split pair lets both callers see null and insert,
		// leaving two tokens for one content key.
		const [first, second] = await Promise.all([
			store.registerBytes("same-key", "image/png", bytes),
			store.registerBytes("same-key", "image/png", bytes),
		]);
		expect(second.path).toBe(first.path);
		expect((await store.status()).metrics.activeBlobs).toBe(1);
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

	it("starts fresh instead of rejecting when the persisted index is corrupt", async () => {
		// A structurally corrupt index (valid JSON, wrong shape) must not reject
		// the background load: the rejection would be unhandled and take the
		// process down. The registry starts fresh and keeps serving.
		const persist = makePersist(60_000);
		await Bun.write(persist.indexPath, JSON.stringify({ entries: [null] }));

		const registry = new BlobRegistry({ persist });
		const entry = await registry.registerBytes("corrupt-image", "image/png", new Uint8Array(Buffer.from("bytes")));
		expect(entry.bytes).toBe(5);
		expect((await registry.status()).metrics.activeBlobs).toBe(1);
	});

	it("reads the persisted index on first use, not when the registry is constructed", async () => {
		// The index does not exist yet when the registry is constructed: an eager
		// read at construction would settle on ENOENT and forget this entry.
		const persist = makePersist(60_000);
		const token = "0".repeat(31) + "1";
		const registry = new BlobRegistry({ persist });
		await Bun.write(
			persist.indexPath,
			JSON.stringify({
				entries: [
					{ key: "late-index", token, mimeType: "image/png", ext: "png", bytes: 7, touchedAt: Date.now() },
				],
			}),
		);

		expect((await registry.lookup("late-index"))?.path).toBe(`${token}.png`);
	});

	it("does not write the index after the registry was stopped", async () => {
		// A registry released while the initial read is still pending must not
		// save afterwards: the replacement backend writes the same index path.
		const persist = makePersist(60_000);
		await Bun.write(persist.indexPath, JSON.stringify({ entries: [], counters: {} }));

		const registry = new BlobRegistry({ persist });
		registry.stop();
		await registry.registerBytes("late-image", "image/png", new Uint8Array(Buffer.from("late")));

		// `flush()` runs any save that is still pending in the debounce window,
		// so a missing `#stopped` guard shows up here instead of 500ms later.
		registry.flush();
		expect(await Bun.file(persist.indexPath).text()).not.toContain("late-image");
	});

	it("keeps the same link across registry restarts, serving bytes from the blob store", async () => {
		const persist = makePersist(60_000);
		const bytes = new Uint8Array(Buffer.from("resume-stable-bytes"));
		const first = new BlobRegistry({ persist });
		const entry = await first.registerBytes("conv-image", "image/png", bytes);
		first.flush();

		// A fresh registry resolves the key to the same token without the bytes, serving them from disk.
		const second = new BlobRegistry({ persist });
		expect(await second.lookup("conv-image")).toMatchObject({ path: entry.path, bytes: bytes.byteLength });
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
		expect((await registry.lookup("image"))?.path).toBe(entry.path);
		clock += 500;
		expect((await serve(registry, entry.path)).status).toBe(200);
		// 900ms since the re-arm, 400ms since the fetch: fetching did not re-arm.
		clock += 400;
		expect((await serve(registry, entry.path)).status).toBe(410);
		expect(await registry.lookup("image")).toBeNull();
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
		expect(await reloaded.lookup("first-image")).not.toBeNull();
		expect(await reloaded.lookup("second-image")).not.toBeNull();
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
