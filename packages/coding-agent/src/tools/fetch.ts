import { repairCollapsedScheme, tryExtractEmbeddedUrlSelector } from "./details/fetch";
import type { ReadUrlToolDetails } from "./details/fetch";
import type { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { getEnvApiKey, type ImageContent, type TextContent } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { resolveXaiBaseUrl, XAI_DEFAULT_BASE_URL } from "@oh-my-pi/pi-ai/providers/xai-base-url";
import { notebookToEditableText, type ReaderRemoteBackend } from "@oh-my-pi/pi-natives";
import { $env, errorMessage, formatBytes, openSqliteReader, ptree, USER_AGENT } from "@oh-my-pi/pi-utils";
import {
	type ArchiveFormat,
	formatArchiveEntryLines,
	listArchiveRoot,
	openArchive,
	parseArchivePathCandidates,
	sniffArchiveFormat,
} from "@oh-my-pi/pi-utils/ar";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { Settings } from "../config/settings";
import type { ToolSession } from "../sdk";
import { URL_SEARCH_DIR } from "../session/artifacts-dir-entries";
import { DEFAULT_MAX_BYTES, truncateHead, truncateHeadBytes } from "./streaming-output";
import { webpExclusionForModel } from "../utils/image-input";
import { formatDimensionNote, resizeImage } from "../utils/image-resize";
import { resolveGitlabApiToken } from "../utils/gitlab";
import { redactUrlForLog } from "../utils/redact-url";
import { isAudioPath } from "../utils/audio-preview";
import { isVideoPath } from "../utils/video-preview";
import { CONVERTIBLE_EXTENSIONS } from "../utils/markit";
import { formatSandboxCallDenial } from "../sandbox/gate";
import type { SandboxAccessDenial } from "../sandbox/runtime";
import { containingSandbox, outsideContainedFileAccess } from "../sandbox/file-access";
import { configuredFirecrawlBaseUrl, findFirecrawlApiKey } from "../web/firecrawl";
import { HostUndecided, primaryRequest, type RequestHostGuard, withRequestHostGuard } from "../web/host-guard";
import { findParallelApiKey } from "../web/parallel";
import { type ReadOutput, readUrl } from "../web/read";
import { decodeBody } from "../web/response-body";
import type { RenderResult } from "../web/scrapers/types";
import { finalizeOutput, MAX_BYTES } from "../web/scrapers/types";
import { convertWithMarkit, fetchBinary } from "../web/scrapers/utils";
import { findCredential } from "../web/search/providers/utils";
import { xaiModelChain } from "../web/search/providers/xai";
import { parseXUrl } from "../web/x";
import { cfgBrowserEnabled } from "./browser/settings";
import { applyListLimit } from "./list-limit";
import { parseTailCount, type ResolvedExternalSearchUrl } from "./path-utils";
import { parseLineRanges } from "./line-ranges";
import { isReadableUrlPath } from "./details/read";
import { executeJsonQuery } from "./read-json";
import { isRawSelector, type ParsedSelector } from "./read-selector";
import { listTables, looksLikeSqlite, renderTableList } from "./sqlite-reader";
import { ToolAbortError, ToolError } from "./tool-errors";
import { toolResult } from "./tool-result";
import { clampTimeout } from "./tool-timeouts";

import { cfgFetchEnabled, cfgToolsMaxTimeout } from "./settings";
import { cfgProvidersFetch, cfgProvidersWebKeyless } from "../session/settings";

const FETCH_DEFAULT_MAX_LINES = 300;
// One MIME per markit converter (pdf, docx, pptx, xlsx, epub), with the extension markit dispatches on.
// Legacy `application/msword`, `application/vnd.ms-*`, and `application/rtf` are intentionally absent:
// markit has no converter for them.
const CONVERTIBLE_MIME_EXTENSIONS = new Map([
	["application/pdf", ".pdf"],
	["application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"],
	["application/vnd.openxmlformats-officedocument.presentationml.presentation", ".pptx"],
	["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xlsx"],
	["application/epub+zip", ".epub"],
]);
const SQLITE_MIMES = new Set([
	"application/vnd.sqlite3",
	"application/x-sqlite3",
	"application/sqlite3",
	"application/sqlite",
]);
const SQLITE_EXTENSIONS = new Set([".sqlite", ".sqlite3", ".db", ".db3"]);
/** Archive formats by the MIME types and extensions that hint them, in match priority. */
const ARCHIVE_FORMAT_HINTS: [ArchiveFormat, string[]][] = [
	["zip", [".zip", "application/zip", "application/x-zip-compressed"]],
	["tar", [".tar", "application/x-tar", "application/tar"]],
	["tar.gz", [".tar.gz", ".tgz", ".gz", "application/gzip", "application/x-gzip"]],
];
const IMAGE_MIME_BY_EXTENSION = new Map([
	[".png", "image/png"],
	[".jpg", "image/jpeg"],
	[".jpeg", "image/jpeg"],
	[".gif", "image/gif"],
	[".webp", "image/webp"],
]);
/** MIME types that say nothing about the body, so its extension decides. */
const GENERIC_MIMES = new Set(["", "application/octet-stream", "binary/octet-stream", "unknown"]);
const MEDIA_EXTENSION_BY_MIME = new Map([
	["video/mp4", ".mp4"],
	["video/webm", ".webm"],
	["video/quicktime", ".mov"],
	["video/x-matroska", ".mkv"],
	["audio/mpeg", ".mp3"],
	["audio/mp3", ".mp3"],
	["audio/wav", ".wav"],
	["audio/x-wav", ".wav"],
	["audio/mp4", ".m4a"],
	["audio/x-m4a", ".m4a"],
	["audio/ogg", ".ogg"],
	["audio/flac", ".flac"],
	["audio/x-flac", ".flac"],
	["audio/aac", ".aac"],
]);
const INLINE_IMAGE_MIMES = new Set(IMAGE_MIME_BY_EXTENSION.values());
const MAX_INLINE_IMAGE_SOURCE_BYTES = 20 * 1024 * 1024;
const MAX_INLINE_IMAGE_OUTPUT_BYTES = 300 * 1024;
const BINARY_SAMPLE_CHARS = 4096;
const URL_LIST_LIMIT = 500;

interface FetchImagePayload {
	data: string;
	mimeType: string;
}

/** Audio or video to download; without it a body of that kind is only named. */
export interface FetchMediaKinds {
	audio: boolean;
	video: boolean;
}

/** A downloaded audio or video body, for the file reader to handle like a local file. */
export interface FetchedMedia {
	bytes: Uint8Array;
	/** File extension of the container, with the dot. */
	extension: string;
}

type FetchRenderResult = RenderResult & {
	image?: FetchImagePayload;
	media?: FetchedMedia;
	/** jq filter whose output `content` is. */
	jsonFilter?: string;
};

/** The request identity every rendered result carries. */
type ResultBase = Pick<RenderResult, "url" | "finalUrl" | "fetchedAt" | "notes">;

interface RenderContext {
	session: ToolSession;
	raw: boolean;
	timeout: number;
	signal: AbortSignal | undefined;
	media?: FetchMediaKinds;
}

function result(
	base: ResultBase,
	contentType: string,
	method: string,
	content: string,
	truncated = false,
): FetchRenderResult {
	return { ...base, contentType, method, content, truncated };
}

function binaryResult(base: ResultBase, mime: string, method: string, content: string): FetchRenderResult {
	return result(base, mime || "application/octet-stream", method, finalizeOutput(content));
}

// URL line selectors mirror the file form: `:50`, `:50-100`, `:50+150`, `:5-10,20-30`, `:-60`,
// `:raw`, or `:raw:N-M` / `:N-M:raw` to combine raw mode with a range. If a URL would otherwise
// look like `host:port`, add a trailing slash before the selector (e.g. `https://example.com/:80`
// to read line 80 of the document at `https://example.com/`).

/** A readable external URL split from its trailing read selector. */
export interface ParsedReadUrlTarget {
	path: string;
	sel: ParsedSelector;
}

export function parseReadUrlTarget(readPath: string): ParsedReadUrlTarget | null {
	const repaired = repairCollapsedScheme(readPath);
	const embedded = tryExtractEmbeddedUrlSelector(repaired);
	const urlPath = embedded?.path ?? repaired;
	if (!isReadableUrlPath(urlPath)) return null;

	const tokens = embedded?.sels ?? [];
	const raw = tokens.some(token => token.toLowerCase() === "raw");
	const [token, extra] = tokens.filter(token => token.toLowerCase() !== "raw");
	if (extra !== undefined) {
		throw new ToolError(`URL selector has multiple range groups; combine them with commas (e.g. \`:5-10,20-30\`).`);
	}
	if (token === undefined) return { path: urlPath, sel: raw ? { kind: "raw" } : { kind: "none" } };
	const ranges = parseLineRanges(token);
	if (ranges) return { path: urlPath, sel: { kind: "lines", ranges, raw } };
	const count = parseTailCount(token);
	if (count === null) throw new ToolError(`Invalid URL line selector: ${token}`);
	return { path: urlPath, sel: { kind: "tail", count, raw } };
}

/** Normalize MIME type (lowercase, strip charset/params). */
function normalizeMime(contentType: string): string {
	return contentType.split(";")[0].trim().toLowerCase();
}

function getFilenameExtensionHint(filename: string): string {
	const lower = filename.toLowerCase();
	if (lower.endsWith(".tar.gz")) return ".tar.gz";
	// An RFC 2047 encoded-word filename (`=?utf-8?Q?report.pdf?=`) ends in `?=`, not in its extension.
	const ext = path.extname(lower.endsWith("?=") ? lower.slice(0, -2) : lower);
	return /^\.[a-z0-9]+$/.test(ext) ? ext : "";
}

/** Extension from the Content-Disposition filename, else from the URL path. */
function getExtensionHint(url: string, contentDisposition?: string): string {
	const filename = contentDisposition?.match(/filename[*]?=["']?([^"';\n]+)/i)?.[1];
	const ext = filename ? getFilenameExtensionHint(filename) : "";
	if (ext) return ext;
	try {
		return getFilenameExtensionHint(new URL(url).pathname);
	} catch {
		return "";
	}
}

/**
 * The extension markit converts a payload as: the URL's or filename's when it names a convertible format,
 * else the one its MIME type stands for, else `.pdf` for bytes starting with the PDF magic. Undefined when
 * the payload is no convertible document.
 */
function markitExtension(mime: string, extensionHint: string, bytes: Uint8Array): string | undefined {
	if (CONVERTIBLE_EXTENSIONS.has(extensionHint)) return extensionHint;
	const byMime = CONVERTIBLE_MIME_EXTENSIONS.get(mime);
	if (byMime) return byMime;
	// `%PDF-`: a PDF served as octet-stream from an extensionless URL.
	return Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 5)).toString("latin1") === "%PDF-"
		? ".pdf"
		: undefined;
}

function resolveImageMimeType(mime: string, extensionHint: string): string | null {
	if (mime.startsWith("image/")) return mime;
	return GENERIC_MIMES.has(mime) ? (IMAGE_MIME_BY_EXTENSION.get(extensionHint) ?? null) : null;
}

function archiveFormatHint(mime: string, extensionHint: string): ArchiveFormat | undefined {
	return ARCHIVE_FORMAT_HINTS.find(([, hints]) => hints.includes(extensionHint) || hints.includes(mime))?.[0];
}

/** File extension of an audio or video body `wanted` asks for, by its MIME type, or by its URL when that says little. */
function mediaExtension(mime: string, extensionHint: string, wanted: FetchMediaKinds | undefined): string | undefined {
	const labeled = mime.startsWith("audio/") || mime.startsWith("video/");
	if (!wanted || (!labeled && !GENERIC_MIMES.has(mime))) return undefined;
	const file = `file${extensionHint}`;
	const extension =
		MEDIA_EXTENSION_BY_MIME.get(mime) ?? (isVideoPath(file) || isAudioPath(file) ? extensionHint : undefined);
	if (!extension) return undefined;
	const isVideo = labeled ? mime.startsWith("video/") : isVideoPath(file);
	return (isVideo ? wanted.video : wanted.audio) ? extension : undefined;
}

/** Audio and video have no converter; one nobody asked for is reported by its MIME type, not downloaded. */
function shouldSkipBodyDownload(contentType: string, url: string, wanted: FetchMediaKinds | undefined): boolean {
	const mime = normalizeMime(contentType);
	if (!mime.startsWith("audio/") && !mime.startsWith("video/")) return false;
	return mediaExtension(mime, getExtensionHint(url), wanted) === undefined;
}

function sampleLooksBinary(text: string): boolean {
	const limit = Math.min(text.length, BINARY_SAMPLE_CHARS);
	let replacementCount = 0;
	for (let index = 0; index < limit; index++) {
		const code = text.charCodeAt(index);
		if (code === 0) return true;
		if (code === 0xfffd) replacementCount++;
	}
	return replacementCount >= 3 && replacementCount / limit > 0.01;
}

function buildBinaryNotice(finalUrl: string, mime: string, byteLength?: number, notes?: readonly string[]): string {
	const size = byteLength === undefined ? "unknown size" : formatBytes(byteLength);
	// Why no text came out (a refused download, a failed conversion) belongs with the notice: a ranged read shows no notes.
	const failure = notes?.filter(note => /failed|no usable output/i.test(note)).at(-1);
	return `[Binary content: ${mime || "application/octet-stream"}, ${size}${failure ? `; ${failure}` : ""}] ${finalUrl}`;
}

async function remoteReaderOptions(settings: Settings) {
	const storage = settings.getStorage();
	const provider = cfgProvidersFetch.get(settings);
	const remote: ReaderRemoteBackend[] = [];
	const [parallelKey, firecrawlKey, jinaCredential] = await Promise.all([
		findParallelApiKey(storage),
		findFirecrawlApiKey(storage),
		findCredential(storage, getEnvApiKey("jina"), "jina"),
	]);
	if (parallelKey) remote.push({ kind: "parallel", apiKey: parallelKey });
	if (firecrawlKey) remote.push({ kind: "firecrawl", apiKey: firecrawlKey, baseUrl: configuredFirecrawlBaseUrl() });
	const jinaKey = jinaCredential?.trim() || undefined;
	if (jinaKey || cfgProvidersWebKeyless.get(settings)) remote.push({ kind: "jina", apiKey: jinaKey });
	const preferredIndex = remote.findIndex(({ kind }) => kind === provider);
	if (preferredIndex > 0) remote.unshift(...remote.splice(preferredIndex, 1));
	return { remote, preferRemote: provider !== "auto" && provider !== "local" };
}

/** Matches the hosts the native reader's GitLab handler serves (`crates/web/src/sites/gitlab.rs`). */
function isGitlabComUrl(url: string): boolean {
	try {
		return new URL(url).hostname === "gitlab.com";
	} catch {
		return false;
	}
}

/**
 * Settings and credentials the native reader's site handlers read: the GitHub token, the GitLab token for
 * gitlab.com URLs, the `providers.fetch` preference (YouTube prefers Parallel under `auto`/`parallel`), and for X URLs
 * the resolved Grok request target.
 */
async function siteReaderOptions(url: string, { session, signal, timeout }: RenderContext) {
	const siteCredentials: { site: string; token: string }[] = [];
	const githubToken = $env.GITHUB_TOKEN || $env.GH_TOKEN;
	if (githubToken) siteCredentials.push({ site: "github", token: githubToken });
	// The GitLab handler calls gitlab.com's API; without a token every read spends the per-IP unauthenticated budget
	// (HTTP 429 `unauthenticated_traffic_per_ip`) and private projects read as missing.
	if (isGitlabComUrl(url)) {
		const gitlabToken = await resolveGitlabApiToken("gitlab.com", { signal, timeoutMs: timeout * 1000 });
		if (gitlabToken) siteCredentials.push({ site: "gitlab", token: gitlabToken });
	}
	const siteSettings: { key: string; value: string }[] = [
		{ key: "providers.fetch", value: cfgProvidersFetch.get(session.settings) },
	];
	const x = await resolveXReader(url, session, signal);
	if (x) {
		siteCredentials.push({ site: "x", token: x.token });
		siteSettings.push(
			{ key: "x.model", value: x.model },
			{ key: "x.provider", value: x.provider },
			{ key: "x.baseUrl", value: x.baseUrl },
		);
		for (const name in x.headers) siteSettings.push({ key: `x.header.${name}`, value: x.headers[name] });
	}
	return { siteCredentials, siteSettings };
}

/**
 * The Grok model, bearer, base URL and extra headers for reading an X URL: the first model of
 * {@link xaiModelChain} whose credential resolves (an API key or a refreshed OAuth access token),
 * never sending official xAI OAuth credentials to a custom endpoint. Under `--offline` only models on
 * the session model's provider qualify. `undefined` for other URLs, without a model registry, without
 * usable xAI credentials, and offline when no candidate is on the session model's provider.
 */
async function resolveXReader(url: string, session: ToolSession, signal: AbortSignal | undefined) {
	const { settings, modelRegistry } = session;
	if (!modelRegistry) return undefined;
	const target = parseXUrl(url);
	if (!target || target.kind === "unsupported") return undefined;
	const offline = cfgOffline.get(settings);
	const sessionProvider = session.getActiveModel?.()?.provider;
	for (const model of xaiModelChain(modelRegistry, settings)) {
		if (model.provider !== "xai" && model.provider !== "xai-oauth") continue;
		if (offline && model.provider !== sessionProvider) continue;
		const customEndpoint = model.baseUrl.replace(/\/+$/, "") !== XAI_DEFAULT_BASE_URL;
		const origin = modelRegistry.authStorage.keys.source(model.provider)?.kind;
		const officialOAuthCredential =
			model.provider === "xai-oauth" &&
			!modelRegistry.hasCommandBackedApiKey(model.provider) &&
			(origin === "oauth" || origin === "env");
		if (customEndpoint && officialOAuthCredential) continue;
		try {
			const token = await resolveApiKeyOnce(modelRegistry.resolver(model), signal);
			if (!token) continue;
			const baseUrl = officialOAuthCredential
				? model.baseUrl
				: (resolveXaiBaseUrl(model.provider, model.baseUrl, token) ?? model.baseUrl);
			const headers = (await modelRegistry.resolveModelHeaders(model, signal)) ?? {};
			return { token, model: model.id, provider: model.provider, baseUrl, headers };
		} catch {
			if (signal?.aborted) throw new ToolAbortError();
		}
	}
	return undefined;
}

async function renderSqlitePayload(bytes: Uint8Array): Promise<string> {
	const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-url-sqlite-"));
	let db: Database | null = null;
	try {
		const tempPath = path.join(tempDir, "payload.sqlite");
		await Bun.write(tempPath, bytes);
		db = openSqliteReader(tempPath);
		return renderTableList(applyListLimit(listTables(db), { limit: URL_LIST_LIMIT }).items);
	} finally {
		db?.close();
		await fs.rm(tempDir, { recursive: true, force: true });
	}
}

/** Render a binary body as a notebook, SQLite table list or archive listing, else a binary notice. */
async function renderBinaryPayload(
	base: ResultBase,
	mime: string,
	extHint: string,
	bytes: Uint8Array,
): Promise<FetchRenderResult> {
	let renderer: { method: string; label: string; render: () => Promise<string> } | undefined;
	if (mime === "application/x-ipynb+json" || extHint === ".ipynb") {
		renderer = {
			method: "notebook",
			label: "Notebook",
			render: async () => {
				// Match Bun.file().text(): a UTF-16LE BOM overrides the default UTF-8 encoding.
				const text =
					bytes[0] === 0xff && bytes[1] === 0xfe
						? Buffer.from(bytes.buffer, bytes.byteOffset + 2, bytes.byteLength - 2).toString("utf16le")
						: new TextDecoder().decode(bytes);
				return notebookToEditableText(text, base.finalUrl);
			},
		};
	} else if (SQLITE_MIMES.has(mime) || SQLITE_EXTENSIONS.has(extHint) || looksLikeSqlite(bytes)) {
		renderer = { method: "sqlite", label: "SQLite", render: () => renderSqlitePayload(bytes) };
	} else {
		const format =
			archiveFormatHint(mime, extHint) ??
			(markitExtension(mime, extHint, bytes) ? undefined : sniffArchiveFormat(bytes));
		if (format) {
			renderer = {
				method: "archive",
				label: "Archive",
				render: () => listArchiveRoot(bytes, format, { limit: URL_LIST_LIMIT }),
			};
		}
	}
	if (renderer) {
		try {
			return binaryResult(base, mime, renderer.method, await renderer.render());
		} catch (error) {
			base.notes.push(`${renderer.label} rendering failed: ${errorMessage(error)}`);
		}
	}
	return binaryResult(base, mime, "binary", buildBinaryNotice(base.finalUrl, mime, bytes.byteLength, base.notes));
}

/** Fetch a URL through the native reader and render it to text (or an inline image). */
async function renderUrl(url: string, ctx: RenderContext): Promise<FetchRenderResult> {
	const { session, raw, timeout, signal } = ctx;
	const excludeWebP = webpExclusionForModel(session.getActiveModel?.());
	const fetchedAt = new Date().toISOString();
	if (signal?.aborted) throw new ToolAbortError();

	if (url.startsWith("pi-internal://")) {
		const notes = ["Internal protocol URL - no external content"];
		return result({ url, finalUrl: url, fetchedAt, notes }, "text/plain", "internal", "");
	}

	url = repairCollapsedScheme(url);
	if (!/^https?:\/\//i.test(url)) url = `https://${url}`;

	const output = await readUrl(url, {
		raw,
		// The whole visible page, not the reader's main-content guess: measured on LexBench-Web-Fetch, auto
		// selection kept 8/30 pages' required content, full 18/30.
		mode: raw ? undefined : "full",
		hidden: "reachable",
		browser: !raw && cfgBrowserEnabled.get(session.settings),
		sites: !raw,
		apiUserAgent: USER_AGENT,
		nowMs: Date.now(),
		...(!raw && (await siteReaderOptions(url, ctx))),
		...(!raw && (await remoteReaderOptions(session.settings))),
		timeoutMs: timeout * 1000,
		signal,
		fetch: session.fetch,
		skipBody: contentType => shouldSkipBodyDownload(contentType, url, ctx.media),
	});
	const base: ResultBase = { url, finalUrl: output.url || url, fetchedAt, notes: output.notes };
	const contentType = output.responseHeaders.find(({ name }) => name.toLowerCase() === "content-type")?.value;
	const mime = normalizeMime(output.contentType ?? contentType ?? "") || "unknown";
	if (output.status === 204) {
		return result({ ...base, notes: [...base.notes, "HTTP 204 No Content"] }, mime, "no-content", "");
	}
	if (output.kind === "blob") return renderBlob(base, output, ctx, { excludeWebP });
	const wall = output.verdict === "wall";
	if (output.kind === "failed" || (wall && !raw)) {
		// The reader's notes already name the failure: HTTP status, wall and transport cause.
		const status = output.status ?? 0;
		const challenge = wall && status >= 200 && status < 300;
		return result(base, mime, challenge ? "blocked" : "failed", "");
	}
	const content = raw ? (output.content ?? "") : finalizeOutput(output.content ?? "");
	return result(base, mime, output.strategy ?? (raw ? "raw" : "local"), content, output.truncated ?? false);
}

async function renderBlob(
	base: ResultBase,
	output: ReadOutput,
	ctx: RenderContext,
	{ excludeWebP }: { excludeWebP?: true },
): Promise<FetchRenderResult> {
	const { finalUrl, notes } = base;
	const mime = normalizeMime(output.mime ?? "");
	const bytes = output.bytes;
	if (!bytes || output.truncated || (bytes.byteLength === 0 && shouldSkipBodyDownload(mime, finalUrl, ctx.media))) {
		const notice = binaryResult(base, mime, "binary", buildBinaryNotice(finalUrl, mime));
		return { ...notice, truncated: output.truncated ?? false };
	}
	const disposition = output.responseHeaders.find(header => header.name.toLowerCase() === "content-disposition");
	const extHint = getExtensionHint(finalUrl, disposition?.value) || output.extension || "";
	const imageMimeType = resolveImageMimeType(mime, extHint);
	if (imageMimeType && INLINE_IMAGE_MIMES.has(imageMimeType)) {
		const oversized = (note: string) => {
			notes.push(note);
			const content = `Fetched image content (${imageMimeType}), but it is too large to inline render.`;
			return binaryResult(base, imageMimeType, "image-too-large", content);
		};
		if (bytes.byteLength > MAX_INLINE_IMAGE_SOURCE_BYTES) {
			return oversized(
				`Image exceeds inline source limit (${bytes.byteLength} bytes > ${MAX_INLINE_IMAGE_SOURCE_BYTES} bytes)`,
			);
		}
		const resized = await resizeImage(
			{
				type: "image",
				data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toBase64(),
				mimeType: imageMimeType,
			},
			{
				maxBytes: MAX_INLINE_IMAGE_OUTPUT_BYTES,
				excludeWebP,
			},
		);
		if (!(resized.originalWidth > 0 && resized.originalHeight > 0 && resized.width > 0 && resized.height > 0)) {
			notes.push(`Fetched payload could not be decoded as ${imageMimeType}; returning text metadata only`);
			const content = `Fetched payload was labeled ${imageMimeType}, but bytes were not a valid image.`;
			return binaryResult(base, imageMimeType, "image-invalid", content);
		}
		if (resized.buffer.length > MAX_INLINE_IMAGE_OUTPUT_BYTES) {
			return oversized(
				`Image exceeds inline output limit after resize (${resized.buffer.length} bytes > ${MAX_INLINE_IMAGE_OUTPUT_BYTES} bytes)`,
			);
		}
		const dimensions = formatDimensionNote(resized);
		const content = `Fetched image content (${resized.mimeType}).${dimensions ? `\n${dimensions}` : ""}`;
		return {
			...binaryResult(base, resized.mimeType, "image", content),
			image: { data: resized.data, mimeType: resized.mimeType },
		};
	}
	const extension = mediaExtension(mime, extHint, ctx.media);
	if (extension) {
		const notice = buildBinaryNotice(finalUrl, mime, bytes.byteLength);
		return { ...binaryResult(base, mime, "binary", notice), media: { bytes, extension } };
	}
	const markitExt = imageMimeType ? undefined : markitExtension(mime, extHint, bytes);
	if (imageMimeType) {
		notes.push(
			`Image MIME type ${imageMimeType} is unsupported for inline model serialization; returning text metadata only`,
		);
	} else if (markitExt) {
		const converted = await convertWithMarkit(bytes, markitExt, ctx.timeout, ctx.signal);
		if (converted.ok && converted.content.trim().length > 50) {
			notes.push("Converted with markit");
			return binaryResult(base, mime, "markit", converted.content);
		}
		notes.push(
			converted.ok
				? "markit conversion produced no usable output"
				: converted.error
					? `markit conversion failed: ${converted.error}`
					: "markit conversion failed",
		);
	}
	return renderBinaryPayload(base, mime, extHint, bytes);
}

export interface ReadUrlEntry {
	artifactId?: string;
	artifactPath?: string;
	details: ReadUrlToolDetails;
	image?: FetchImagePayload;
	media?: FetchedMedia;
	output: string;
	content: string;
	/** jq filter whose output `content` is. */
	jsonFilter?: string;
}

async function persistReadUrlArtifact(
	session: ToolSession,
	output: string,
): Promise<{ id?: string; path?: string } | undefined> {
	const artifact = await session.allocateOutputArtifact?.();
	if (!artifact?.path) return undefined;
	await Bun.write(artifact.path, output);
	return artifact;
}

/**
 * The sandbox's network policy for every host a read contacts, the URL's own included: the host is checked
 * like a `host` subject of the call, then, as the egress proxy does, the addresses an allowed name resolves
 * to. A refusal carries the sandbox's call-denial text naming `toolName`. A name that does not resolve
 * (within `timeoutSeconds`) or a cancelled `signal` is no refusal: the request fails as a transport error
 * or the read aborts. `undefined` unless the sandbox is active with a network mode in force that limits
 * hosts (no backend under `fallback: warn` admits every host, as `allow` does), so requests go out as always.
 */
async function sandboxHostGuard(
	session: ToolSession,
	toolName: string,
	signal: AbortSignal | undefined,
	timeoutSeconds: number,
): Promise<RequestHostGuard | undefined> {
	const runtime = await containingSandbox(session.cwd, { settings: session.settings, throwWhenBlocked: false });
	const status = runtime?.status();
	if (!runtime || status?.state !== "active" || status.network === "allow") return undefined;
	return async host => {
		let denial: SandboxAccessDenial | undefined = runtime.accessDenial([{ kind: "host", target: host }]);
		if (denial === undefined) {
			try {
				denial = await runtime.addressDenial(host, ptree.combineSignals(signal, timeoutSeconds * 1000));
			} catch (error) {
				// `addressDenial` rejects with an `Error` only; a cancelled read is reported by the request that fails,
				// which checks its own signal.
				throw new HostUndecided(error as Error);
			}
		}
		if (denial === undefined) return;
		const requestTool = session.isToolActive?.("sandbox_request") === true;
		throw new ToolError(formatSandboxCallDenial(toolName, denial, requestTool));
	};
}

/**
 * Fetch and render a URL for a read or search operation. `toolName` is the calling tool, named in a sandbox
 * refusal of a host the read reaches.
 */
export async function fetchReadUrl(
	session: ToolSession,
	params: { path: string; raw?: boolean },
	signal?: AbortSignal,
	options?: { ensureArtifact?: boolean; media?: FetchMediaKinds; toolName?: string },
): Promise<ReadUrlEntry> {
	const { path: url, raw = false } = params;
	const timeout = clampTimeout("fetch", 30, cfgToolsMaxTimeout.get(session.settings));
	if (signal?.aborted) throw new ToolAbortError();

	const ctx: RenderContext = { session, raw, timeout, signal, media: raw ? undefined : options?.media };
	// Every request the read makes passes the sandbox's network policy, the URL's own included: the call's
	// subjects are only an early refusal, and execution may fetch hosts they missed.
	const guarded = await withRequestHostGuard(
		await sandboxHostGuard(session, options?.toolName ?? "read", signal, timeout),
		async () =>
			(raw ? null : ((await renderUrlArchiveMember(url, ctx)) ?? (await renderUrlJsonQuery(url, ctx)))) ??
			(await renderUrl(url, ctx)),
	);
	let result = guarded.result;
	if (guarded.skipped.length > 0) result = { ...result, notes: [...result.notes, ...guarded.skipped] };
	if (result.truncated) {
		const cutNote = `Response body exceeded ${formatBytes(MAX_BYTES)} and was cut mid-stream; content is incomplete`;
		result = { ...result, notes: [...result.notes, cutNote] };
	}
	const notes = result.notes.length > 0 ? `Notes: ${result.notes.join("; ")}\n` : "";
	// A raw read shows the body alone, unless there is none: a failed or empty response keeps its
	// status header so the HTTP status and failure notes are not lost.
	const output =
		raw && result.content !== "" && !isFailedReadUrlMethod(result.method)
			? result.content
			: `URL: ${result.finalUrl}\nContent-Type: ${result.contentType}\nMethod: ${result.method}\n${notes}\n---\n\n${result.content}`;
	const artifact = options?.ensureArtifact ? await persistReadUrlArtifact(session, output) : undefined;

	return {
		artifactId: artifact?.id,
		artifactPath: artifact?.path,
		details: {
			kind: "url",
			url: result.url,
			finalUrl: result.finalUrl,
			contentType: result.contentType,
			method: result.method,
			raw: raw || undefined,
			truncated: result.truncated,
			notes: result.notes,
		},
		image: result.image,
		media: result.media,
		output,
		content: result.content,
		jsonFilter: result.jsonFilter,
	};
}

/** A `q` that reads as a jq filter (`.items[0]`, `[.[] | .id]`, `keys`) rather than a search term. */
const JQ_FILTER_RE =
	/^\s*(?:\.|\[|\{|(?:keys|length|to_entries|paths|first|last|add|flatten)\b|(?:map|select|has|sort_by|group_by)\()/;

/**
 * An http(s) URL whose `q` is a jq filter (`https://api.example.com/items.json?q=.items[0]`): the filter runs over
 * the JSON the URL without it returns, as `?q=` does on local files. Null when `q` is no filter or the response is
 * no JSON, so the URL is fetched as written, `q` and all.
 */
async function renderUrlJsonQuery(url: string, ctx: RenderContext): Promise<FetchRenderResult | null> {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	// Percent-decoded only, never form-decoded: jq's `+` stays a `+`.
	const pairs = parsed.search.slice(1).split("&");
	const index = pairs.findIndex(pair => pair.startsWith("q="));
	if (index === -1) return null;
	let query = pairs[index].slice(2);
	try {
		query = decodeURIComponent(query);
	} catch {
		// A filter with a bare `%` (jq modulo) is not valid percent-encoding; take it verbatim.
	}
	if (!JQ_FILTER_RE.test(query)) return null;
	pairs.splice(index, 1);
	parsed.search = pairs.length > 0 ? `?${pairs.join("&")}` : "";
	const result = await renderUrl(parsed.href, ctx);
	if (!result.contentType.includes("json")) return null;
	if (isFailedReadUrlMethod(result.method)) return result;
	const scratch = path.join(os.tmpdir(), `omp-url-json-${crypto.randomUUID()}.json`);
	await Bun.write(scratch, result.content);
	try {
		const content = await executeJsonQuery(scratch, { query, raw: false, compact: false }, ctx.signal);
		return {
			...result,
			url,
			content,
			jsonFilter: query,
			notes: [...result.notes, `Applied jq filter ${query} to ${parsed.href}`],
		};
	} finally {
		await fs.rm(scratch, { force: true });
	}
}

/**
 * A member of an archive URL (`https://…/pkg.whl:pkg/__init__.py`, `…/src.tar.gz:dir/`), read from the downloaded
 * archive as local archives are: a file's text, or a directory's listing. Null when the URL names no member or the
 * download is no archive, so the URL is fetched as written.
 */
async function renderUrlArchiveMember(url: string, ctx: RenderContext): Promise<FetchRenderResult | null> {
	const candidate = parseArchivePathCandidates(url).find(
		entry => entry.subPath !== "" && isReadableUrlPath(entry.archivePath),
	);
	if (!candidate) return null;
	const { archivePath: archiveUrl, subPath } = candidate;
	// The archive is the read: a refusal of its host (or of a redirect's) fails the read.
	const binary = await primaryRequest(() => fetchBinary(archiveUrl, ctx.timeout, ctx.signal));
	if (!binary.ok) return null;
	const format =
		sniffArchiveFormat(binary.buffer) ??
		archiveFormatHint(
			normalizeMime(binary.contentType ?? ""),
			getExtensionHint(archiveUrl, binary.contentDisposition),
		);
	if (!format) return null;
	const archive = await openArchive({ bytes: binary.buffer, format });
	const node = archive.getNode(subPath);
	if (!node) throw new ToolError(`${archiveUrl} has no member ${JSON.stringify(subPath)}.`);
	const base: ResultBase = {
		url,
		finalUrl: url,
		fetchedAt: new Date().toISOString(),
		notes: [`Read archive member ${subPath} of ${archiveUrl}`],
	};
	if (node.isDirectory) {
		const lines = formatArchiveEntryLines(archive.listDirectory(subPath));
		return result(base, "text/plain", "archive", lines.length > 0 ? lines.join("\n") : "(empty archive directory)");
	}
	const file = await archive.readFile(subPath);
	const text = decodeBody(Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength), "text/plain");
	if (!sampleLooksBinary(text)) return result(base, "text/plain", "archive", text);
	const octet = "application/octet-stream";
	return result(base, octet, "archive", buildBinaryNotice(url, octet, file.size));
}

/**
 * Save the rendered text of an external URL entry of a search to a local file; undefined when the entry is no
 * readable URL. `toolName` is the calling tool, named in a sandbox refusal of a host the read reaches.
 */
export async function materializeSearchUrl(
	session: ToolSession,
	rawPath: string,
	signal: AbortSignal | undefined,
	toolName: string,
): Promise<ResolvedExternalSearchUrl | undefined> {
	const target = parseReadUrlTarget(rawPath);
	if (!target) return undefined;
	if (!cfgFetchEnabled.get(session.settings)) throw new ToolError("URL reads are disabled by settings.");
	const { path: url } = target;
	const raw = isRawSelector(target.sel);
	const name = redactUrlForLog(/^https?:\/\//i.test(url) ? url : `https://${url}`, "omit") + (raw ? ":raw" : "");
	const { content, details, jsonFilter = "" } = await fetchReadUrl(session, { path: url, raw }, signal, { toolName });
	// A failed fetch is not an empty document: searching it would report a false miss.
	if (isFailedReadUrlMethod(details.method)) {
		const reason = details.notes.join("; ").replace(/https?:\/\/[^\s]+/gi, match => redactUrlForLog(match, "omit"));
		throw new ToolError(`Cannot search ${name}: ${reason || "the fetch failed"}`);
	}
	// Without a session file there is no artifacts dir; a per-process temp dir still gives grep a file.
	const root = session.getArtifactsDir?.();
	const dir = root ? path.join(root, URL_SEARCH_DIR) : path.join(os.tmpdir(), "omp-url-search", String(process.pid));
	await fs.mkdir(dir, { recursive: true });
	// One file per URL the fetch ended at and jq filter over it.
	const hash = Bun.hash(`${raw ? "raw" : "rendered"}:${jsonFilter}:${details.finalUrl}`).toString(36);
	const ext = getExtensionHint(details.finalUrl);
	const sourcePath = path.resolve(dir, `${hash}${/^\.[a-z0-9][a-z0-9+.-]{0,15}$/i.test(ext) ? ext : ".txt"}`);
	await Bun.write(sourcePath, content);
	return { sourcePath, name };
}

/** Whether a render method means the fetch produced no document (HTTP or transport failure, bot wall). */
export function isFailedReadUrlMethod(method: string): boolean {
	return method === "failed" || method === "blocked";
}

/**
 * The files {@link materializeSearchUrl} wrote for one search call: omp's own temp files, holding
 * only the response body, outside every container root, so a search of one runs in omp.
 */
export class MaterializedUrlFiles {
	readonly #paths = new Set<string>();

	add(file: string): void {
		this.#paths.add(path.resolve(file));
	}

	/** `search()`, outside contained file access when `target` is one of these files. */
	search<T>(target: string, search: () => T): T {
		return this.#paths.has(path.resolve(target)) ? outsideContainedFileAccess(search) : search();
	}
}

/** Render a fetched URL entry as a whole-document read result; a program gets all of it, the model a preview. */
export async function readUrlEntryResult(
	session: ToolSession,
	entry: ReadUrlEntry,
	options: { programmatic: boolean },
): Promise<AgentToolResult<ReadUrlToolDetails>> {
	let truncation = options.programmatic
		? undefined
		: truncateHead(entry.output, { maxBytes: DEFAULT_MAX_BYTES, maxLines: FETCH_DEFAULT_MAX_LINES });
	if (truncation?.firstLineExceedsLimit) {
		// `truncateHead` keeps whole lines only, so a minified page's first line left the body empty.
		// Show that line's head instead, as file reads do; the budget's bytes all lie inside it.
		const preview = truncateHeadBytes(entry.output, DEFAULT_MAX_BYTES);
		const newline = entry.output.indexOf("\n");
		truncation = {
			...truncation,
			content: preview.text,
			totalBytes: Buffer.byteLength(newline === -1 ? entry.output : entry.output.slice(0, newline), "utf-8"),
			outputLines: preview.bytes > 0 ? 1 : 0,
			outputBytes: preview.bytes,
		};
	}
	const cut = truncation?.truncated ? truncation : undefined;
	const artifactId = cut && (await persistReadUrlArtifact(session, entry.output))?.id;
	const details: ReadUrlToolDetails = {
		...entry.details,
		truncated: Boolean(entry.details.truncated || cut),
	};
	const content: Array<TextContent | ImageContent> = [{ type: "text", text: cut ? cut.content : entry.output }];
	if (entry.image) content.push({ type: "image", data: entry.image.data, mimeType: entry.image.mimeType });

	const builder = toolResult(details).content(content).sourceUrl(details.finalUrl);
	if (cut) builder.truncation(cut, { direction: "head", artifactId });
	return builder.done();
}
