import * as fs from "node:fs/promises";
import * as path from "node:path";
import { formatBytes } from "../format";
import { hasFsCode } from "../fs-error";
import { UTF8_DECODER } from "./bytes";
import { ArchiveError } from "./error";
import { type ArchiveLimits, assertInMemorySize, DEFAULT_ARCHIVE_LIMITS } from "./limits";
import { normalizeArchiveLookupPath } from "./paths";
import { ArchiveReader } from "./reader";
import { ARCHIVE_EXTENSION_ALTERNATION, archiveFormatFromPath, formatReaderFor } from "./registry";
import { type ByteSource, fileByteSource, memoryByteSource } from "./source";
import type {
	ArchiveDirectoryEntry,
	ArchiveFormat,
	ArchiveIndexEntry,
	ArchiveMemberContent,
	ArchivePathCandidate,
	ArchiveSource,
	FormatReadOptions,
} from "./types";

const ENCODER = new TextEncoder();

/** Options accepted by every archive-opening entry point. */
export interface OpenArchiveOptions {
	/** Override individual resource ceilings; unset fields keep defaults. */
	limits?: Partial<ArchiveLimits>;
}

interface ResolvedArchiveSource {
	source: ByteSource;
	format: ArchiveFormat;
	archivePath?: string;
}

function resolveSource(input: ArchiveSource): ResolvedArchiveSource {
	if (typeof input !== "string") {
		if ("bytes" in input) {
			return { source: memoryByteSource(input.bytes), format: input.format };
		}
		if ("source" in input) {
			return { source: input.source, format: input.format, archivePath: input.path };
		}
		const format = input.format;
		return { source: fileByteSource(input.path), format, archivePath: input.path };
	}

	const format = archiveFormatFromPath(input);
	if (!format) {
		throw new ArchiveError(`Unsupported archive format: ${input}`);
	}
	return { source: fileByteSource(input), format, archivePath: input };
}

/**
 * Open an archive for browsing and member reads. File- and source-backed
 * containers with random-access layouts (ZIP, ASAR, RAR, 7z, ISO, CAB) index
 * lazily; stream containers (tar family, cpio, ar) buffer once under limits.
 */
export async function openArchive(input: ArchiveSource, options: OpenArchiveOptions = {}): Promise<ArchiveReader> {
	const { source, format, archivePath } = resolveSource(input);
	const limits = { ...DEFAULT_ARCHIVE_LIMITS, ...options.limits };
	const readOptions: FormatReadOptions = { limits, archivePath };
	const entries = await formatReaderFor(format)(source, readOptions);
	return new ArchiveReader(format, entries, limits);
}

/**
 * Split an `archive.ext:inner/path` reference into every plausible
 * `{ archivePath, subPath }` pair, longest archive prefix first. A path may
 * contain more than one archive extension, so each candidate is a guess at
 * where the archive ends and the member portion begins.
 */
export function parseArchivePathCandidates(filePath: string): ArchivePathCandidate[] {
	const normalized = filePath.replace(/\\/g, "/");
	const pattern = new RegExp(`\\.(?:${ARCHIVE_EXTENSION_ALTERNATION})(?=(?::|$))`, "gi");
	const seen = new Set<string>();
	const candidates: ArchivePathCandidate[] = [];

	let match: RegExpExecArray | null;
	while (true) {
		match = pattern.exec(normalized);
		if (match === null) {
			break;
		}
		const end = match.index + match[0].length;
		const archivePath = filePath.slice(0, end);
		const subPath = normalized.slice(end).replace(/^:+/, "");
		const key = `${archivePath}\0${subPath}`;
		if (seen.has(key)) continue;
		seen.add(key);
		candidates.push({ archivePath, subPath });
	}

	return candidates.sort((left, right) => right.archivePath.length - left.archivePath.length);
}

/** Render directory entries one per line: `name/` for dirs, `name (size)` for files. */
export function formatArchiveEntryLines(entries: readonly ArchiveDirectoryEntry[]): string[] {
	return entries.map(entry => {
		if (entry.isDirectory) return `${entry.name}/`;

		const sizeSuffix = entry.size > 0 ? ` (${formatBytes(entry.size)})` : "";
		return `${entry.name}${sizeSuffix}`;
	});
}

/** Render the top-level entries of an in-memory archive as one line each. */
export async function listArchiveRoot(
	bytes: Uint8Array,
	format: ArchiveFormat,
	opts: { limit?: number } = {},
): Promise<string> {
	const archive = await openArchive({ bytes, format });
	const entries = archive.listDirectory("");
	const limitedEntries = opts.limit !== undefined && opts.limit > 0 ? entries.slice(0, opts.limit) : entries;
	const lines = formatArchiveEntryLines(limitedEntries);
	return lines.length > 0 ? lines.join("\n") : "(empty archive directory)";
}

/**
 * Fully materialize every file member into a `path → bytes` map. Use this
 * for whole-archive rewrite; browsing and single-member reads should use
 * {@link openArchive} so payloads remain lazy. Total extracted bytes are
 * bounded by `limits.maxInMemorySize`.
 */
export async function readArchiveEntries(
	input: ArchiveSource,
	options: OpenArchiveOptions = {},
): Promise<Map<string, Uint8Array>> {
	const archive = await openArchive(input, options);
	const entries = new Map<string, Uint8Array>();
	let total = 0;
	for (const entry of archive.indexEntries()) {
		if (entry.isDirectory) continue;
		// Whole-archive materialization flattens file aliases; dangling or
		// unresolved links are unreadable and throw, matching the reader.
		const file = await archive.readFile(entry.path);
		entries.set(entry.path, file.bytes);
		total += file.bytes.byteLength;
		assertInMemorySize(total, archive.limits);
	}
	return entries;
}

/** Convert member content for packing: strings become UTF-8 bytes. */
export async function memberContentToBytes(content: ArchiveMemberContent): Promise<Uint8Array> {
	if (typeof content === "string") return ENCODER.encode(content);
	if (content instanceof Uint8Array) return content;
	return new Uint8Array(await content.arrayBuffer());
}

/** Read one materialized member as UTF-8 text, or `undefined` when absent. */
export function archiveEntryText(entries: ReadonlyMap<string, Uint8Array>, entryPath: string): string | undefined {
	const bytes = entries.get(entryPath);
	return bytes ? UTF8_DECODER.decode(bytes) : undefined;
}

/** Where {@link extractArchive} writes one selected member. */
export interface ExtractTarget {
	/** Path under the extraction dir. */
	path: string;
	/** Permission bits for a file, in place of the recorded ones. */
	mode?: number;
}

/** Options for {@link extractArchive}. */
export interface ExtractArchiveOptions extends OpenArchiveOptions {
	/**
	 * Picks the members to write and where: `undefined` skips the entry. Every
	 * member is written at its archive path when unset; a symlink cannot move.
	 */
	select?: (entry: ArchiveIndexEntry) => ExtractTarget | undefined;
	/** Stops extraction between members once aborted. */
	signal?: AbortSignal;
}

/**
 * Extract every member (or every {@link ExtractArchiveOptions.select}ed one) to
 * `destDir`: files (with mode bits when recorded), directories, and symlinks
 * (targets validated to stay inside `destDir`). Entries that would escape via
 * `..` or absolute paths are rejected. Returns the number of filesystem entries written.
 */
export async function extractArchive(
	input: ArchiveSource,
	destDir: string,
	options: ExtractArchiveOptions = {},
): Promise<number> {
	const { select, signal } = options;
	const archive = await openArchive(input, options);
	const extractRoot = path.resolve(destDir);
	await fs.mkdir(extractRoot, { recursive: true });
	let count = 0;

	// Directories first so empty ones materialize, then files, then symlinks
	// (a symlink's target may be created after it in index order).
	const files: { path: string; output: string; mode?: number }[] = [];
	const links: { path: string; output: string; target: string }[] = [];
	for (const entry of archive.indexEntries()) {
		const target = select ? select(entry) : { path: entry.path };
		if (!target) continue;
		const outputPath = path.resolve(extractRoot, target.path);
		if (outputPath !== extractRoot && !outputPath.startsWith(extractRoot + path.sep)) {
			throw new ArchiveError(`Archive entry escapes extraction dir: ${entry.path}`);
		}
		if (entry.storage?.type === "link") {
			// Link targets are archive-root-relative, so a link only extracts at its own path.
			if (target.path !== entry.path) {
				throw new ArchiveError(`Archive symlink cannot be relocated: ${entry.path} -> ${target.path}`);
			}
			links.push({ path: entry.path, output: target.path, target: entry.storage.targetPath });
			continue;
		}
		if (entry.isDirectory) {
			await fs.mkdir(outputPath, { recursive: true });
			count++;
			continue;
		}
		files.push({ path: entry.path, output: target.path, mode: target.mode ?? entry.mode });
	}

	for (const file of files) {
		signal?.throwIfAborted();
		const extracted = await archive.readFile(file.path);
		const outputPath = path.resolve(extractRoot, file.output);
		await Bun.write(outputPath, extracted.bytes);
		const permissions = (file.mode ?? 0) & 0o777;
		if (permissions) await fs.chmod(outputPath, permissions);
		count++;
	}

	for (const link of links) {
		signal?.throwIfAborted();
		const outputPath = path.resolve(extractRoot, link.output);
		// Reader link targets are archive-root-relative (raw targets survive
		// only for links that escape the root, which cannot be materialized).
		// Rewrite to a target relative to the link's own directory so the
		// symlink resolves correctly on disk.
		const normalizedTarget = normalizeArchiveLookupPath(link.target);
		if (normalizedTarget === undefined) {
			throw new ArchiveError(`Archive symlink escapes extraction dir: ${link.path} -> ${link.target}`);
		}
		const resolvedTarget = path.resolve(extractRoot, normalizedTarget);
		if (resolvedTarget !== extractRoot && !resolvedTarget.startsWith(extractRoot + path.sep)) {
			throw new ArchiveError(`Archive symlink escapes extraction dir: ${link.path} -> ${link.target}`);
		}
		await fs.mkdir(path.dirname(outputPath), { recursive: true });
		const relativeTarget = path.relative(path.dirname(outputPath), resolvedTarget) || ".";
		const linkType = process.platform === "win32" && archive.getNode(link.path)?.isDirectory ? "dir" : "file";
		try {
			await fs.symlink(relativeTarget, outputPath, linkType);
		} catch (error) {
			if (process.platform !== "win32" || !hasFsCode(error, "EPERM")) throw error;
			// Windows without the symlink privilege: degrade to a directory
			// junction or a file copy so extraction still yields usable
			// content instead of failing the whole archive.
			if (linkType === "dir") {
				await fs.symlink(resolvedTarget, outputPath, "junction");
			} else {
				// Resolve through the archive, not the extraction order: this
				// link may target another link that has not materialized yet.
				// A dangling target cannot be copied without the symlink
				// privilege; skip the entry so the rest still extracts.
				const extracted = await archive.readFile(link.path).catch(() => undefined);
				if (!extracted) continue;
				// Keep symlink creation's exclusive destination semantics.
				await fs.writeFile(outputPath, extracted.bytes, { flag: "wx" });
				const permissions = (extracted.mode ?? 0) & 0o777;
				if (permissions) await fs.chmod(outputPath, permissions);
			}
		}
		count++;
	}

	return count;
}
