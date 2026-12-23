import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, completeSimple, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { FetchImpl } from "@oh-my-pi/pi-coding-agent/blob-broker/uploader-runtime";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { runYtDlp } from "@oh-my-pi/pi-coding-agent/utils/video";
import { askVideoQuestion, splitVideoUrlQuestionTarget } from "@oh-my-pi/pi-coding-agent/utils/video-question";
import { resolveSocialVideo, type SocialVideoPost } from "@oh-my-pi/pi-coding-agent/utils/video-social";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";

const MP4 = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 109, 112, 52, 50]);
const MAX = 1024;
const hasFfmpeg = Boolean($which("ffmpeg") && $which("ffprobe"));

/**
 * A fetch stand-in serving `routes` by exact URL; every request is recorded, unknown URLs answer 404. Like `fetch`,
 * it follows a redirect itself unless the caller asks for `redirect: "manual"`.
 */
function routes(table: Record<string, () => Response>) {
	const requests: string[] = [];
	const fetchImpl: FetchImpl = async (input, init) => {
		let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
		for (;;) {
			requests.push(url);
			const response = table[url]?.() ?? new Response("not found", { status: 404 });
			const location = response.headers.get("location");
			if (init?.redirect === "manual" || location === null) return response;
			url = new URL(location, url).href;
		}
	};
	return { requests, fetchImpl };
}

const json = (body: unknown) => () => Response.json(body);
const bytes = (data: Uint8Array) => () => new Response(data, { headers: { "content-length": String(data.length) } });

/** yt-dlp stand-in that writes `data` to its `-o` template as mp4 and prints the path, like `--print after_move:filepath`. */
function ytDlp(data: Uint8Array | Error = MP4) {
	const calls: string[][] = [];
	const runYtDlp = async (_binary: string, args: string[]) => {
		calls.push(args);
		const file = args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4");
		if (data instanceof Error) {
			await Bun.write(file, "partial");
			throw data;
		}
		await Bun.write(file, data);
		return `${file}\n`;
	};
	return { calls, runYtDlp, findYtDlp: () => "/usr/bin/yt-dlp" };
}

/** Holds the yt-dlp budget watcher instead of scheduling it, so a test measures the download at a chosen moment. */
function heldBudgetWatcher() {
	let tick: (() => Promise<void>) | undefined;
	const spy = spyOn(globalThis, "setInterval").mockImplementation(((handler: () => Promise<void>) => {
		tick = handler;
		return 0;
	}) as unknown as typeof setInterval);
	return { tick: () => tick!(), [Symbol.dispose]: () => spy.mockRestore() };
}

/** yt-dlp stand-in step: like `runYtDlp`, a stopped tree surfaces as an aborted operation. */
function failIfStopped(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new Error("Video operation aborted.");
}

const post = (url: string): SocialVideoPost => {
	const split = splitVideoUrlQuestionTarget(`${url}${url.includes("?") ? "&" : "?"}q=x`);
	if (split?.source.kind !== "social") throw new Error(`not a social post: ${url}`);
	return split.source.post;
};

describe("splitVideoUrlQuestionTarget on social posts", () => {
	it("recognizes X, TikTok and Reddit post URLs and canonicalizes them without the query", () => {
		const cases: [string, SocialVideoPost][] = [
			[
				"https://x.com/NASA/status/123?s=20&t=abc",
				{ platform: "x", url: "https://x.com/NASA/status/123", id: "123" },
			],
			[
				"https://mobile.twitter.com/NASA/status/123/video/1",
				{ platform: "x", url: "https://x.com/NASA/status/123", id: "123" },
			],
			["https://www.twitter.com/i/web/status/123", { platform: "x", url: "https://x.com/i/status/123", id: "123" }],
			[
				"https://www.tiktok.com/@nasa/video/7676868860749827342?is_from_webapp=1",
				{
					platform: "tiktok",
					url: "https://www.tiktok.com/@nasa/video/7676868860749827342",
					id: "7676868860749827342",
				},
			],
			[
				"https://vm.tiktok.com/ZMabc123/",
				{ platform: "tiktok", url: "https://vm.tiktok.com/ZMabc123/", id: "ZMabc123" },
			],
			[
				"https://vt.tiktok.com/ZSabc123",
				{ platform: "tiktok", url: "https://vt.tiktok.com/ZSabc123/", id: "ZSabc123" },
			],
			[
				"https://m.tiktok.com/v/7676868860749827342.html",
				{
					platform: "tiktok",
					url: "https://www.tiktok.com/@/video/7676868860749827342",
					id: "7676868860749827342",
				},
			],
			[
				"https://old.reddit.com/r/videos/comments/1vzijco/some_title/",
				{ platform: "reddit", url: "https://www.reddit.com/comments/1vzijco/", id: "1vzijco" },
			],
			[
				"https://redd.it/1VZIJCO",
				{ platform: "reddit", url: "https://www.reddit.com/comments/1vzijco/", id: "1vzijco" },
			],
			// Scheme-less `www.` URLs `read` fetches over https.
			["www.x.com/NASA/status/123", { platform: "x", url: "https://x.com/NASA/status/123", id: "123" }],
			[
				"www.tiktok.com/@nasa/video/7676868860749827342",
				{
					platform: "tiktok",
					url: "https://www.tiktok.com/@nasa/video/7676868860749827342",
					id: "7676868860749827342",
				},
			],
		];
		for (const [url, expected] of cases) {
			expect(splitVideoUrlQuestionTarget(`${url}${url.includes("?") ? "&" : "?"}q=what%20happens`)).toEqual({
				question: "what happens",
				source: { kind: "social", post: expected },
			});
		}
	});

	it("leaves profiles, feeds, question-free posts and other platforms to the fetcher", () => {
		for (const url of [
			"https://x.com/NASA?q=x",
			"https://x.com/search?q=launch",
			"https://x.com/NASA/status/123",
			"https://www.tiktok.com/@nasa?q=x",
			"https://www.reddit.com/r/videos/?q=x",
			"https://www.threads.net/@nasa/post/C9abc?q=x",
			"https://www.instagram.com/reel/C9abc/?q=x",
			"https://example.com/NASA/status/123?q=x",
		]) {
			expect(splitVideoUrlQuestionTarget(url)).toBeNull();
		}
	});

	it("leaves Reddit .json listings to the URL jq filter", () => {
		for (const url of [
			"https://www.reddit.com/r/programming/comments/1abcde/some_title.json?q=.[0].data.children[0].data.title",
			"https://old.reddit.com/r/programming/comments/1abcde/some_title/.json?q=keys",
			"https://www.reddit.com/comments/1abcde/.json?q=.[0]",
		]) {
			expect(splitVideoUrlQuestionTarget(url)).toBeNull();
		}
	});

	it("claims only the documented hosts, never inherited object keys", () => {
		for (const host of ["constructor", "__proto__"]) {
			expect(splitVideoUrlQuestionTarget(`https://${host}/@nasa/video/7676868860749827342?q=x`)).toBeNull();
			expect(splitVideoUrlQuestionTarget(`https://${host}/comments/1abcde?q=x`)).toBeNull();
		}
	});
});

describe("resolveSocialVideo", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "video-social-"));
	});

	afterEach(async () => {
		await removeWithRetries(dir);
	});

	const fxApi = "https://api.fxtwitter.com/NASA/status/123";
	const tweet = (variants: { url: string; bitrate?: number; content_type?: string }[]) => ({
		code: 200,
		tweet: { media: { videos: [{ url: "https://video.twimg.com/default.mp4", variants }] } },
	});

	it("downloads the highest-bitrate MP4 an X post's FxTwitter entry lists, without yt-dlp", async () => {
		const yt = ytDlp();
		const net = routes({
			[fxApi]: json(
				tweet([
					{ url: "https://video.twimg.com/pl.m3u8", bitrate: 0, content_type: "application/x-mpegURL" },
					{ url: "https://video.twimg.com/low.mp4", bitrate: 256_000, content_type: "video/mp4" },
					{ url: "https://video.twimg.com/high.mp4", bitrate: 2_176_000, content_type: "video/mp4" },
				]),
			),
			"https://video.twimg.com/high.mp4": bytes(MP4),
		});
		const file = await resolveSocialVideo(post("https://x.com/NASA/status/123"), dir, MAX, undefined, {
			...yt,
			fetchImpl: net.fetchImpl,
		});
		expect(await Bun.file(file).bytes()).toEqual(MP4);
		expect(net.requests).toEqual([fxApi, "https://video.twimg.com/high.mp4"]);
		expect(yt.calls).toHaveLength(0);
	});

	it("falls through to yt-dlp when an X post has no video on FxTwitter, and names both failures otherwise", async () => {
		const noVideo = routes({ [fxApi]: json({ code: 200, tweet: { media: { photos: [{}] } } }) });
		const yt = ytDlp();
		const file = await resolveSocialVideo(post("https://x.com/NASA/status/123"), dir, MAX, undefined, {
			...yt,
			fetchImpl: noVideo.fetchImpl,
		});
		expect(await Bun.file(file).bytes()).toEqual(MP4);
		expect(yt.calls[0]!.at(-1)).toBe("https://x.com/NASA/status/123");

		const error = await resolveSocialVideo(post("https://x.com/NASA/status/123"), dir, MAX, undefined, {
			...ytDlp(new Error("yt-dlp failed (exit 1): ERROR: No video could be found in this tweet")),
			fetchImpl: noVideo.fetchImpl,
		}).catch((e: unknown) => String(e));
		expect(error).toContain("FxTwitter: the post has no video");
		expect(error).toContain("No video could be found");
	});

	it("tells how to add a fallback when FxTwitter fails and yt-dlp is missing", async () => {
		const down = routes({});
		const error = await resolveSocialVideo(post("https://x.com/NASA/status/123"), dir, MAX, undefined, {
			fetchImpl: down.fetchImpl,
			findYtDlp: () => null,
		}).catch((e: unknown) => String(e));
		expect(error).toContain("api.fxtwitter.com answered HTTP 404");
		expect(error).toContain("Installing yt-dlp");
	});

	const redditJson = "https://www.reddit.com/comments/1vzijco.json?raw_json=1";
	const redditVideo = (video: Record<string, string>) =>
		json([{ data: { children: [{ data: { secure_media: { reddit_video: video } } }] } }]);
	const hlsMaster = "https://v.redd.it/abc/HLSPlaylist.m3u8";
	const playlistText = (body: string) => () => new Response(body);
	/**
	 * Reddit's playlist layout: a master naming two video variants and an audio rendition, each listing a segment.
	 * Only the higher-bandwidth variant is routed; requesting the other would answer 404.
	 */
	const hlsRoutes = {
		[hlsMaster]: playlistText(
			'#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="HLS_AUDIO.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="audio"\nHLS_480.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,AUDIO="audio"\nHLS_720.m3u8\n',
		),
		"https://v.redd.it/abc/HLS_720.m3u8": playlistText("#EXTM3U\n#EXTINF:4,\nHLS_720.ts\n#EXT-X-ENDLIST\n"),
		"https://v.redd.it/abc/HLS_AUDIO.m3u8": playlistText("#EXTM3U\n#EXTINF:4,\nHLS_AUDIO.aac\n#EXT-X-ENDLIST\n"),
		"https://v.redd.it/abc/HLS_720.ts": bytes(MP4),
		"https://v.redd.it/abc/HLS_AUDIO.aac": bytes(MP4),
	};

	it("remuxes a Reddit video's HLS playlist, which carries the audio, instead of the silent fallback MP4", async () => {
		const ffmpegCalls: string[][] = [];
		const copies: Record<string, string> = {};
		const net = routes({
			[redditJson]: redditVideo({
				hls_url: hlsMaster,
				fallback_url: "https://v.redd.it/abc/CMAF_480.mp4?source=fallback",
			}),
			...hlsRoutes,
		});
		const file = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async args => {
				ffmpegCalls.push(args);
				const local = path.dirname(args[args.indexOf("-i") + 1]!);
				for (const name of await fs.readdir(local)) copies[name] = await Bun.file(path.join(local, name)).text();
				await Bun.write(args.at(-1)!, MP4);
			},
		});
		expect(await Bun.file(file).bytes()).toEqual(MP4);
		// ffmpeg gets only local files: one variant's playlists, and its segments downloaded beside them.
		expect(copies).toEqual({
			"0.m3u8":
				'#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="1.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=2,AUDIO="audio"\n3.m3u8\n',
			"1.m3u8": "#EXTM3U\n#EXTINF:4,\n2.aac\n#EXT-X-ENDLIST\n",
			"2.aac": new TextDecoder().decode(MP4),
			"3.m3u8": "#EXTM3U\n#EXTINF:4,\n4.ts\n#EXT-X-ENDLIST\n",
			"4.ts": new TextDecoder().decode(MP4),
		});
		expect(net.requests).toEqual([
			redditJson,
			hlsMaster,
			"https://v.redd.it/abc/HLS_AUDIO.m3u8",
			"https://v.redd.it/abc/HLS_AUDIO.aac",
			"https://v.redd.it/abc/HLS_720.m3u8",
			"https://v.redd.it/abc/HLS_720.ts",
		]);
		expect(await fs.readdir(dir)).toEqual(["reddit.mp4"]);
	});

	it("returns the remuxed Reddit video when removing its staged segments first fails with a transient lock", async () => {
		const rm = fs.rm;
		const platform = process.platform;
		let attempts = 0;
		// The first removal of the staging directory hits a Windows lock (EBUSY); the platform reads as win32 only
		// while that failure is judged, so a retrying cleanup tries again and nothing else sees the change.
		using _rm = spyOn(fs, "rm").mockImplementation(async (target, options) => {
			if (!String(target).includes(`${path.sep}hls-`)) return rm(target, options);
			Object.defineProperty(process, "platform", { value: platform, configurable: true });
			if (attempts++ > 0) return rm(target, options);
			Object.defineProperty(process, "platform", { value: "win32", configurable: true });
			throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
		});
		try {
			const net = routes({ [redditJson]: redditVideo({ hls_url: hlsMaster }), ...hlsRoutes });
			const file = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
				fetchImpl: net.fetchImpl,
				findYtDlp: () => null,
				runFfmpeg: async args => {
					await Bun.write(args.at(-1)!, MP4);
				},
			});
			expect(attempts).toBe(2);
			expect(await Bun.file(file).bytes()).toEqual(MP4);
			expect(await fs.readdir(dir)).toEqual(["reddit.mp4"]);
		} finally {
			Object.defineProperty(process, "platform", { value: platform, configurable: true });
		}
	});

	it("refuses a Reddit playlist that names a segment or key off the media host", async () => {
		for (const entry of [
			"https://169.254.169.254/seg.ts",
			'#EXT-X-KEY:METHOD=AES-128,URI="https://127.0.0.1/key"\nHLS_720.ts',
			"file:///etc/passwd",
		]) {
			const net = routes({
				[redditJson]: redditVideo({ hls_url: hlsMaster }),
				[hlsMaster]: playlistText(`#EXTM3U\n#EXTINF:4,\n${entry}\n`),
			});
			const error = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
				fetchImpl: net.fetchImpl,
				findYtDlp: () => null,
				runFfmpeg: async () => {
					throw new Error("ffmpeg must not run");
				},
			}).catch((e: unknown) => String(e));
			expect(error).toContain("outside v.redd.it");
			expect(net.requests).toEqual([redditJson, hlsMaster]);
			expect(await fs.readdir(dir)).toEqual([]);
		}
	});

	it("localizes a Reddit playlist's unquoted URI attribute and the entry after a bare carriage return", async () => {
		const net = routes({
			[redditJson]: redditVideo({ hls_url: hlsMaster }),
			[hlsMaster]: playlistText(
				"#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=key.bin,IV=0x1\n#EXTINF:4,\n#x\rHLS_720.ts\n#EXT-X-ENDLIST\n",
			),
			"https://v.redd.it/abc/key.bin": bytes(MP4),
			"https://v.redd.it/abc/HLS_720.ts": bytes(MP4),
		});
		let playlist = "";
		await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async args => {
				playlist = await Bun.file(args[args.indexOf("-i") + 1]!).text();
				await Bun.write(args.at(-1)!, MP4);
			},
		});
		expect(playlist).toBe(
			'#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="1.bin",IV=0x1\n#EXTINF:4,\n#x\n2.ts\n#EXT-X-ENDLIST\n',
		);
	});

	it.skipIf(!hasFfmpeg)("keeps ffmpeg from reading a local media file a Reddit playlist names", async () => {
		const secret = path.join(dir, "secret.ts");
		const make = Bun.spawn(
			[
				"ffmpeg",
				"-loglevel",
				"error",
				"-f",
				"lavfi",
				"-i",
				"testsrc=d=1:s=64x64:r=10",
				"-c:v",
				"mpeg2video",
				secret,
			],
			{ stdin: "ignore" },
		);
		expect(await make.exited).toBe(0);
		const segment = await Bun.file(secret).bytes();
		const media = (entry: string) => `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\n${entry}\n#EXT-X-ENDLIST\n`;
		const master = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nvariant\n";
		const dash = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT1S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period><AdaptationSet contentType="video"><Representation id="0" bandwidth="1" mimeType="video/mp2t" width="64" height="64"><BaseURL>${secret}</BaseURL></Representation></AdaptationSet></Period></MPD>`;
		const results: Record<string, string> = {};
		for (const [form, url, playlist] of [
			["ordinary segment", hlsMaster, media("ok.ts")],
			["bare carriage return", hlsMaster, media(`#x\r${secret}`)],
			["NUL", hlsMaster, media(`#x\0${secret}`)],
			["unquoted URI", hlsMaster, media("ok.ts").replace("#EXTINF", `#EXT-X-MAP:URI=${secret}\n#EXTINF`)],
			["unterminated URI", hlsMaster, media("ok.ts").replace("#EXTINF", `#EXT-X-MAP:URI="${secret}\n#EXTINF`)],
			["playlist without an extension", hlsMaster, master],
			["DASH manifest", "https://v.redd.it/abc/manifest", dash],
		] as const) {
			const out = await fs.mkdtemp(path.join(dir, "out-"));
			const net = routes({
				[redditJson]: redditVideo({ hls_url: url }),
				[url]: playlistText(playlist),
				"https://v.redd.it/abc/ok.ts": bytes(segment),
				"https://v.redd.it/abc/variant": playlistText(media(secret)),
			});
			results[form] = await resolveSocialVideo(post("https://redd.it/1vzijco"), out, 1024 * 1024, undefined, {
				fetchImpl: net.fetchImpl,
				findYtDlp: () => null,
			}).then(
				() => "read",
				() => "refused",
			);
		}
		expect(results).toEqual({
			"ordinary segment": "read",
			"bare carriage return": "refused",
			NUL: "refused",
			"unquoted URI": "refused",
			"unterminated URI": "refused",
			"playlist without an extension": "refused",
			"DASH manifest": "refused",
		});
	});

	it("refuses a Reddit segment on the media host that redirects elsewhere, before following it", async () => {
		const net = routes({
			[redditJson]: redditVideo({ hls_url: hlsMaster }),
			[hlsMaster]: playlistText("#EXTM3U\n#EXTINF:4,\nHLS_720.ts\n#EXT-X-ENDLIST\n"),
			"https://v.redd.it/abc/HLS_720.ts": () =>
				new Response(null, { status: 302, headers: { location: "http://127.0.0.1/secret.ts" } }),
			"http://127.0.0.1/secret.ts": bytes(MP4),
		});
		const error = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async () => {
				throw new Error("ffmpeg must not run");
			},
		}).catch((e: unknown) => String(e));
		expect(error).toContain("outside v.redd.it");
		expect(net.requests).not.toContain("http://127.0.0.1/secret.ts");
		expect(await fs.readdir(dir)).toEqual([]);
	});

	it("resolves a redirected Reddit playlist's entries against the URL that served it", async () => {
		const net = routes({
			[redditJson]: redditVideo({ hls_url: hlsMaster }),
			[hlsMaster]: () => new Response(null, { status: 302, headers: { location: "/new/master.m3u8" } }),
			"https://v.redd.it/new/master.m3u8": playlistText("#EXTM3U\n#EXTINF:4,\nseg.ts\n#EXT-X-ENDLIST\n"),
			"https://v.redd.it/new/seg.ts": bytes(MP4),
		});
		const file = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async args => {
				await Bun.write(args.at(-1)!, MP4);
			},
		});
		expect(await Bun.file(file).bytes()).toEqual(MP4);
		expect(net.requests).toContain("https://v.redd.it/new/seg.ts");
		expect(net.requests).not.toContain("https://v.redd.it/abc/seg.ts");
	});

	it("refuses a Reddit HLS video whose segments together outgrow the limit, before ffmpeg runs", async () => {
		const half = new Uint8Array(MAX / 2 + 1).fill(1);
		const net = routes({
			[redditJson]: redditVideo({ hls_url: hlsMaster }),
			[hlsMaster]: playlistText("#EXTM3U\n#EXTINF:4,\na.ts\n#EXTINF:4,\nb.ts\n#EXT-X-ENDLIST\n"),
			"https://v.redd.it/abc/a.ts": bytes(half),
			"https://v.redd.it/abc/b.ts": bytes(half),
		});
		const error = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async () => {
				throw new Error("ffmpeg must not run");
			},
		}).catch((e: unknown) => String(e));
		expect(error).toContain("exceeds");
		expect(await fs.readdir(dir)).toEqual([]);
	});

	/** A chain of `count` media playlists, each naming the next, padded to about `bytes` bytes each. */
	const playlistChain = (count: number, bytes = 0) => {
		const padding = bytes > 0 ? `#${"x".repeat(bytes)}\n` : "";
		const table: Record<string, () => Response> = { [hlsMaster]: playlistText(`#EXTM3U\n${padding}p1.m3u8\n`) };
		for (let i = 1; i < count; i++) {
			table[`https://v.redd.it/abc/p${i}.m3u8`] = playlistText(`#EXTM3U\n${padding}p${i + 1}.m3u8\n`);
		}
		return table;
	};
	const playlistRequests = (requests: string[]) => requests.filter(url => url.endsWith(".m3u8"));

	it("charges Reddit playlists to the size budget and refuses before fetching past it", async () => {
		// Each playlist holds about 400 bytes of a 1,024-byte budget: the third no longer fits.
		const net = routes({ [redditJson]: redditVideo({ hls_url: hlsMaster }), ...playlistChain(10, 400) });
		const error = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async () => {
				throw new Error("ffmpeg must not run");
			},
		}).catch((e: unknown) => String(e));
		expect(error).toContain("exceeds");
		expect(playlistRequests(net.requests)).toEqual([
			hlsMaster,
			"https://v.redd.it/abc/p1.m3u8",
			"https://v.redd.it/abc/p2.m3u8",
		]);
		expect(await fs.readdir(dir)).toEqual([]);
	});

	it("refuses a Reddit video that names more than 32 playlists before fetching the next", async () => {
		const net = routes({ [redditJson]: redditVideo({ hls_url: hlsMaster }), ...playlistChain(40) });
		const error = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, 1024 * 1024, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async () => {
				throw new Error("ffmpeg must not run");
			},
		}).catch((e: unknown) => String(e));
		expect(error).toContain("too many playlists");
		expect(playlistRequests(net.requests)).toHaveLength(32);
	});

	it("refuses an oversized Reddit playlist whose stream never settles its cancellation", async () => {
		const net = routes({
			[redditJson]: redditVideo({ hls_url: hlsMaster }),
			[hlsMaster]: () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode(`#EXTM3U\n#${"x".repeat(MAX)}\n`));
						},
						cancel: () => Promise.withResolvers<void>().promise,
					}),
				),
		});
		const error = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async () => {
				throw new Error("ffmpeg must not run");
			},
		}).catch((e: unknown) => String(e));
		expect(error).toContain("exceeds");
		expect(await fs.readdir(dir)).toEqual([]);
	});

	it("downloads a Reddit fallback MP4 only when the post has no HLS playlist", async () => {
		const net = routes({
			[redditJson]: redditVideo({ fallback_url: "https://v.redd.it/abc/CMAF_480.mp4?source=fallback" }),
			"https://v.redd.it/abc/CMAF_480.mp4?source=fallback": bytes(MP4),
		});
		const file = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async () => {
				throw new Error("ffmpeg must not run without a playlist");
			},
		});
		expect(await Bun.file(file).bytes()).toEqual(MP4);
	});

	it("falls through to yt-dlp when Reddit refuses the post JSON", async () => {
		const yt = ytDlp();
		const blocked = routes({ [redditJson]: () => new Response("blocked", { status: 403 }) });
		const file = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			...yt,
			fetchImpl: blocked.fetchImpl,
		});
		expect(await Bun.file(file).bytes()).toEqual(MP4);
		expect(yt.calls[0]!.at(-1)).toBe("https://www.reddit.com/comments/1vzijco/");
	});

	it("refuses a TikTok post without yt-dlp before any network request", async () => {
		const net = routes({});
		const error = await resolveSocialVideo(post("https://vm.tiktok.com/ZMabc123/"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
		}).catch((e: unknown) => String(e));
		expect(error).toContain("TikTok video questions need yt-dlp");
		expect(error).toContain("pipx install yt-dlp");
		expect(error).toContain("X and Reddit posts work without it");
		expect(net.requests).toHaveLength(0);
	});

	it("refuses an oversized video from its announced length and never retries it through yt-dlp", async () => {
		const yt = ytDlp();
		const big = new Uint8Array(MAX + 1);
		const net = routes({
			[fxApi]: json(tweet([{ url: "https://video.twimg.com/big.mp4", bitrate: 1, content_type: "video/mp4" }])),
			"https://video.twimg.com/big.mp4": bytes(big),
		});
		await expect(
			resolveSocialVideo(post("https://x.com/NASA/status/123"), dir, MAX, undefined, {
				...yt,
				fetchImpl: net.fetchImpl,
			}),
		).rejects.toThrow("video question limit; refusing to download it");
		expect(yt.calls).toHaveLength(0);
		expect(await fs.readdir(dir)).toEqual([]);
	});

	it("downloads media only over https from the platform's own media host, also after redirects", async () => {
		const ffmpegCalls: string[][] = [];
		const noFfmpeg = async (args: string[]) => {
			ffmpegCalls.push(args);
		};
		for (const hls_url of ["file:///etc/passwd", "https://169.254.169.254/latest.m3u8", "http://v.redd.it/a.m3u8"]) {
			const net = routes({ [redditJson]: redditVideo({ hls_url }) });
			const error = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
				fetchImpl: net.fetchImpl,
				findYtDlp: () => null,
				runFfmpeg: noFfmpeg,
			}).catch((e: unknown) => String(e));
			expect(error).toContain("outside v.redd.it");
		}
		expect(ffmpegCalls).toHaveLength(0);

		const offHost = routes({
			[fxApi]: json(tweet([{ url: "https://10.0.0.1/high.mp4", bitrate: 1, content_type: "video/mp4" }])),
		});
		const refused = await resolveSocialVideo(post("https://x.com/NASA/status/123"), dir, MAX, undefined, {
			fetchImpl: offHost.fetchImpl,
			findYtDlp: () => null,
		}).catch((e: unknown) => String(e));
		expect(refused).toContain("outside video.twimg.com");
		expect(offHost.requests).toEqual([fxApi]);

		const redirect = (location: string) => () => new Response(null, { status: 302, headers: { location } });
		const redirected = routes({
			[fxApi]: json(tweet([{ url: "https://video.twimg.com/high.mp4", bitrate: 1, content_type: "video/mp4" }])),
			"https://video.twimg.com/high.mp4": redirect("/moved.mp4"),
			"https://video.twimg.com/moved.mp4": redirect("http://127.0.0.1/secret.mp4"),
			"http://127.0.0.1/secret.mp4": bytes(MP4),
		});
		const error = await resolveSocialVideo(post("https://x.com/NASA/status/123"), dir, MAX, undefined, {
			fetchImpl: redirected.fetchImpl,
			findYtDlp: () => null,
		}).catch((e: unknown) => String(e));
		expect(error).toContain("outside video.twimg.com");
		// The on-host hop is followed; the off-host target is refused before it is ever requested.
		expect(redirected.requests).toContain("https://video.twimg.com/moved.mp4");
		expect(redirected.requests).not.toContain("http://127.0.0.1/secret.mp4");
		expect(await fs.readdir(dir)).toEqual([]);
		// A refusal is final: the download does not back off and request the same media again.
		expect(redirected.requests.filter(url => url === "https://video.twimg.com/high.mp4")).toHaveLength(1);
	});

	it("keeps ffmpeg off the network for an HLS remux", async () => {
		const ffmpegCalls: string[][] = [];
		const net = routes({ [redditJson]: redditVideo({ hls_url: hlsMaster }), ...hlsRoutes });
		await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => null,
			runFfmpeg: async args => {
				ffmpegCalls.push(args);
				await Bun.write(args.at(-1)!, MP4);
			},
		});
		const args = ffmpegCalls[0]!;
		expect(args[args.indexOf("-protocol_whitelist") + 1]).toBe("file,crypto");
		expect(args.indexOf("-protocol_whitelist")).toBeLessThan(args.indexOf("-i"));
		expect(args[args.indexOf("-i") + 1]!.startsWith(dir)).toBe(true);
	});

	it("stops yt-dlp once its files outgrow the budget, before it finishes", async () => {
		using watcher = heldBudgetWatcher();
		const error = await resolveSocialVideo(post("https://vm.tiktok.com/ZMabc123/"), dir, MAX, undefined, {
			findYtDlp: () => "/usr/bin/yt-dlp",
			// Two tracks, each under the per-file limit, together over it.
			runYtDlp: async (_binary, args, signal) => {
				const out = path.dirname(args[args.indexOf("-o") + 1]!);
				const video = path.join(out, "yt-dlp.f1.mp4.part");
				await Bun.write(video, new Uint8Array(MAX - 10));
				await Bun.write(path.join(out, "yt-dlp.f2.m4a.part"), new Uint8Array(MAX - 10));
				await watcher.tick();
				failIfStopped(signal);
				return `${video}\n`;
			},
		}).catch((e: unknown) => String(e));
		expect(error).toContain("video question limit; refusing to download it");
	});

	it("lets yt-dlp merge tracks that fit the budget while they are still on disk", async () => {
		using watcher = heldBudgetWatcher();
		const merged = new Uint8Array(MAX - 100).fill(7);
		const file = await resolveSocialVideo(post("https://vm.tiktok.com/ZMabc123/"), dir, MAX, undefined, {
			findYtDlp: () => "/usr/bin/yt-dlp",
			// Like yt-dlp's FFmpegMerger: the merged file is written beside both tracks, which go only after it is done.
			runYtDlp: async (_binary, args, signal) => {
				const out = path.dirname(args[args.indexOf("-o") + 1]!);
				const video = path.join(out, "yt-dlp.f1.mp4");
				const audio = path.join(out, "yt-dlp.f2.m4a");
				await Bun.write(video, new Uint8Array(MAX - 400));
				await Bun.write(audio, new Uint8Array(300));
				await Bun.write(path.join(out, "yt-dlp.temp.mp4"), merged);
				await watcher.tick();
				failIfStopped(signal);
				const dest = path.join(out, "yt-dlp.mp4");
				await fs.rename(path.join(out, "yt-dlp.temp.mp4"), dest);
				await fs.rm(video);
				await fs.rm(audio);
				return `${dest}\n`;
			},
		});
		expect(await Bun.file(file).bytes()).toEqual(merged);
	});

	it("measures only yt-dlp's own files when a failed Reddit remux left a partial download behind", async () => {
		using watcher = heldBudgetWatcher();
		const video = new Uint8Array(MAX - 10).fill(7);
		const net = routes({ [redditJson]: redditVideo({ hls_url: hlsMaster }), ...hlsRoutes });
		const file = await resolveSocialVideo(post("https://redd.it/1vzijco"), dir, MAX, undefined, {
			fetchImpl: net.fetchImpl,
			findYtDlp: () => "/usr/bin/yt-dlp",
			runFfmpeg: async args => {
				await Bun.write(args.at(-1)!, new Uint8Array(MAX - 10));
				throw new Error("ffmpeg failed: Connection timed out");
			},
			runYtDlp: async (_binary, args, signal) => {
				const dest = args[args.indexOf("-o") + 1]!.replace("%(ext)s", "mp4");
				await Bun.write(dest, video);
				await watcher.tick();
				failIfStopped(signal);
				return `${dest}\n`;
			},
		});
		expect(await Bun.file(file).bytes()).toEqual(video);
	});
});

describe.skipIf(process.platform === "win32")("runYtDlp", () => {
	it("stops the whole process tree on abort and waits until it is gone", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yt-dlp-tree-"));
		try {
			const pidFile = path.join(dir, "child.pid");
			const controller = new AbortController();
			// Stands in for yt-dlp running ffmpeg: a child that would outlive its parent's kill.
			const run = runYtDlp("/bin/sh", ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], controller.signal);
			// A real shell writes the pid; no event announces it, so the file is polled.
			while (!(await fs.exists(pidFile))) await Bun.sleep(10);
			const pid = Number((await fs.readFile(pidFile, "utf8")).trim());
			controller.abort();
			await expect(run).rejects.toThrow("Video operation aborted.");
			expect(() => process.kill(pid, 0)).toThrow();
		} finally {
			await removeWithRetries(dir);
		}
	});
});

const geminiOnVertex: Model<Api> = buildModel({
	id: "gemini-3.8-flash",
	name: "Gemini 3.8 Flash",
	api: "google-vertex",
	provider: "google-vertex",
	baseUrl: "https://aiplatform.googleapis.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
});

function questionSession(settings = Settings.isolated({})): ToolSession {
	return {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModel: () => geminiOnVertex,
		getActiveModelString: () => `${geminiOnVertex.provider}/${geminiOnVertex.id}`,
		settings,
		modelRegistry: {
			getAvailable: () => [geminiOnVertex],
			getAvailableForProviders: (providers: Set<string>) =>
				providers.has(geminiOnVertex.provider) ? [geminiOnVertex] : [],
			resolver: () => async () => "test-key",
		} as unknown as NonNullable<ToolSession["modelRegistry"]>,
	} as ToolSession;
}

function answering(text: string) {
	const parts: unknown[][] = [];
	const fn = (async (model: Model<Api>, _context: unknown, options: Record<string, unknown>) => {
		const payload = { contents: [{ role: "user", parts: [{ text: "q" }] as unknown[] }] };
		await (options.onPayload as (payload: unknown, model: Model<Api>) => unknown)(payload, model);
		parts.push(payload.contents[0]!.parts);
		return {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
			content: [{ type: "text", text }],
		};
	}) as unknown as typeof completeSimple;
	return { parts, fn };
}

describe("social video questions", () => {
	it("attaches the resolved post video to the question and removes the download afterwards", async () => {
		const yt = ytDlp();
		const stub = answering("A dancer spins twice.");
		const result = await askVideoQuestion(
			questionSession(),
			{ model: geminiOnVertex, selectedPattern: undefined },
			{ kind: "social", post: post("https://www.tiktok.com/@nasa/video/7676868860749827342") },
			"What happens?",
			undefined,
			{ completeImpl: stub.fn, social: yt },
		);
		expect(result.text).toBe("A dancer spins twice.");
		expect(stub.parts[0]![0]).toEqual({ inlineData: { mimeType: "video/mp4", data: Buffer.from(MP4).toBase64() } });
		const downloadDir = path.dirname(yt.calls[0]![yt.calls[0]!.indexOf("-o") + 1]!);
		expect(await fs.exists(downloadDir)).toBe(false);
	});

	it("removes a partial download when resolution fails, without asking the model", async () => {
		const yt = ytDlp(new Error("yt-dlp failed (exit 1): ERROR: Unsupported URL"));
		const stub = answering("unused");
		await expect(
			askVideoQuestion(
				questionSession(),
				{ model: geminiOnVertex, selectedPattern: undefined },
				{ kind: "social", post: post("https://vm.tiktok.com/ZMabc123/") },
				"What happens?",
				undefined,
				{ completeImpl: stub.fn, social: yt },
			),
		).rejects.toThrow("Could not get the video of https://vm.tiktok.com/ZMabc123/");
		const downloadDir = path.dirname(yt.calls[0]![yt.calls[0]!.indexOf("-o") + 1]!);
		expect(await fs.exists(downloadDir)).toBe(false);
		expect(stub.parts).toHaveLength(0);
	});

	it("refuses a post question before any network traffic when URL reads are disabled", async () => {
		const fetchSpy = spyOn(globalThis, "fetch");
		try {
			const stub = answering("unused");
			const tool = new ReadTool(questionSession(Settings.isolated({ "fetch.enabled": false })), stub.fn);
			await expect(tool.execute("call", { path: "https://x.com/NASA/status/123?q=What happens?" })).rejects.toThrow(
				"URL reads are disabled by settings.",
			);
			expect(fetchSpy).not.toHaveBeenCalled();
			expect(stub.parts).toHaveLength(0);
		} finally {
			fetchSpy.mockRestore();
		}
	});
});
