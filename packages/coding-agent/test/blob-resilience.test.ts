import { afterEach, describe, expect, it } from "bun:test";
import type { Context, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { type BlobBackend, LocalBlobBackend } from "../src/blob-broker/broker";
import { probeExposureHealth } from "../src/blob-broker/exposure";
import type { BlobBrokerWorkerConfig } from "../src/blob-broker/protocol";
import type { BlobPublication } from "../src/blob-broker/publication";
import { FallbackBlobBackend, ImageUrlService } from "../src/blob-broker/service";
import type { LazyBlobFetcher } from "../src/blob-broker/store";

const IMAGE_BYTES = new Uint8Array(Buffer.from("resilient-image"));
const IMAGE_B64 = Buffer.from(IMAGE_BYTES).toString("base64");
const cleanups: Array<() => void> = [];

type ProbeFetch = (input: string | URL | Request, init?: RequestInit | BunFetchRequestInit) => Promise<Response>;

function injectedFetch(implementation: ProbeFetch): typeof globalThis.fetch {
	return Object.assign(implementation, { preconnect: globalThis.fetch.preconnect });
}

function publication(destination: "direct" | "chevereto", url: string): BlobPublication {
	return { destination, url, bytes: IMAGE_BYTES.byteLength };
}

const model: Model = buildModel({
	id: "resilience-model",
	name: "Resilience Model",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100_000,
	maxTokens: 8_192,
});

function imageContext(): Context {
	return {
		messages: [
			{
				role: "user",
				content: [{ type: "image", data: IMAGE_B64, mimeType: "image/png" }],
				timestamp: 0,
			},
		],
	};
}

function onlyImage(context: Context): ImageContent {
	const message = context.messages[0];
	if (!message || !Array.isArray(message.content)) throw new Error("missing image message");
	const image = message.content.find(block => block.type === "image");
	if (image?.type !== "image") throw new Error("missing image block");
	return image;
}

interface UploadEdge {
	readonly origin: string;
	readonly uploadSizes: number[];
}

function startUploadEdge(accepts: (size: number) => boolean = () => true): UploadEdge {
	const uploadSizes: number[] = [];
	let origin = "";
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: async request => {
			const url = new URL(request.url);
			if (url.pathname === "/.well-known/omp-blob-health") {
				return new Response(null, { status: 204 });
			}
			if (url.pathname === "/upload" && request.method === "POST") {
				const form = await request.formData();
				const source = form.get("source");
				if (!(source instanceof File)) return new Response("missing source", { status: 400 });
				uploadSizes.push(source.size);
				if (!accepts(source.size)) return new Response("forbidden", { status: 403 });
				return Response.json({
					image: { id: `upload-${uploadSizes.length}`, url: `${origin}/uploaded/${uploadSizes.length}.png` },
				});
			}
			return new Response(null, { status: 404 });
		},
	});
	server.unref();
	origin = `http://127.0.0.1:${server.port}`;
	cleanups.push(() => server.stop(true));
	return { origin, uploadSizes };
}

function directConfig(origin?: string): BlobBrokerWorkerConfig {
	return {
		kind: "direct",
		options: {},
		credentials: {},
		bindHost: "127.0.0.1",
		...(origin ? { publicBaseUrl: origin } : {}),
	};
}

function cheveretoConfig(origin: string): BlobBrokerWorkerConfig {
	return {
		kind: "chevereto",
		options: { endpoint: `${origin}/upload` },
		credentials: { apiKey: "test-key" },
		bindHost: "127.0.0.1",
	};
}

function service(
	configs: readonly BlobBrokerWorkerConfig[],
	notify: (message: string) => void = () => {},
): ImageUrlService {
	const instance = new ImageUrlService(process.cwd(), configs, { daemon: false, notify });
	cleanups.push(() => instance.stop());
	return instance;
}

afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

describe("public exposure health", () => {
	it("serves the private health route from the local blob origin", async () => {
		const backend = new LocalBlobBackend(directConfig());
		cleanups.push(() => backend.stop());

		const baseUrl = await backend.ensureStarted();
		expect(baseUrl).not.toBeNull();
		expect((await fetch(`${baseUrl}/.well-known/omp-blob-health?nonce=test`)).status).toBe(204);
	});

	it("waits for delayed readiness and cache-busts every attempt", async () => {
		const urls: string[] = [];
		let calls = 0;
		const fetch = injectedFetch(async (input, init) => {
			urls.push(String(input));
			// `cache` is absent from older undici RequestInit types; read it
			// through an intersection so the assertion compiles on both.
			const initWithCache: RequestInit & { cache?: unknown } = init ?? {};
			expect(initWithCache.cache).toBe("no-store");
			calls++;
			return new Response(null, { status: calls === 3 ? 204 : 503 });
		});

		await probeExposureHealth("https://edge.example/base/", fetch, {
			attempts: 3,
			backoffMs: 0,
			timeoutMs: 50,
		});

		expect(urls).toHaveLength(3);
		expect(urls.map(value => new URL(value).pathname)).toEqual([
			"/.well-known/omp-blob-health",
			"/.well-known/omp-blob-health",
			"/.well-known/omp-blob-health",
		]);
		expect(new Set(urls.map(value => new URL(value).searchParams.get("nonce"))).size).toBe(3);
	});

	it.each(["HTTP 200", "timeout"])("reports %s after the bounded attempts", async status => {
		const signals: (AbortSignal | null | undefined)[] = [];
		const fetch = injectedFetch(async (_input, init) => {
			signals.push(init?.signal);
			if (status === "timeout") throw new DOMException("edge timed out", "TimeoutError");
			return new Response(null, { status: 200 });
		});
		await expect(
			probeExposureHealth("https://edge.example", fetch, { attempts: 2, backoffMs: 0, timeoutMs: 50 }),
		).rejects.toThrow(`Exposure health probe for https://edge.example failed with status ${status}`);
		expect(signals).toEqual([expect.any(AbortSignal), expect.any(AbortSignal)]);
	});
});

function backend(overrides: Partial<BlobBackend>): BlobBackend {
	return {
		supportsLazy: false,
		async ensureBlob() {
			return null;
		},
		async ensureLazy() {
			return null;
		},
		stop() {},
		...overrides,
	};
}

describe("FallbackBlobBackend", () => {
	it("publishes sequentially after a throwing backend and materializes bytes once", async () => {
		const calls: string[] = [];
		let materialized = 0;
		const result = publication("chevereto", "https://healthy.example/image.png");
		const fallback = new FallbackBlobBackend(
			["first", "second"].map(name =>
				backend({
					async ensureBlob(_key, _mimeType, getBytes) {
						calls.push(name);
						expect(getBytes()).toEqual(IMAGE_BYTES);
						if (name === "first") throw new Error("dead backend");
						return result;
					},
				}),
			),
		);
		expect(
			await fallback.ensureBlob("image", "image/png", () => {
				materialized++;
				return IMAGE_BYTES;
			}),
		).toEqual(result);
		expect(calls).toEqual(["first", "second"]);
		expect(materialized).toBe(1);
	});

	it("skips unsupported backends and retries lazy ones without invoking the producer", async () => {
		const calls: string[] = [];
		let produced = 0;
		const fetcher: LazyBlobFetcher = async () => {
			produced++;
			return IMAGE_BYTES;
		};
		const result = publication("direct", "https://healthy.example/lazy.png");
		const fallback = new FallbackBlobBackend(
			["unsupported", "dead", "healthy"].map(name =>
				backend({
					supportsLazy: name !== "unsupported",
					async ensureLazy(_key, _mimeType, input) {
						calls.push(name);
						expect(input).toBe(fetcher);
						if (name !== "healthy") throw new Error("dead lazy backend");
						return result;
					},
				}),
			),
		);
		expect(await fallback.ensureLazy("lazy", "image/png", fetcher)).toEqual(result);
		expect(calls).toEqual(["dead", "healthy"]);
		expect(produced).toBe(0);
	});
});

/** One user message with an image of each given byte size. */
function imagesOfSizes(...sizes: number[]): Context {
	return {
		messages: [
			{
				role: "user",
				content: sizes.map(size => ({ type: "image", data: btoa("x".repeat(size)), mimeType: "image/png" })),
				timestamp: 0,
			},
		],
	};
}

describe("ImageUrlService repeated backend failures", () => {
	it("drops a failing backend for the session, says so once, and keeps using the next one", async () => {
		const failing = startUploadEdge(() => false);
		const healthy = startUploadEdge();
		const notices: string[] = [];
		const broker = service([cheveretoConfig(failing.origin), directConfig(healthy.origin)], message =>
			notices.push(message),
		);

		// Five new images per request: the first alone must not drop the backend.
		for (let request = 0; request < 6; request++) {
			const sizes = Array.from({ length: 5 }, (_, index) => request * 5 + index + 1);
			const image = onlyImage(await broker.decorateContext(imagesOfSizes(...sizes), model));
			expect(image.url).toStartWith(`${healthy.origin}/`);
		}

		expect(failing.uploadSizes).toHaveLength(15);
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("Chevereto");
	});

	it("sends images inline once the only backend is dropped", async () => {
		const failing = startUploadEdge(() => false);
		const broker = service([cheveretoConfig(failing.origin)]);
		const context = imageContext();
		for (let request = 0; request < 6; request++) {
			expect(onlyImage(await broker.decorateContext(context, model)).url).toBeUndefined();
		}
		expect(failing.uploadSizes).toHaveLength(3);
	});

	it("counts failures across cached publications but starts over after a new upload succeeds", async () => {
		const edge = startUploadEdge(size => size < 100);
		const notices: string[] = [];
		const broker = service([cheveretoConfig(edge.origin)], message => notices.push(message));

		await broker.decorateContext(imagesOfSizes(1), model);
		await broker.decorateContext(imagesOfSizes(1, 100), model);
		await broker.decorateContext(imagesOfSizes(1, 100), model);
		// A new upload works, so the two failures before it no longer count.
		await broker.decorateContext(imagesOfSizes(1, 2), model);
		await broker.decorateContext(imagesOfSizes(1, 100), model);
		await broker.decorateContext(imagesOfSizes(1, 100), model);
		expect(notices).toEqual([]);

		// The cached image is answered on every request and must not hide the third failure in a row.
		await broker.decorateContext(imagesOfSizes(1, 100), model);
		expect(notices).toHaveLength(1);
		const uploads = edge.uploadSizes.length;
		await broker.decorateContext(imagesOfSizes(1, 100), model);
		expect(edge.uploadSizes).toHaveLength(uploads);
	});
});

describe("ImageUrlService ordered failover", () => {
	it("keeps a healthy publication stable and advances past its destination when rejected", async () => {
		const edge = startUploadEdge();
		const broker = service([cheveretoConfig(edge.origin), directConfig(edge.origin)]);
		const pristine = imageContext();

		const first = await broker.decorateContext(pristine, model);
		const firstUrl = onlyImage(first).url;
		expect(firstUrl).toBe(`${edge.origin}/uploaded/1.png`);

		const stable = await broker.decorateContext(pristine, model);
		expect(onlyImage(stable).url).toBe(firstUrl);
		expect(edge.uploadSizes).toEqual([IMAGE_BYTES.byteLength]);

		const advanced = await broker.fallbackContext(first, model);
		const advancedImage = onlyImage(advanced);
		expect(advancedImage.url).toMatch(new RegExp(`^${edge.origin.replaceAll(".", "\\.")}/[0-9a-f]{32}\\.png$`));
		expect(advancedImage.url).not.toBe(firstUrl);
		expect(advancedImage.data).toBe(IMAGE_B64);
		expect(edge.uploadSizes).toEqual([IMAGE_BYTES.byteLength]);

		const inline = await broker.fallbackContext(advanced, model);
		expect(onlyImage(inline).data).toBe(IMAGE_B64);
		expect(onlyImage(inline).url).toBeUndefined();
	});

	it("materializes a lazy frame before retrying through the following uploader", async () => {
		const edge = startUploadEdge();
		const broker = service([directConfig(edge.origin), cheveretoConfig(edge.origin)]);
		const frames = await broker.frameSink.framesFor(
			"lazy resilience frame\n".repeat(20),
			snapcompact.resolveShape(),
			1,
		);
		expect(frames).toHaveLength(1);
		const lazyFrame = frames?.[0];
		if (!lazyFrame) throw new Error("missing lazy frame");
		expect(lazyFrame.data).toBe("");
		expect(lazyFrame.url).toMatch(new RegExp(`^${edge.origin.replaceAll(".", "\\.")}/`));
		const context: Context = {
			messages: [{ role: "user", content: [lazyFrame], timestamp: 0 }],
		};

		const recovered = await broker.fallbackContext(context, model);
		const recoveredImage = onlyImage(recovered);
		expect(recoveredImage.url).toBe(`${edge.origin}/uploaded/1.png`);
		expect(recoveredImage.data.length).toBeGreaterThan(0);
		expect(edge.uploadSizes).toEqual([Buffer.from(recoveredImage.data, "base64").byteLength]);
	});
});
