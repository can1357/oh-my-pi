/** Local files going into and coming out of media generation. */
import type { Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import type { FetchImpl, ImageContent } from "@oh-my-pi/pi-ai";
import { isEnoent, isRecord, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { assertNotHeldOpen } from "@oh-my-pi/pi-utils/held-file";
import type { MediaClient, MediaOutput } from "../stencil/media-client";
import { writeBytesAtomically } from "../utils/atomic-file";
import { resizeImage } from "../utils/image-resize";
import {
	generatedMediaExtension,
	isGeneratedMediaExtension,
	MEDIA_SNIFF_BYTES,
	mediaInputMime,
} from "../utils/media-mime";
import { withFileMutationQueue } from "./file-mutation-queue";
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

/** How a schema field treats local file paths during upload resolution. */
export type FileFieldPolicy = "strict" | "opportunistic";

/** Dotted path of `key` under `base`, or `key` at the root. */
function childPath(base: string, key: string): string {
	return base ? `${base}.${key}` : key;
}

/** Schema field path without array indices (`loras[0].path` → `loras.path`). */
function basePathOf(path: string): string {
	return path.replace(/\[\d+\]/g, "");
}

/** Field key of a path, ignoring array indices (`image_urls[0]` → `image_urls`). */
function keyOfPath(path: string): string {
	const base = basePathOf(path);
	const dot = base.lastIndexOf(".");
	return dot === -1 ? base : base.slice(dot + 1);
}

/**
 * `input` with every local file path in a media field uploaded and replaced by its URL. Remote URLs and
 * all other values pass through; data URIs are refused, since a job body is capped at 1 MiB. When
 * `fileFields` is given, only paths tagged in it are resolved (with the existing key heuristics as a
 * fallback when it is omitted, e.g. for `heal: false` submissions).
 */
export async function resolveMediaInput(
	input: Record<string, unknown>,
	client: MediaClient,
	cwd: string,
	signal?: AbortSignal,
	fileFields?: ReadonlyMap<string, FileFieldPolicy>,
): Promise<Record<string, unknown>> {
	const urls = new Map<string, string>();

	const policyFor = (fieldPath: string): FileFieldPolicy | undefined => {
		if (fileFields) {
			const exact = fileFields.get(fieldPath);
			if (exact) return exact;
			const base = basePathOf(fieldPath);
			return base === fieldPath ? undefined : fileFields.get(base);
		}
		const key = keyOfPath(fieldPath);
		if (URL_KEY.test(key)) return "strict";
		if (FILE_KEY.test(key)) return "opportunistic";
		return undefined;
	};

	const fileUrl = async (fieldPath: string, value: string, policy: FileFieldPolicy): Promise<string> => {
		if (/^data:/i.test(value)) {
			throw new ToolError(`${fieldPath} holds a data URI; save the file and pass its path instead.`);
		}
		const file = await resolveReadPath(value, cwd);
		const known = urls.get(file);
		if (known) return known;
		let stat: Stats;
		try {
			stat = await fs.stat(file);
		} catch (error) {
			if (policy === "opportunistic") return value;
			if (isEnoent(error)) throw new ToolError(`Input file not found: ${value} (${fieldPath})`);
			throw error;
		}
		const special = stat.isDirectory() ? "directory" : specialFileKind(stat);
		if (special) {
			if (policy === "opportunistic") return value;
			throw new ToolError(`Cannot send '${value}' (${fieldPath}): it is a ${special}, not a regular file.`);
		}
		if (stat.size > MAX_UPLOAD_BYTES) throw new ToolError(`Input file is over 512 MiB: ${value} (${fieldPath})`);
		const header = await Bun.file(file).slice(0, MEDIA_SNIFF_BYTES).bytes();
		const contentType = mediaInputMime(header, path.extname(file));
		if (!contentType) {
			throw new ToolError(
				`Cannot send '${value}' (${fieldPath}): inputs are PNG, JPEG, WebP or GIF images, MP4, WebM or MOV video, ` +
					"MP3, WAV, OGG, FLAC, M4A or AAC audio, and GLB, OBJ, PLY or STL models.",
			);
		}
		const url = await client.upload(file, contentType, stat.size, signal);
		urls.set(file, url);
		return url;
	};

	const hasDescendantPolicy = (fieldPath: string): boolean => {
		if (!fileFields) return false;
		const dotPrefix = `${fieldPath}.`;
		const arrayPrefix = `${fieldPath}[`;
		for (const key of fileFields.keys()) {
			if (key.startsWith(dotPrefix) || key.startsWith(arrayPrefix)) return true;
		}
		return false;
	};

	const isFileWrapper = (fieldPath: string, record: Record<string, unknown>): "path" | "url" | undefined => {
		let only: string | undefined;
		let count = 0;
		for (const key in record) {
			if (!Object.hasOwn(record, key)) continue;
			only = key;
			count++;
		}
		if (count !== 1 || (only !== "path" && only !== "url")) return undefined;
		if (typeof record[only] !== "string") return undefined;
		if (fileFields) {
			if (fileFields.has(fieldPath)) return only;
			if (hasDescendantPolicy(fieldPath)) return undefined;
			if (fieldPath.includes("[")) return undefined;
			return only;
		}
		// Without schema tags, an explicit `{ path }` on a plain field is a file wrapper, but an array item
		// object (`loras[0] = { path: "…" }`) is a schema object unless its key is a URL-ish field.
		if (fieldPath.includes("[")) {
			const key = keyOfPath(fieldPath);
			return URL_KEY.test(key) ? only : undefined;
		}
		return only;
	};

	const resolve = async (fieldPath: string, value: unknown): Promise<unknown> => {
		if (typeof value === "string") {
			if (value === "" || REMOTE_URL.test(value)) return value;
			const policy = policyFor(fieldPath);
			return policy ? fileUrl(fieldPath, value, policy) : value;
		}
		if (Array.isArray(value)) {
			const items: unknown[] = [];
			for (let index = 0; index < value.length; index++) {
				items.push(await resolve(`${fieldPath}[${index}]`, value[index]));
			}
			return items;
		}
		if (!isRecord(value)) return value;
		if (fieldPath !== "") {
			const wrapper = isFileWrapper(fieldPath, value);
			if (wrapper) {
				const inner = value[wrapper];
				if (typeof inner === "string") {
					if (inner === "" || REMOTE_URL.test(inner)) return inner;
					const policy = wrapper === "path" ? "strict" : (policyFor(fieldPath) ?? "strict");
					return fileUrl(fieldPath, inner, policy);
				}
			}
		}
		const resolved: Record<string, unknown> = {};
		for (const key in value) {
			if (Object.hasOwn(value, key)) resolved[key] = await resolve(childPath(fieldPath, key), value[key]);
		}
		return resolved;
	};
	const result = await resolve("", input);
	return isRecord(result) ? result : input;
}

/** A generated file saved to disk. */
export interface SavedMedia {
	path: string;
	size: number;
	/** MIME type, when the job or the file host named one. */
	contentType?: string;
	/** Where the output sits in the model's result (`images[0]`). */
	field?: string;
}

/** Path for output number `index`, which goes by `name` where the caller chose no file name. */
type MediaDestination = (name: string, index: number, extension: string) => Promise<string>;

/**
 * Destination of each output of one call:
 * - no `outputPath`: the temporary directory `call`, under the outputs' own names;
 * - a directory (existing, or written with a trailing slash): the same names in it, never over a file there;
 * - a file: the first output takes it, with the extension of what the model returned; the rest are
 *   numbered next to it (`clip-2.png`).
 */
export async function mediaDestination(
	outputPath: string | undefined,
	cwd: string,
	call: string,
): Promise<MediaDestination> {
	const target = outputPath
		? resolveToCwd(outputPath, cwd)
		: path.join(os.tmpdir(), "omp-media", call.replace(/[^\w-]/g, "_"));
	const isDirectory =
		!outputPath ||
		/[\\/]$/.test(outputPath) ||
		(await fs.stat(target).then(
			stat => stat.isDirectory(),
			() => false,
		));
	if (isDirectory) {
		return (name, _index, extension) => freePath(target, name, extension);
	}
	const { dir, name, ext } = path.parse(target);
	const stem = isGeneratedMediaExtension(ext) ? name : `${name}${ext}`;
	return async (_name, index, extension) => {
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
			const file = await destination(outputStem(output, index), index, outputExtension(output, contentType));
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

/** `fs.stat`, or `undefined` when nothing is there. */
export async function statIfExists(filePath: string): Promise<Stats | undefined> {
	try {
		return await fs.stat(filePath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
}

/** A destination checked before a long request, to be filled once with {@link saveMediaBytes}. */
export interface CheckedMediaTarget {
	/** Path for an output that goes by `name` where the caller chose no file name. */
	place(name: string): Promise<string>;
	/** The path that was checked. */
	path: string;
	/** The file at `path` then. */
	existing: Stats | undefined;
	/** Whether that file must stay, so the output always goes next to it. */
	keep: boolean;
}

/** Where an output was saved, and whether the file at the checked path had changed and was left alone. */
export interface SavedMediaBytes {
	path: string;
	changed: boolean;
}

/**
 * Save `bytes` as the output `name` in one step. Only the version of a file seen when `target` was checked is
 * replaced, and only if `target.keep` allows it; otherwise the output gets a free name next to it. A replaced file
 * keeps its permissions, or stays when `signal` aborts.
 */
export async function saveMediaBytes(
	target: CheckedMediaTarget,
	name: string,
	bytes: Uint8Array,
	signal?: AbortSignal,
): Promise<SavedMediaBytes> {
	const { existing } = target;
	const { dir, name: stem, ext } = path.parse(target.path);
	// By folder, since parallel calls may also pick the same free name.
	return withFileMutationQueue(dir, async () => {
		const model = (await statIfExists(target.path)) ?? existing;
		const mode = model ? model.mode & 0o777 : 0o666 & ~process.umask();
		const saved: SavedMediaBytes = { path: target.path, changed: false };
		await writeBytesAtomically(target.path, bytes, mode, async () => {
			saved.path = await target.place(name);
			const now = await statIfExists(target.path);
			saved.changed =
				now !== undefined &&
				(now.ino !== existing?.ino || now.size !== existing.size || now.mtimeMs !== existing.mtimeMs);
			if (saved.path === target.path && (saved.changed || target.keep)) saved.path = await freePath(dir, stem, ext);
			signal?.throwIfAborted();
			return saved.path;
		});
		return saved;
	});
}
