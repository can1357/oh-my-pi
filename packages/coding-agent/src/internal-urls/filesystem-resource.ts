import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { hasFsCode, isEnoent, isEnotdir } from "@oh-my-pi/pi-utils";
import { isMarkdownPath } from "../utils/lang-from-path";
import type { InternalResource } from "./types";

/** Resource content type inferred from a file extension: markdown, JSON, or plain text. */
export function contentTypeForPath(filePath: string): InternalResource["contentType"] {
	if (isMarkdownPath(filePath)) return "text/markdown";
	if (path.extname(filePath).toLowerCase() === ".json") return "application/json";
	return "text/plain";
}

/**
 * Extension for the binary types `read` parses by file name (documents,
 * archives, notebooks); images and SQLite are sniffed from their bytes.
 */
const EXTENSION_BY_MIME: Record<string, string> = {
	"application/pdf": ".pdf",
	"application/x-pdf": ".pdf",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
	"application/epub+zip": ".epub",
	"application/zip": ".zip",
	"application/x-zip-compressed": ".zip",
	"application/x-tar": ".tar",
	"application/gzip": ".tar.gz",
	"application/x-gzip": ".tar.gz",
	"application/x-ipynb+json": ".ipynb",
};

/**
 * Write a byte resource to a stable backing file and return its path, so `read`
 * handles it like any other file. The file keeps the URL's last path segment;
 * one without an extension gains the extension its MIME type implies.
 */
export async function writeResourceBackingFile(url: string, bytes: Uint8Array, mimeType: string): Promise<string> {
	const root = await fs.realpath(os.tmpdir());
	// Server URIs are often opaque (`repo://logo`), so take the last segment of the whole string.
	let name = url.split(/[?#]/, 1)[0].split("/").filter(Boolean).at(-1) ?? "";
	try {
		name = decodeURIComponent(name);
	} catch {
		// Malformed percent-encoding: keep the segment as written.
	}
	name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_");
	if (!name || name === "." || name === "..") name = "resource";
	const extension = EXTENSION_BY_MIME[mimeType.split(";")[0].trim().toLowerCase()];
	if (extension && !path.extname(name)) name += extension;
	const file = path.join(root, "omp-resource", Bun.hash(url).toString(16), name);
	await Bun.write(file, bytes);
	return file;
}

/**
 * Validate that a URL-relative path is safe (no traversal, no absolute paths).
 * Error messages name `scheme` so callers surface them unchanged.
 */
export function validateRelativePath(relativePath: string, scheme: string): void {
	if (path.isAbsolute(relativePath)) {
		throw new Error(`Absolute paths are not allowed in ${scheme}:// URLs`);
	}

	const normalized = path.normalize(relativePath);
	if (
		relativePath.split(/[\\/]/).includes("..") ||
		normalized.startsWith("..") ||
		normalized.includes("/../") ||
		normalized.includes("/..")
	) {
		throw new Error(`Path traversal (..) is not allowed in ${scheme}:// URLs`);
	}
}

/** The one spelling by which rules name the file at a decoded URL-relative path: no `//`, `/./` or trailing `/`. */
export function relativePathName(relativePath: string): string {
	const name = path.posix.normalize(relativePath.replaceAll("\\", "/")).replace(/\/$/, "");
	return name === "." ? "" : name;
}

/** Thrown when an internal URL resolves outside its scheme root. */
export class UrlContainmentError extends Error {
	override name = "UrlContainmentError";
}

/**
 * Throw `<scheme>:// URL escapes <scheme> root[: <url>]` unless `targetPath` is `rootPath` or lies beneath it.
 * The message names the URL, never the on-disk path.
 */
export function ensureWithinRoot(targetPath: string, rootPath: string, scheme: string, url?: string): void {
	if (targetPath !== rootPath && !targetPath.startsWith(`${rootPath}${path.sep}`)) {
		throw new UrlContainmentError(`${scheme}:// URL escapes ${scheme} root${url ? `: ${url}` : ""}`);
	}
}

/**
 * Realpath of an existing `targetPath` under the already-realpathed `realRoot`,
 * checking the lexical target, its real parent (when it exists), and its real
 * path for containment so symlinks cannot escape the root. Returns `undefined`
 * when the target does not exist; write paths use {@link ensureCreatableWithinRoot}.
 * Escape errors name `url`.
 */
export async function containedRealPath(
	targetPath: string,
	realRoot: string,
	scheme: string,
	url: string,
): Promise<string | undefined> {
	ensureWithinRoot(targetPath, realRoot, scheme, url);
	if (targetPath !== realRoot) {
		try {
			ensureWithinRoot(await fs.realpath(path.dirname(targetPath)), realRoot, scheme, url);
		} catch (error) {
			if (!isEnoent(error)) throw error;
		}
	}

	let realTargetPath: string;
	try {
		realTargetPath = await fs.realpath(targetPath);
	} catch (error) {
		if (isEnoent(error)) return undefined;
		throw error;
	}
	ensureWithinRoot(realTargetPath, realRoot, scheme, url);
	return realTargetPath;
}

/**
 * Throw {@link UrlContainmentError} unless creating `targetPath` (lexically under
 * the already-realpathed `realRoot`) stays inside the root: the deepest existing
 * entry on the way must canonically resolve within it, and no entry may be a
 * dangling symlink a `mkdir -p` + write would follow out of the root. Errors name
 * `url`, never the on-disk path; symlink loops and file ancestors fail closed.
 */
export async function ensureCreatableWithinRoot(
	targetPath: string,
	realRoot: string,
	scheme: string,
	url: string,
): Promise<void> {
	ensureWithinRoot(targetPath, realRoot, scheme, url);
	const ancestor = await findExistingAncestor(targetPath, scheme, url, realRoot);
	if (ancestor) ensureWithinRoot(ancestor.real, realRoot, scheme, url);
}

/**
 * Canonical form of a possibly missing `targetPath`: the realpath of its deepest
 * existing ancestor joined with the missing tail. Symlink loops, file ancestors,
 * and dangling symlinks fail closed; errors name `url`, never the on-disk path.
 */
export async function resolveCanonicalMissingPath(targetPath: string, scheme: string, url: string): Promise<string> {
	const ancestor = await findExistingAncestor(targetPath, scheme, url);
	if (!ancestor) return targetPath;
	const tail = path.relative(ancestor.path, targetPath);
	return path.resolve(ancestor.real, tail);
}

/**
 * Walk from `targetPath` toward the filesystem root (or `stopAt`) and return the first
 * entry that realpaths, with its realpath; `undefined` when none exists. Throws on symlink
 * loops, file ancestors, and dangling symlinks.
 */
async function findExistingAncestor(
	targetPath: string,
	scheme: string,
	url: string,
	stopAt?: string,
): Promise<{ path: string; real: string } | undefined> {
	for (let current = targetPath; ; current = path.dirname(current)) {
		try {
			return { path: current, real: await fs.realpath(current) };
		} catch (error) {
			if (hasFsCode(error, "ELOOP")) {
				throw new UrlContainmentError(`${scheme}:// URL goes through a symlink loop: ${url}`);
			}
			if (isEnotdir(error)) throw new Error(`${scheme}:// URL goes through a file, not a directory: ${url}`);
			if (!isEnoent(error)) throw error;
		}
		let isLink: boolean;
		try {
			isLink = (await fs.lstat(current)).isSymbolicLink();
		} catch (error) {
			if (!isEnoent(error)) throw error;
			isLink = false;
		}
		if (isLink) throw new UrlContainmentError(`${scheme}:// URL goes through a dangling symlink: ${url}`);
		if (current === stopAt || path.dirname(current) === current) return undefined;
	}
}

/** Plain directory listing: directories first (`name/`), then files, by name; `(empty directory)` when empty. */
export function formatDirectoryListing(entries: ReadonlyArray<{ name: string; isDirectory: boolean }>): string {
	if (entries.length === 0) return "(empty directory)";
	return [...entries]
		.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
		.map(e => `${e.name}${e.isDirectory ? "/" : ""}`)
		.join("\n");
}

/**
 * Builds a text resource for a filesystem directory resolved by an internal URL handler.
 *
 * The resource is flagged immutable so the read tool never mints hashline edit
 * anchors against a directory listing — only file resources from the same
 * handler stay editable.
 */
export async function buildDirectoryResource(
	url: string,
	directoryPath: string,
	notes?: string[],
): Promise<InternalResource> {
	const entries = await fs.readdir(directoryPath, { withFileTypes: true });
	const content = formatDirectoryListing(entries.map(e => ({ name: e.name, isDirectory: e.isDirectory() })));
	return {
		url,
		content,
		contentType: "text/plain",
		size: Buffer.byteLength(content, "utf-8"),
		sourcePath: directoryPath,
		immutable: true,
		...(notes ? { notes } : {}),
	};
}
