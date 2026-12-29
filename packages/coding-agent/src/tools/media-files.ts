/** Local files going into and coming out of a `generate_media` job. */
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { FetchImpl, ImageContent } from "@oh-my-pi/pi-ai";
import { isEnoent, isRecord, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import type { MediaClient, MediaOutput } from "../stencil/media-client";
import { resizeImage } from "../utils/image-resize";
import {
	generatedMediaExtension,
	isGeneratedMediaExtension,
	MEDIA_SNIFF_BYTES,
	mediaInputMime,
} from "../utils/media-mime";
import { resolveReadPath, resolveToCwd, specialFileKind } from "./path-utils";
import { ToolError } from "./tool-errors";

/** Cloud's upload cap. */
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_INLINE_IMAGES = 4;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_ATTEMPTS = 3;
const DOWNLOAD_RETRY_MS = 1_000;

/** Input keys that always name a file (`image_url`, `reference_image_urls`): a missing local file is an error. */
const URL_KEY = /(?:^|_)ur[il]s?$/i;
/** Input keys that may name a file or something else (`path` is often a Hugging Face repo): only an existing file counts. */
const FILE_KEY = /(?:^|_)(?:path|file|image|video|audio|mask)s?$/i;
const REMOTE_URL = /^https?:/i;

/**
 * `input` with every local file path in a media field uploaded and replaced by its URL. Remote URLs and
 * all other values pass through; data URIs are refused, since a job body is capped at 1 MiB.
 */
export async function resolveMediaInput(
	input: Record<string, unknown>,
	client: MediaClient,
	cwd: string,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const urls = new Map<string, string>();

	const fileUrl = async (key: string, value: string): Promise<string> => {
		if (/^data:/i.test(value)) {
			throw new ToolError(`${key} holds a data URI; save the file and pass its path instead.`);
		}
		const file = await resolveReadPath(value, cwd);
		const known = urls.get(file);
		if (known) return known;
		let stat: Stats;
		try {
			stat = await fs.stat(file);
		} catch (error) {
			if (!URL_KEY.test(key)) return value;
			if (isEnoent(error)) throw new ToolError(`Input file not found: ${value} (${key})`);
			throw error;
		}
		const special = stat.isDirectory() ? "directory" : specialFileKind(stat);
		if (special) {
			if (!URL_KEY.test(key)) return value;
			throw new ToolError(`Cannot send '${value}' (${key}): it is a ${special}, not a regular file.`);
		}
		if (stat.size > MAX_UPLOAD_BYTES) throw new ToolError(`Input file is over 512 MiB: ${value} (${key})`);
		const header = await Bun.file(file).slice(0, MEDIA_SNIFF_BYTES).bytes();
		const contentType = mediaInputMime(header, path.extname(file));
		if (!contentType) {
			throw new ToolError(
				`Cannot send '${value}' (${key}): inputs are PNG, JPEG, WebP or GIF images, MP4, WebM or MOV video, ` +
					"MP3, WAV, OGG, FLAC, M4A or AAC audio, and GLB, OBJ or STL models.",
			);
		}
		const url = await client.upload(file, contentType, stat.size, signal);
		urls.set(file, url);
		return url;
	};

	const resolve = async (key: string, value: unknown): Promise<unknown> => {
		if (typeof value === "string") {
			const media = value !== "" && !REMOTE_URL.test(value) && (URL_KEY.test(key) || FILE_KEY.test(key));
			return media ? fileUrl(key, value) : value;
		}
		if (Array.isArray(value)) {
			const items: unknown[] = [];
			for (const item of value) items.push(await resolve(key, item));
			return items;
		}
		return isRecord(value) ? resolveRecord(value) : value;
	};
	const resolveRecord = async (record: Record<string, unknown>): Promise<Record<string, unknown>> => {
		const resolved: Record<string, unknown> = {};
		for (const key in record) resolved[key] = await resolve(key, record[key]);
		return resolved;
	};
	return resolveRecord(input);
}

/** A job output saved to disk. */
export interface SavedMedia {
	path: string;
	size: number;
	/** MIME type, when the job or the file host named one. */
	contentType?: string;
	/** Where the output sits in the model's result (`images[0]`). */
	field?: string;
}

/** Decides where a job's outputs go; see {@link mediaDestination}. */
type MediaDestination = (output: MediaOutput, index: number, extension: string) => Promise<string>;

/**
 * Destination of each output of job `jobId`:
 * - no `outputPath`: a per-job temporary directory, under the names the model gave;
 * - a directory (existing, or written with a trailing slash): the same names in it, never over a file there;
 * - a file: the first output takes it, with the extension of what the model returned; the rest are
 *   numbered next to it (`clip-2.png`).
 */
export async function mediaDestination(
	outputPath: string | undefined,
	cwd: string,
	jobId: string,
): Promise<MediaDestination> {
	const target = outputPath
		? resolveToCwd(outputPath, cwd)
		: path.join(os.tmpdir(), "omp-media", `job-${jobId.replace(/[^\w-]/g, "_")}`);
	const isDirectory =
		!outputPath ||
		/[\\/]$/.test(outputPath) ||
		(await fs.stat(target).then(
			stat => stat.isDirectory(),
			() => false,
		));
	if (isDirectory) {
		return (output, index, extension) => freePath(target, outputStem(output, index), extension);
	}
	const { dir, name, ext } = path.parse(target);
	const stem = isGeneratedMediaExtension(ext) ? name : `${name}${ext}`;
	return async (_output, index, extension) => {
		if (index > 0) return freePath(dir, `${stem}-${index + 1}`, extension);
		const same = ext.toLowerCase() === extension || (extension === ".jpg" && ext.toLowerCase() === ".jpeg");
		return same || extension === ".bin" ? target : freePath(dir, stem, extension);
	};
}

/** `stem + extension` in `dir`, numbered when that file exists. */
async function freePath(dir: string, stem: string, extension: string): Promise<string> {
	for (let n = 1; ; n++) {
		const candidate = path.join(dir, `${stem}${n === 1 ? "" : `-${n}`}${extension}`);
		if (!(await fs.exists(candidate))) return candidate;
	}
}

/** File name, without extension, for an output: the model's own reduced to a safe base name, else its result field. */
function outputStem(output: MediaOutput, index: number): string {
	const base = path.posix.basename((output.file_name ?? "").replaceAll("\\", "/"));
	const extension = path.extname(base);
	const named = isGeneratedMediaExtension(extension) ? base.slice(0, -extension.length) : base;
	for (const candidate of [named, output.field ?? ""]) {
		const safe = candidate
			.replace(/[^\p{L}\p{N}._ -]+/gu, "-")
			.replace(/^[-. ]+|[-. ]+$/g, "")
			.slice(0, 100);
		if (safe) return safe;
	}
	return `output-${index + 1}`;
}

/** Extension for an output: its file name's, else its type's, else its URL's; `.bin` when none is known. */
function outputExtension(output: MediaOutput, contentType: string | undefined): string {
	const named = path.extname(output.file_name ?? "").toLowerCase();
	if (isGeneratedMediaExtension(named)) return named;
	const typed = contentType && generatedMediaExtension(contentType);
	if (typed) return typed;
	const linked = URL.canParse(output.url) ? path.posix.extname(new URL(output.url).pathname).toLowerCase() : "";
	return isGeneratedMediaExtension(linked) ? linked : ".bin";
}

/**
 * Stream an output to the file `destination` picks, through a sibling `.part` file so that a broken or
 * aborted download never leaves a half-written result. Retries, since the job is already paid for.
 */
export async function downloadMedia(
	output: MediaOutput,
	index: number,
	destination: MediaDestination,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<SavedMedia> {
	for (let attempt = 1; ; attempt++) {
		try {
			const response = await fetchImpl(output.url, { signal });
			if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
			const contentType = output.content_type || response.headers.get("content-type") || undefined;
			const file = await destination(output, index, outputExtension(output, contentType));
			const size = await streamToFile(response.body, file);
			return {
				path: file,
				size,
				...(contentType && { contentType }),
				...(output.field && { field: output.field }),
			};
		} catch (error) {
			if (signal?.aborted || attempt === DOWNLOAD_ATTEMPTS) throw error;
			await scheduler.wait(DOWNLOAD_RETRY_MS, { signal });
		}
	}
}

async function streamToFile(body: ReadableStream<Uint8Array>, file: string): Promise<number> {
	assertNotHeldOpen(file);
	await fs.mkdir(path.dirname(file), { recursive: true });
	const part = `${file}.${crypto.randomUUID().slice(0, 8)}.part`;
	try {
		let size = 0;
		const handle = await fs.open(part, "wx");
		try {
			for await (const chunk of body) {
				await handle.appendFile(chunk);
				size += chunk.length;
			}
		} finally {
			await handle.close();
		}
		await fs.rename(part, file);
		return size;
	} catch (error) {
		await fs.rm(part, { force: true });
		throw error;
	}
}

/** The first saved images as content blocks sized for a model; other files, and images that do not decode, are left out. */
export async function inlineImages(files: readonly SavedMedia[]): Promise<ImageContent[]> {
	const images: ImageContent[] = [];
	for (const { path: file, size } of files) {
		if (images.length === MAX_INLINE_IMAGES) break;
		if (size > MAX_INLINE_IMAGE_BYTES) continue;
		const source = Bun.file(file);
		const mimeType = parseImageMetadata(await source.slice(0, MEDIA_SNIFF_BYTES).bytes())?.mimeType;
		if (!mimeType) continue;
		const image = await resizeImage({ bytes: await source.bytes(), mimeType });
		if (!image.decodeFailed) images.push({ type: "image", data: image.data, mimeType: image.mimeType });
	}
	return images;
}
