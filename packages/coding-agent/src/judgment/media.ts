/**
 * Local and session-aware media loading for multimodal judgments (`eval` bridges and tools).
 *
 * Resolves local filesystem paths, `local://` session artifact paths, remote HTTP(S)/YouTube/
 * Gemini Files API URIs, and inline base64 objects into canonical {@link JudgmentMedia} items.
 * Large local audio, video, and document files stay file-backed via `Bun.file(path)` (`Blob`)
 * so they stream directly into uploads or inline encoding without double buffering.
 */
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	attachBlobStabilityVerifier,
	classifyJudgmentUri,
	type JudgmentDocumentProcessing,
	type JudgmentImageResolution,
	type JudgmentMedia,
	type JudgmentModality,
	type JudgmentResolution,
	normalizeJudgmentMediaItem,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isRecord, parseHeifImageMimeType, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tools/tool-errors";
import { audioMimeForPath } from "../utils/audio-preview";
import { loadImageAttachmentInput, loadImageInput, loadSvgImageInput } from "../utils/image-loading";
import { resolveSessionMediaPath } from "../utils/media-file";
import { videoMimeForPath } from "../utils/video";

const DOCUMENT_EXT_MIMES: Readonly<Record<string, string>> = {
	".pdf": "application/pdf",
	".txt": "text/plain",
	".csv": "text/csv",
	".md": "text/markdown",
	".markdown": "text/markdown",
	".html": "text/html",
	".htm": "text/html",
	".json": "application/json",
	".xml": "application/xml",
};

const IMAGE_EXT_MIMES: Readonly<Record<string, string>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".heic": "image/heic",
	".heif": "image/heif",
	".bmp": "image/bmp",
	".tiff": "image/tiff",
	".tif": "image/tiff",
	".svg": "image/svg+xml",
};

const MIME_ALIASES: Readonly<Record<string, string>> = {
	"image/jpg": "image/jpeg",
	"audio/x-wav": "audio/wav",
	"audio/vnd.wave": "audio/wav",
	"audio/x-m4a": "audio/mp4",
	"audio/x-flac": "audio/flac",
	"audio/x-aiff": "audio/aiff",
	"video/x-msvideo": "video/avi",
};

const ALLOWED_SPEC_KEYS = new Set([
	"type",
	"path",
	"uri",
	"data",
	"mimeType",
	"mime_type",
	"filename",
	"detail",
	"resolution",
	"processing",
	"durationSeconds",
]);

const INLINE_SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;

function normalizeMime(raw: string): string {
	const clean = raw.split(";", 1)[0].trim().toLowerCase();
	return MIME_ALIASES[clean] ?? clean;
}

function guessMimeFromName(name: string, forcedModality?: JudgmentModality): string | undefined {
	const ext = path.extname(name).toLowerCase();
	let raw: string | undefined;
	if (forcedModality === "image") raw = IMAGE_EXT_MIMES[ext];
	else if (forcedModality === "audio") raw = audioMimeForPath(name);
	else if (forcedModality === "video") raw = videoMimeForPath(name);
	else if (forcedModality === "document") raw = DOCUMENT_EXT_MIMES[ext];
	else raw = IMAGE_EXT_MIMES[ext] ?? videoMimeForPath(name) ?? audioMimeForPath(name) ?? DOCUMENT_EXT_MIMES[ext];
	return raw ? normalizeMime(raw) : undefined;
}

async function createStableFileBlob(resolvedPath: string, mimeType: string, initialStat: Stats): Promise<Blob> {
	// Snapshot moderate local files once into an immutable in-memory Blob so cache hashing,
	// upload deduplication, and transfer never see inconsistent bytes if the file is modified.
	if (initialStat.size <= INLINE_SNAPSHOT_MAX_BYTES) {
		const bytes = await fs.readFile(resolvedPath);
		return new Blob([bytes], { type: mimeType });
	}
	// Keep very large files streaming-backed while verifying stat stability before/after reads.
	const file = Bun.file(resolvedPath);
	attachBlobStabilityVerifier(file, async () => {
		let current: Stats;
		try {
			current = await fs.stat(resolvedPath);
		} catch (error) {
			throw new AIError.ValidationError(
				`judgment: local media file ${JSON.stringify(resolvedPath)} became unreadable during preparation: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (
			current.size !== initialStat.size ||
			current.mtimeMs !== initialStat.mtimeMs ||
			current.ino !== initialStat.ino
		) {
			throw new AIError.ValidationError(
				`judgment: local media file ${JSON.stringify(resolvedPath)} changed during preparation`,
			);
		}
	});
	return file;
}

function sniffMimeFromHeader(header: Uint8Array): string | undefined {
	const imageMime = parseImageMetadata(header)?.mimeType ?? parseHeifImageMimeType(header);
	if (imageMime) return imageMime;
	if (header.length >= 12 && Buffer.from(header.subarray(0, 4)).toString("ascii") === "RIFF") {
		const riffType = Buffer.from(header.subarray(8, 12)).toString("ascii");
		if (riffType === "WAVE") return "audio/wav";
		if (riffType === "AVI ") return "video/avi";
	}
	if (header.length >= 5 && Buffer.from(header.subarray(0, 5)).toString("ascii") === "%PDF-") {
		return "application/pdf";
	}
	if (header.length >= 4) {
		const ascii4 = Buffer.from(header.subarray(0, 4)).toString("ascii");
		if (ascii4 === "fLaC") return "audio/flac";
		if (ascii4 === "OggS") return "audio/ogg";
	}
	if (
		(header.length >= 3 && Buffer.from(header.subarray(0, 3)).toString("ascii") === "ID3") ||
		(header.length >= 2 && header[0] === 0xff && (header[1] & 0xe0) === 0xe0)
	) {
		return "audio/mpeg";
	}
	if (header.length >= 12 && Buffer.from(header.subarray(4, 8)).toString("ascii") === "ftyp") {
		const brand = Buffer.from(header.subarray(8, 12)).toString("ascii");
		if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
		if (brand === "qt  ") return "video/quicktime";
		return "video/mp4";
	}
	if (header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
		return "video/webm";
	}
	return undefined;
}

function inferModalityFromMime(mimeType: string): JudgmentModality | undefined {
	const norm = normalizeMime(mimeType);
	if (norm.startsWith("image/")) return "image";
	if (norm.startsWith("audio/")) return "audio";
	if (norm.startsWith("video/")) return "video";
	if (
		norm === "application/pdf" ||
		norm.startsWith("text/") ||
		norm === "application/json" ||
		norm === "application/xml"
	) {
		return "document";
	}
	return undefined;
}

const BLOB_FALLBACK_IMAGE_MIMES = new Set(["image/heic", "image/heif", "image/bmp", "image/tiff"]);

function invalidMedia(detail: string, modality?: JudgmentModality): ToolError {
	return new ToolError(
		modality === "image" ? `invalid judgment image source: ${detail}` : `invalid judgment media source: ${detail}`,
	);
}

function readOptionalMime(spec: Record<string, unknown>, slot: string): string | undefined {
	const raw = spec.mimeType ?? spec.mime_type;
	if (raw === undefined) return undefined;
	if (typeof raw !== "string" || raw.trim().length === 0) {
		throw invalidMedia(`${slot}.mimeType must be a non-empty string`);
	}
	return normalizeMime(raw);
}

function hasUriScheme(text: string): boolean {
	return /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text);
}

export interface LoadJudgmentMediaOptions {
	cwd: string;
	artifactsDir?: string | null;
	sessionId?: string | null;
}

function buildMediaItem(
	modality: JudgmentModality,
	mimeType: string,
	source: { data: string } | { uri: string } | { blob: Blob },
	spec: Record<string, unknown>,
	defaultFilename: string | undefined,
): JudgmentMedia {
	const filename = typeof spec.filename === "string" && spec.filename.trim() ? spec.filename.trim() : defaultFilename;
	const durationSeconds = typeof spec.durationSeconds === "number" ? spec.durationSeconds : undefined;
	const common = {
		mimeType,
		...source,
		...(filename !== undefined && { filename }),
		...(durationSeconds !== undefined && { durationSeconds }),
	};
	switch (modality) {
		case "image":
			return {
				...common,
				type: "image",
				...(spec.detail !== undefined && { detail: spec.detail as "auto" | "low" | "high" | "original" }),
				...(spec.resolution !== undefined && { resolution: spec.resolution as JudgmentImageResolution }),
			};
		case "audio":
			return { ...common, type: "audio" };
		case "video":
			return {
				...common,
				type: "video",
				...(spec.resolution !== undefined && { resolution: spec.resolution as JudgmentResolution }),
			};
		case "document":
			return {
				...common,
				type: "document",
				...(spec.resolution !== undefined && { resolution: spec.resolution as JudgmentResolution }),
				...(spec.processing !== undefined && { processing: spec.processing as JudgmentDocumentProcessing }),
			};
	}
}

async function resolveLocalFilePath(rawPath: string, options: LoadJudgmentMediaOptions): Promise<string> {
	if (rawPath.startsWith("local://")) {
		const resolved = resolveSessionMediaPath(rawPath, {
			getArtifactsDir: () => options.artifactsDir ?? null,
			getSessionId: () => options.sessionId ?? "",
		});
		if (!resolved) throw invalidMedia(`session media path ${JSON.stringify(rawPath)} could not be resolved`);
		return resolved;
	}
	return path.isAbsolute(rawPath) ? rawPath : path.resolve(options.cwd, rawPath);
}

async function loadOneMediaSource(
	raw: unknown,
	forcedModality: JudgmentModality | undefined,
	slot: string,
	options: LoadJudgmentMediaOptions,
): Promise<JudgmentMedia> {
	let spec: Record<string, unknown>;
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed.length === 0) throw invalidMedia(`${slot} path must not be empty`, forcedModality);
		if (hasUriScheme(trimmed) && !trimmed.startsWith("local://")) {
			spec = { uri: trimmed };
		} else {
			spec = { path: trimmed };
		}
	} else if (isRecord(raw)) {
		for (const key of Object.keys(raw)) {
			if (!ALLOWED_SPEC_KEYS.has(key)) {
				throw invalidMedia(`${slot} has unsupported field ${JSON.stringify(key)}`, forcedModality);
			}
		}
		spec = raw;
	} else {
		throw invalidMedia(`${slot} must be a file path, URI, or media attachment object`, forcedModality);
	}

	const hasPath = spec.path !== undefined;
	const hasUri = spec.uri !== undefined;
	const hasData = spec.data !== undefined;
	if (Number(hasPath) + Number(hasUri) + Number(hasData) !== 1) {
		throw invalidMedia(`${slot} must specify exactly one of path, uri, or data`);
	}

	const explicitType = typeof spec.type === "string" ? (spec.type as JudgmentModality) : undefined;
	if (forcedModality !== undefined && explicitType !== undefined && explicitType !== forcedModality) {
		throw invalidMedia(`${slot}.type must be "${forcedModality}"`);
	}
	const explicitMime = readOptionalMime(spec, slot);

	let item: JudgmentMedia;
	if (hasUri) {
		if (typeof spec.uri !== "string" || spec.uri.trim().length === 0) {
			throw invalidMedia(`${slot}.uri must be a non-empty HTTP(S) URI`);
		}
		const uri = spec.uri.trim();
		const uriKind = classifyJudgmentUri(uri);
		if (!uriKind) {
			throw invalidMedia(`${slot}.uri uses an unsupported URI or scheme (expected http:// or https://)`);
		}
		const parsedUrl = new URL(uri);
		const mime =
			explicitMime ?? (uriKind === "youtube" ? "video/mp4" : guessMimeFromName(parsedUrl.pathname, forcedModality));
		if (!mime) {
			throw invalidMedia(`${slot}: cannot infer MIME type for URI ${JSON.stringify(uri)}; pass mimeType explicitly`);
		}
		const modality = forcedModality ?? explicitType ?? inferModalityFromMime(mime);
		if (!modality) throw invalidMedia(`${slot}: unsupported MIME type ${JSON.stringify(mime)}`);
		const urlName = path.basename(parsedUrl.pathname) || undefined;
		item = buildMediaItem(modality, mime, { uri }, spec, urlName);
	} else if (hasData) {
		if (typeof spec.data !== "string" || spec.data.length === 0) {
			throw invalidMedia(`${slot}.data must be a non-empty base64 string`);
		}
		if (!explicitMime) throw invalidMedia(`${slot} with inline data requires mimeType`);
		const modality = forcedModality ?? explicitType ?? inferModalityFromMime(explicitMime);
		if (!modality) throw invalidMedia(`${slot}: unsupported MIME type ${JSON.stringify(explicitMime)}`);
		if (modality === "image") {
			const loaded = await loadImageAttachmentInput({
				image: { type: "image", data: spec.data, mimeType: explicitMime },
				label: slot,
				uri: `${slot} attachment`,
				autoResize: false,
			});
			if (!loaded)
				throw invalidMedia(`${slot} attachment has unsupported MIME type ${JSON.stringify(explicitMime)}`);
			item = buildMediaItem("image", loaded.mimeType, { data: loaded.data }, spec, undefined);
		} else {
			item = buildMediaItem(modality, explicitMime, { data: spec.data }, spec, undefined);
		}
	} else {
		if (typeof spec.path !== "string" || spec.path.trim().length === 0) {
			throw invalidMedia(`${slot}.path must not be empty`);
		}
		const rawPath = spec.path.trim();
		const resolved = await resolveLocalFilePath(rawPath, options);
		let stat: Stats;
		try {
			stat = await fs.stat(resolved);
		} catch (error) {
			throw invalidMedia(
				`${slot} path ${JSON.stringify(rawPath)} could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!stat.isFile()) throw invalidMedia(`${slot} path ${JSON.stringify(rawPath)} is not a file`);
		if (stat.size === 0) throw invalidMedia(`${slot} path ${JSON.stringify(rawPath)} is empty`);

		const file = Bun.file(resolved);
		const header = new Uint8Array(await file.slice(0, 64).arrayBuffer());
		const sniffed = sniffMimeFromHeader(header);
		const mime =
			explicitMime ??
			guessMimeFromName(resolved, forcedModality ?? explicitType) ??
			(sniffed ? normalizeMime(sniffed) : undefined);
		if (!mime) {
			throw invalidMedia(`${slot} path ${JSON.stringify(rawPath)}: cannot determine MIME type; pass mimeType`);
		}
		const modality = forcedModality ?? explicitType ?? inferModalityFromMime(mime);
		if (!modality) throw invalidMedia(`${slot} path ${JSON.stringify(rawPath)} has unsupported MIME type ${mime}`);

		if (modality === "image") {
			// Load images through the shared image loader (handles SVG rasterization, magic-byte validation, and MIME normalization).
			const loaded =
				(await loadSvgImageInput({ path: resolved, cwd: options.cwd, autoResize: false })) ??
				(await loadImageInput({ path: resolved, cwd: options.cwd, autoResize: false }));
			if (!loaded) {
				if (BLOB_FALLBACK_IMAGE_MIMES.has(mime)) {
					const stableBlob = await createStableFileBlob(resolved, mime, stat);
					item = buildMediaItem("image", mime, { blob: stableBlob }, spec, path.basename(resolved));
				} else {
					throw invalidMedia(`${slot} path ${JSON.stringify(rawPath)} is not a supported image`, forcedModality);
				}
			} else {
				item = buildMediaItem("image", loaded.mimeType, { data: loaded.data }, spec, path.basename(resolved));
			}
		} else {
			const stableBlob = await createStableFileBlob(resolved, mime, stat);
			item = buildMediaItem(modality, mime, { blob: stableBlob }, spec, path.basename(resolved));
		}
	}

	// Validate the constructed item directly through pi-ai's canonical item validator.
	return normalizeJudgmentMediaItem(item, undefined, slot);
}

/** Load an array of media sources for one modality (or mixed `media` when `forcedModality` is omitted). */
export async function loadJudgmentMediaList(
	value: unknown,
	forcedModality: JudgmentModality | undefined,
	fieldName: string,
	options: LoadJudgmentMediaOptions,
): Promise<JudgmentMedia[] | undefined> {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw invalidMedia(
			forcedModality === "image"
				? `${fieldName} must be an array of paths or image attachments`
				: `${fieldName} must be an array of paths, URIs, or media attachments`,
			forcedModality,
		);
	}
	const items: JudgmentMedia[] = [];
	for (let index = 0; index < value.length; index++) {
		items.push(await loadOneMediaSource(value[index], forcedModality, `${fieldName}[${index}]`, options));
	}
	return items.length > 0 ? items : undefined;
}
