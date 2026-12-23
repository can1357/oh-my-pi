/**
 * Video questions about social-media posts (X, TikTok, Reddit): resolve the
 * post's video into a temp file, which then takes the local-file question path.
 *
 * X goes through the FxTwitter API, Reddit through its post JSON (HLS remuxed
 * by ffmpeg so the separate audio track survives); both fall back to yt-dlp
 * when it is installed. TikTok has no working keyless resolver besides yt-dlp.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { readBoundedBody } from "@oh-my-pi/pi-utils/bounded-json";
import { type } from "@oh-my-pi/omptype";
import type { FetchImpl, FetchInput } from "../blob-broker/uploader-runtime";
import { DownloadRefusedError, DownloadTooLargeError, downloadFile } from "../downloads/file";
import { ToolError } from "../tools/tool-errors";
import { parseXUrl, xHandle } from "../web/x";
import { readUrlHref } from "../tools/details/fetch";
import { findYtDlp, formatByteSize, runFfmpeg, runYtDlp } from "./video";

export type SocialVideoPlatform = "x" | "tiktok" | "reddit";

/** A social-media post whose video a question is about; `url` is canonical and carries no query. */
export interface SocialVideoPost {
	platform: SocialVideoPlatform;
	url: string;
	/** X: status id. Reddit: post id. TikTok: video id, or the short-link code. */
	id: string;
}

/** Injectable transports, for tests. */
export interface SocialVideoDeps {
	fetchImpl?: FetchImpl;
	findYtDlp?: () => string | null;
	runYtDlp?: typeof runYtDlp;
	runFfmpeg?: typeof runFfmpeg;
}

const API_TIMEOUT_MS = 30_000;
/** Redirect hops a media download follows, each checked against the platform's media host before it is requested. */
const MAX_MEDIA_REDIRECTS = 5;
/** Files one HLS video may name (playlists, segments, keys, maps) before it is refused. */
const MAX_HLS_FILES = 2000;
/** Playlists one HLS video may name (master, variant, renditions); Reddit's use three. */
const MAX_HLS_PLAYLISTS = 32;
/** Largest HLS playlist read; Reddit's run to a few KiB. */
const MAX_HLS_PLAYLIST_BYTES = 1024 * 1024;
/** Local name suffix kept from a media URL: ffmpeg's HLS demuxer checks segment extensions. */
const HLS_EXTENSION = /^\.[a-z0-9]{1,8}$/;
/** How often the yt-dlp download directory is measured against the size budget. */
const YT_DLP_BUDGET_POLL_MS = 250;
/** yt-dlp names the tracks of a merge `<output name>.f<format id>.<ext>`; the output template's name is `yt-dlp`. */
const YT_DLP_TRACK_PREFIX = "yt-dlp.f";
/** yt-dlp's ffmpeg postprocessors write `<output name>.temp.<ext>` beside their input, then replace it. */
const YT_DLP_POSTPROCESSOR_INFIX = ".temp.";
const YT_DLP_INSTALL_HINT = "`pipx install yt-dlp`, `brew install yt-dlp` or `winget install yt-dlp`";
const SOCIAL_USER_AGENT = `${USER_AGENT} (video questions; +https://github.com/can1357/oh-my-pi)`;

const TIKTOK_HOSTS: Record<string, true> = { "tiktok.com": true, "www.tiktok.com": true, "m.tiktok.com": true };
const TIKTOK_SHORT_HOSTS: Record<string, true> = { "vm.tiktok.com": true, "vt.tiktok.com": true };
const REDDIT_HOSTS: Record<string, true> = {
	"reddit.com": true,
	"www.reddit.com": true,
	"old.reddit.com": true,
	"new.reddit.com": true,
	"m.reddit.com": true,
};
/** Hosts each platform serves post video from; TikTok goes through yt-dlp only. */
const MEDIA_HOSTS: Record<SocialVideoPlatform, Record<string, true>> = {
	x: { "video.twimg.com": true },
	reddit: { "v.redd.it": true },
	tiktok: {},
};
const NUMERIC_ID = /^\d{1,24}$/;
const SHORT_CODE = /^[A-Za-z0-9_-]{4,32}$/;
const REDDIT_ID = /^[a-z0-9]{1,12}$/i;

/** The social video post a URL names; null for every other URL (profiles, feeds, other sites). */
export function socialVideoPost(url: URL): SocialVideoPost | null {
	const host = url.hostname.toLowerCase();
	const segments = url.pathname.split("/").filter(Boolean);
	const x = parseXUrl(url.href);
	if (x) {
		if (x.kind !== "post") return null;
		const handle = xHandle(segments[0]) ?? "i";
		return { platform: "x", url: `https://x.com/${handle}/status/${x.id}`, id: x.id };
	}
	if (Object.hasOwn(TIKTOK_HOSTS, host)) {
		// `/@user/video/<id>`, `m.tiktok.com/v/<id>.html`, `/t/<code>` share links
		if (segments[0]?.startsWith("@") && segments[1] === "video" && NUMERIC_ID.test(segments[2] ?? "")) {
			return {
				platform: "tiktok",
				url: `https://www.tiktok.com/${segments[0]}/video/${segments[2]}`,
				id: segments[2]!,
			};
		}
		const mobileId = segments[0] === "v" ? /^(\d{1,24})\.html$/.exec(segments[1] ?? "")?.[1] : undefined;
		if (mobileId) return { platform: "tiktok", url: `https://www.tiktok.com/@/video/${mobileId}`, id: mobileId };
		if (segments[0] === "t" && SHORT_CODE.test(segments[1] ?? "") && segments.length === 2) {
			return { platform: "tiktok", url: `https://www.tiktok.com/t/${segments[1]}/`, id: segments[1]! };
		}
		return null;
	}
	if (Object.hasOwn(TIKTOK_SHORT_HOSTS, host)) {
		const [code] = segments;
		if (segments.length !== 1 || !code || !SHORT_CODE.test(code)) return null;
		return { platform: "tiktok", url: `https://${host}/${code}/`, id: code };
	}
	let redditId: string | undefined;
	if (Object.hasOwn(REDDIT_HOSTS, host)) {
		// `/r/<sub>/comments/<id>/<slug>/` or `/comments/<id>`; a `.json` path is the post's API
		// listing, which `?q=` filters with jq.
		if (segments.at(-1)?.endsWith(".json")) return null;
		const at = segments[0] === "r" ? 2 : 0;
		if (segments[at] === "comments" && (at === 0 || segments[1])) redditId = segments[at + 1];
	} else if (host === "redd.it" && segments.length === 1) {
		redditId = segments[0];
	}
	if (redditId && REDDIT_ID.test(redditId)) {
		const id = redditId.toLowerCase();
		return { platform: "reddit", url: `https://www.reddit.com/comments/${id}/`, id };
	}
	return null;
}

/**
 * Peel `q=<question>` from an X, TikTok or Reddit post URL. Every other query
 * parameter is dropped: X share links carry a `t=` tracking token, so time
 * parameters are no clip window here. Null when the URL names no such post or
 * carries no question.
 */
export function splitSocialVideoQuestionTarget(readPath: string): { post: SocialVideoPost; question: string } | null {
	// The same URL forms `read` fetches, scheme-less `www.` hosts included.
	const href = readUrlHref(readPath);
	if (href === null) return null;
	let url: URL;
	try {
		url = new URL(href);
	} catch {
		return null;
	}
	const question = url.searchParams.get("q");
	if (!question) return null;
	const post = socialVideoPost(url);
	return post ? { post, question } : null;
}

/** Turns a step failure into its message; a size refusal is final, never a reason to try the next resolver. */
class VideoTooLargeError extends ToolError {}

function tooLarge(post: SocialVideoPost, maxBytes: number): VideoTooLargeError {
	return new VideoTooLargeError(
		`The video of ${post.url} exceeds the ${formatByteSize(maxBytes)} video question limit; refusing to download it.`,
	);
}

/**
 * `raw` as a media URL `post`'s platform serves: https on its own media host. Resolver metadata comes from the network,
 * so it never chooses a local file, a private address or another site.
 */
function mediaUrl(post: SocialVideoPost, raw: string): string {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new DownloadRefusedError(`the post names an invalid media URL: ${raw}`);
	}
	const hosts = MEDIA_HOSTS[post.platform];
	if (url.protocol !== "https:" || !Object.hasOwn(hosts, url.hostname.toLowerCase())) {
		// A refusal, not a transient failure: the download that hits it must not retry the same URL.
		throw new DownloadRefusedError(`the post names media outside ${Object.keys(hosts).join(", ")}: ${url.host}`);
	}
	return url.href;
}

/**
 * A fetch for `post`'s media: a redirect may leave the media host, so redirects are followed by hand and every hop is
 * checked before it is requested; letting fetch follow them would reach the target before its URL could be refused.
 */
function mediaFetch(post: SocialVideoPost, deps: SocialVideoDeps): FetchImpl {
	return async (input, init) => (await fetchMediaFollowing(post, input, init, deps)).response;
}

/**
 * {@link mediaFetch}'s response together with the URL that served it, after every checked redirect: relative
 * references in the body (an HLS playlist's entries) resolve against that URL, not the one first requested.
 */
async function fetchMediaFollowing(
	post: SocialVideoPost,
	input: FetchInput,
	init: RequestInit | undefined,
	deps: SocialVideoDeps,
): Promise<{ response: Response; url: string }> {
	const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
	let current = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	for (let hops = 0; ; hops++) {
		const response = await fetchImpl(current, { ...init, redirect: "manual" });
		const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
		if (location === null) return { response, url: current };
		void response.body?.cancel().catch(() => undefined);
		if (hops >= MAX_MEDIA_REDIRECTS)
			throw new DownloadRefusedError(`the media of ${post.url} redirects too many times`);
		current = mediaUrl(post, URL.parse(location, current)?.href ?? location);
	}
}

async function download(
	post: SocialVideoPost,
	url: string,
	dest: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
	deps: SocialVideoDeps,
): Promise<void> {
	try {
		// No timeout of its own: the question's deadline (`read.videoQuestionTimeoutMs`) bounds the download.
		await downloadFile(url, dest, { signal, timeoutMs: 0, maxBytes, fetch: mediaFetch(post, deps) });
	} catch (error) {
		if (error instanceof DownloadTooLargeError) throw tooLarge(post, maxBytes);
		throw error;
	}
}

/**
 * The lines of a master playlist that play one variant: the highest `BANDWIDTH` stream and the `EXT-X-MEDIA`
 * renditions of the groups it names. Other variants and I-frame playlists are dropped, so only one variant's media
 * is downloaded. A media playlist (no `EXT-X-STREAM-INF`) is returned unchanged.
 */
function selectHlsVariant(lines: readonly string[]): string[] {
	let best: { index: number; uri: number; bandwidth: number } | undefined;
	for (let i = 0; i < lines.length; i++) {
		if (!lines[i]!.startsWith("#EXT-X-STREAM-INF:")) continue;
		let uri = i + 1;
		while (uri < lines.length && (lines[uri]!.trim() === "" || lines[uri]!.startsWith("#"))) uri++;
		const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(lines[i]!)?.[1] ?? 0);
		if (!best || bandwidth > best.bandwidth) best = { index: i, uri, bandwidth };
	}
	if (!best) return [...lines];
	const chosen = best;
	const groups = new Set(
		[...lines[chosen.index]!.matchAll(/(?:AUDIO|VIDEO|SUBTITLES)="([^"]*)"/g)].map(match => match[1]),
	);
	return lines.filter((line, i) => {
		if (line.startsWith("#EXT-X-STREAM-INF:") || line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) {
			return i === chosen.index;
		}
		if (line.startsWith("#EXT-X-MEDIA:")) return groups.has(/GROUP-ID="([^"]*)"/.exec(line)?.[1] ?? "");
		// A master playlist's only URI lines are its variants'.
		if (line.trim() !== "" && !line.startsWith("#")) return i === chosen.uri;
		return true;
	});
}

/** Line ends as ffmpeg reads a playlist: a bare `\r` and a NUL end a line too. */
const HLS_LINE_END = /\r\n|[\r\n\0]/;
/** The start ffmpeg requires of a playlist, whatever its URL or content type says. */
const HLS_SIGNATURE = "#EXTM3U";
/** One tag attribute as ffmpeg reads it: a quoted value may hold `\` escapes or lack its closing quote. */
const HLS_ATTRIBUTE = /([^=]*=)(?:"((?:[^"\\]|\\.)*)"?|([^ \t\v\f,]*))([ \t\v\f,]*)/gsy;

/** `tag` with each `URI` attribute, quoted or not, replaced by the local name `localize` resolves for it. */
async function localizeTagUris(tag: string, localize: (uri: string) => Promise<string>): Promise<string> {
	const prefix = /^#EXT-X-[^:]*:[ \t\v\f,]*/.exec(tag)?.[0];
	if (prefix === undefined) return tag;
	let rewritten = prefix;
	let parsed = prefix.length;
	for (const [attribute, key, quoted, bare, separator] of tag.slice(prefix.length).matchAll(HLS_ATTRIBUTE)) {
		parsed += attribute.length;
		rewritten +=
			key === "URI="
				? `URI="${await localize(quoted?.replace(/\\(.)/gs, "$1") ?? bare!)}"${separator}`
				: attribute;
	}
	return rewritten + tag.slice(parsed);
}

/**
 * Copy the HLS video at `url` into `dir` so ffmpeg never touches the network. The playlist, the one variant it plays
 * ({@link selectHlsVariant}) and every segment, key and map they name, `URI` attributes included, are fetched
 * through {@link mediaFetch}: each URL and each redirect hop must be https on the platform's media host. The copies
 * point at the local files, and the downloaded media stays within `maxBytes`. Lines and attributes are read by ffmpeg's
 * rules, so no entry it would open is missed, and a playlist without the `.m3u8` extension is refused. Resolves the
 * local master playlist.
 */
async function localizeHls(
	post: SocialVideoPost,
	url: string,
	dir: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
	deps: SocialVideoDeps,
): Promise<string> {
	const fetchMedia = mediaFetch(post, deps);
	const localNames = new Map<string, string>();
	// Every downloaded byte, playlists and media alike, comes out of the one size budget.
	let budget = maxBytes;
	let playlists = 0;
	const localize = async (raw: string, base: string): Promise<string> => {
		const remote = mediaUrl(post, URL.parse(raw, base)?.href ?? raw);
		const known = localNames.get(remote);
		if (known !== undefined) return known;
		if (localNames.size >= MAX_HLS_FILES) throw new Error(`the video of ${post.url} names too many files`);
		const extension = path.extname(new URL(remote).pathname).toLowerCase();
		const name = `${localNames.size}${HLS_EXTENSION.test(extension) ? extension : ""}`;
		localNames.set(remote, name);
		const dest = path.join(dir, name);
		if (extension !== ".m3u8") {
			if (budget <= 0) throw tooLarge(post, maxBytes);
			try {
				await downloadFile(remote, dest, { signal, timeoutMs: 0, maxBytes: budget, fetch: fetchMedia });
			} catch (error) {
				if (error instanceof DownloadTooLargeError) throw tooLarge(post, maxBytes);
				throw error;
			}
			const media = Bun.file(dest);
			// ffmpeg follows a playlist whatever it is called, and this copy's entries are unchecked.
			if ((await media.slice(0, HLS_SIGNATURE.length).text()) === HLS_SIGNATURE) {
				throw new Error(`the video of ${post.url} names a playlist without the .m3u8 extension`);
			}
			budget -= media.size;
			return name;
		}
		if (playlists >= MAX_HLS_PLAYLISTS) throw new Error(`the video of ${post.url} names too many playlists`);
		playlists++;
		if (budget <= 0) throw tooLarge(post, maxBytes);
		const { response, url: served } = await fetchMediaFollowing(
			post,
			remote,
			{ headers: { "User-Agent": SOCIAL_USER_AGENT }, signal },
			deps,
		);
		if (!response.ok || !response.body) {
			void response.body?.cancel().catch(() => undefined);
			throw new Error(`${new URL(remote).host} answered HTTP ${response.status} for the playlist`);
		}
		const { bytes } = (await readBoundedBody(response, Math.min(MAX_HLS_PLAYLIST_BYTES, budget) + 1, { signal }))!;
		if (bytes.length > budget) throw tooLarge(post, maxBytes);
		if (bytes.length > MAX_HLS_PLAYLIST_BYTES) throw new Error(`the playlist of ${post.url} is too large`);
		// Charged before its entries are fetched, so a deep or wide manifest runs out of budget before it descends.
		budget -= bytes.length;
		const rewritten: string[] = [];
		for (const line of selectHlsVariant(new TextDecoder().decode(bytes).split(HLS_LINE_END))) {
			if (line.trim() === "") rewritten.push(line);
			// Only a `#` in the first column makes a tag or comment; ffmpeg opens an indented one as an entry.
			else if (!line.startsWith("#")) rewritten.push(await localize(line.trim(), served));
			else rewritten.push(await localizeTagUris(line, uri => localize(uri, served)));
		}
		await Bun.write(dest, rewritten.join("\n"));
		return name;
	};
	return path.join(dir, await localize(url, url));
}

async function fetchJson(url: string, signal: AbortSignal | undefined, deps: SocialVideoDeps): Promise<unknown> {
	const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
	const timeout = AbortSignal.timeout(API_TIMEOUT_MS);
	const response = await fetchImpl(url, {
		headers: { "User-Agent": SOCIAL_USER_AGENT, Accept: "application/json" },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!response.ok) {
		void response.body?.cancel().catch(() => undefined);
		throw new Error(`${new URL(url).host} answered HTTP ${response.status}`);
	}
	return response.json();
}

const FxTwitterSchema = type({
	"tweet?": type({
		"media?": type({
			"videos?": type({
				"url?": "string",
				"variants?": type({ url: "string", "bitrate?": "number", "content_type?": "string" }).array(),
			})
				.array()
				.or("null"),
		}).or("null"),
	}).or("null"),
});

/** The highest-bitrate progressive MP4 of the post's first video, via the FxTwitter API. */
async function xVideoUrl(post: SocialVideoPost, signal: AbortSignal | undefined, deps: SocialVideoDeps) {
	const handle = new URL(post.url).pathname.split("/")[1];
	const parsed = FxTwitterSchema(
		await fetchJson(`https://api.fxtwitter.com/${handle}/status/${post.id}`, signal, deps),
	);
	if (parsed instanceof type.errors) throw new Error(`FxTwitter returned an unexpected post: ${parsed.summary}`);
	const video = parsed.tweet?.media?.videos?.[0];
	if (!video) throw new Error("the post has no video");
	let best: { url: string; bitrate: number } | undefined;
	for (const variant of video.variants ?? []) {
		if (variant.content_type !== "video/mp4") continue;
		const bitrate = variant.bitrate ?? 0;
		if (!best || bitrate > best.bitrate) best = { url: variant.url, bitrate };
	}
	const url = best?.url ?? video.url;
	if (!url) throw new Error("the post's video has no MP4 rendition");
	return url;
}

const RedditVideoSchema = type({ "hls_url?": "string", "fallback_url?": "string" });
const RedditMediaSchema = type({ "reddit_video?": RedditVideoSchema }).or("null");
const RedditPostSchema = type({
	"secure_media?": RedditMediaSchema,
	"media?": RedditMediaSchema,
	"crosspost_parent_list?": type({ "secure_media?": RedditMediaSchema, "media?": RedditMediaSchema }).array(),
});
const RedditListingSchema = type({ data: { children: type({ data: RedditPostSchema }).array() } }).array();

/** The post's Reddit-hosted video, from its post JSON (a crosspost's parent counts). */
async function redditVideo(post: SocialVideoPost, signal: AbortSignal | undefined, deps: SocialVideoDeps) {
	const parsed = RedditListingSchema(
		await fetchJson(`https://www.reddit.com/comments/${post.id}.json?raw_json=1`, signal, deps),
	);
	if (parsed instanceof type.errors) throw new Error(`Reddit returned an unexpected post listing: ${parsed.summary}`);
	const data = parsed[0]?.data.children[0]?.data;
	const parent = data?.crosspost_parent_list?.[0];
	const video =
		data?.secure_media?.reddit_video ??
		data?.media?.reddit_video ??
		parent?.secure_media?.reddit_video ??
		parent?.media?.reddit_video;
	if (!video?.hls_url && !video?.fallback_url) throw new Error("the post has no Reddit-hosted video");
	return video;
}

/**
 * Download a Reddit video. The HLS playlist carries the audio track, so it is
 * remuxed whenever present; the progressive `fallback_url` is video-only on
 * most posts and serves only when no playlist exists.
 */
async function downloadRedditVideo(
	post: SocialVideoPost,
	dir: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
	deps: SocialVideoDeps,
): Promise<string> {
	const video = await redditVideo(post, signal, deps);
	const dest = path.join(dir, "reddit.mp4");
	if (video.hls_url) {
		// Reddit's own media host serves the playlists and everything they name, over https, and every URL and redirect
		// hop is checked before it is requested; ffmpeg then reads only the local copies, so it never opens the network
		// or a file outside them. `allowed_extensions` lets it open the local key files its own copies name.
		// The protocol whitelist cannot tell those copies from other local files: only the rewritten entries keep it
		// inside the directory. `-f hls` keeps it from probing the download as another manifest type, such as DASH.
		// Removed with retries once the remux is done: a segment Windows still holds briefly must not fail the video.
		await using playlists = await TempDir.create(path.join(dir, "hls-"));
		const playlist = await localizeHls(post, mediaUrl(post, video.hls_url), playlists.path(), maxBytes, signal, deps);
		// `-fs` stops one byte past the limit, so an oversized video is detected without writing all of it.
		await (deps.runFfmpeg ?? runFfmpeg)(
			[
				"-protocol_whitelist",
				"file,crypto",
				"-allowed_extensions",
				"ALL",
				"-f",
				"hls",
				"-i",
				playlist,
				"-c",
				"copy",
				"-fs",
				String(maxBytes + 1),
				dest,
			],
			signal,
		);
		if ((await fs.stat(dest)).size > maxBytes) throw tooLarge(post, maxBytes);
		return dest;
	}
	await download(post, mediaUrl(post, video.fallback_url!), dest, maxBytes, signal, deps);
	return dest;
}

/** Let yt-dlp pick and download the post's video into its own subdirectory of `dir`; resolves the file it wrote. */
async function downloadWithYtDlp(
	binary: string,
	post: SocialVideoPost,
	dir: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
	deps: SocialVideoDeps,
): Promise<string> {
	// A fresh directory of its own keeps files an earlier resolver or run left in `dir` out of the budget below.
	const out = await fs.mkdtemp(path.join(dir, "yt-dlp-"));
	// `--max-filesize` trusts `Content-Length` and bounds each track alone, so the directory is measured while yt-dlp
	// and its ffmpeg write, partial files included, and the tree is stopped past the budget. yt-dlp's stages overlap on
	// disk: a merge's tracks stay until the merged file has replaced them, and its ffmpeg postprocessors (the merger,
	// fixups) write `yt-dlp.temp.<ext>` next to their input. Each stage is summed apart and the largest must fit, so
	// the video is measured once, never with the files it is made from.
	const budget = new AbortController();
	const watch = setInterval(async () => {
		const names = await fs.readdir(out).catch(() => [] as string[]);
		let tracks = 0;
		let download = 0;
		let postprocessed = 0;
		await Promise.all(
			names.map(async name => {
				const size = await fs.stat(path.join(out, name)).then(
					stat => stat.size,
					() => 0,
				);
				if (name.includes(YT_DLP_POSTPROCESSOR_INFIX)) postprocessed += size;
				else if (name.startsWith(YT_DLP_TRACK_PREFIX)) tracks += size;
				else download += size;
			}),
		);
		if (Math.max(tracks, download, postprocessed) > maxBytes) budget.abort();
	}, YT_DLP_BUDGET_POLL_MS);
	let stdout: string;
	try {
		stdout = await (deps.runYtDlp ?? runYtDlp)(
			binary,
			[
				"--no-playlist",
				"--no-progress",
				"--no-warnings",
				"--socket-timeout",
				"30",
				"--max-filesize",
				String(maxBytes),
				"-f",
				"b[ext=mp4]/bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b",
				"--merge-output-format",
				"mp4",
				"--no-simulate",
				"--print",
				"after_move:filepath",
				"-o",
				path.join(out, "yt-dlp.%(ext)s"),
				"--",
				post.url,
			],
			signal ? AbortSignal.any([signal, budget.signal]) : budget.signal,
		);
	} catch (error) {
		if (budget.signal.aborted && !signal?.aborted) throw tooLarge(post, maxBytes);
		throw error;
	} finally {
		clearInterval(watch);
	}
	const file = stdout.trim().split("\n").at(-1)?.trim();
	// yt-dlp skips a download over `--max-filesize` and exits 0 without a file.
	const size = file
		? await fs.stat(file).then(
				stat => stat.size,
				() => undefined,
			)
		: undefined;
	if (size === undefined || size > maxBytes) throw tooLarge(post, maxBytes);
	return file!;
}

/**
 * Download the video of `post` into `dir` and return the file path. Tries the
 * platform's keyless resolver first, then yt-dlp when installed; throws a
 * `ToolError` naming every attempt when none produced a video.
 */
export async function resolveSocialVideo(
	post: SocialVideoPost,
	dir: string,
	maxBytes: number,
	signal: AbortSignal | undefined,
	deps: SocialVideoDeps = {},
): Promise<string> {
	const ytDlp = (deps.findYtDlp ?? findYtDlp)();
	if (post.platform === "tiktok" && !ytDlp) {
		throw new ToolError(
			`TikTok video questions need yt-dlp, which was not found on PATH. Install it (${YT_DLP_INSTALL_HINT}) and retry; X and Reddit posts work without it.`,
		);
	}
	const failures: string[] = [];
	const attempt = async (label: string, run: () => Promise<string>): Promise<string | undefined> => {
		try {
			return await run();
		} catch (error) {
			if (error instanceof VideoTooLargeError || signal?.aborted) throw error;
			failures.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	};
	if (post.platform === "x") {
		const file = await attempt("FxTwitter", async () => {
			const dest = path.join(dir, "x.mp4");
			await download(post, mediaUrl(post, await xVideoUrl(post, signal, deps)), dest, maxBytes, signal, deps);
			return dest;
		});
		if (file) return file;
	} else if (post.platform === "reddit") {
		const file = await attempt("Reddit", () => downloadRedditVideo(post, dir, maxBytes, signal, deps));
		if (file) return file;
	}
	if (ytDlp) {
		const file = await attempt("yt-dlp", () => downloadWithYtDlp(ytDlp, post, dir, maxBytes, signal, deps));
		if (file) return file;
	}
	const hint = ytDlp ? "" : ` Installing yt-dlp (${YT_DLP_INSTALL_HINT}) adds a fallback resolver.`;
	throw new ToolError(`Could not get the video of ${post.url} (${failures.join("; ")}).${hint}`);
}
