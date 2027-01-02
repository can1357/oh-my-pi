import { IMAGE_METADATA_HEADER_BYTES, splitPathAndSel } from "@oh-my-pi/pi-utils";
import {
	type ArchiveFormat,
	type ArchivePathCandidate,
	archiveFormatFromPath,
	parseArchivePathCandidates,
	SINGLE_STREAM_EXTENSION_ALTERNATION,
	sniffArchiveFormat,
} from "@oh-my-pi/pi-utils/ar";
import { peekFile } from "@oh-my-pi/pi-utils/peek-file";
import type { ToolSession } from "../sdk";
import { resolveReadPath } from "./path-utils";
import { isPlainJsonHeader, type JsonSelector, parseJsonSelector } from "./read-json";
import {
	findSuffixMatchCached,
	isNotFoundError,
	isRemoteMountPath,
	type SuffixMatchCache,
} from "./read-path-resolution";
import { parseSel } from "./read-selector";

/** Existing archive and the member or selector addressed by the read. */
export interface ResolvedArchiveReadPath {
	absolutePath: string;
	archiveSubPath: string;
	suffixResolution?: { from: string; to: string };
	/** Container format, when the file's extension does not name it (`report.docx:word/document.xml`). */
	format?: ArchiveFormat;
	/** Parsed JSON selector from a bare single-stream query (`example.json.gz?q=.ok`). */
	jsonSelector?: JsonSelector;
}

/** ZIP-container documents followed by a `:member` part (`doc.docx:word/document.xml`); bare reads convert to text. */
const ZIP_DOCUMENT_MEMBER_RE = /\.(?:docx|docm|dotx|xlsx|xlsm|pptx|pptm|odt|ods|odp|epub)(?=:)/gi;
/** Bare `?` selector boundary on single-stream compressed files (`example.json.gz?q=.ok`). */
const SINGLE_STREAM_QUERY_RE = new RegExp(`(?:${SINGLE_STREAM_EXTENSION_ALTERNATION})(?=\\?)`, "gi");

/**
 * Bare `?` JSON-selector candidates on single-stream compressed files. Only
 * recognized JSON selectors qualify, so literal names like `report.gz?download=1`
 * are never treated as archives.
 */
function parseSingleStreamQueryCandidates(readPath: string): (ArchivePathCandidate & { jsonSelector: JsonSelector })[] {
	const queryPath = splitPathAndSel(readPath).path;
	const normalized = queryPath.replace(/\\/g, "/");
	const seen = new Set<string>();
	const candidates: (ArchivePathCandidate & { jsonSelector: JsonSelector })[] = [];
	for (const match of normalized.matchAll(SINGLE_STREAM_QUERY_RE)) {
		const index = match.index;
		// `.tar.gz` is a compound container, not a single stream.
		if (normalized.slice(0, index).toLowerCase().endsWith(".tar")) continue;
		const end = index + match[0].length;
		const jsonSelector = parseJsonSelector(queryPath.slice(end + 1));
		if (!jsonSelector) continue;
		const archivePath = queryPath.slice(0, end);
		if (seen.has(archivePath)) continue;
		seen.add(archivePath);
		candidates.push({ archivePath, subPath: "", jsonSelector });
	}
	return candidates.sort((left, right) => right.archivePath.length - left.archivePath.length);
}

/** Whether the file's first `length` bytes sniff as `format`; an unreadable file does not. */
async function hasMagic(absolutePath: string, format: ArchiveFormat, length: number): Promise<boolean> {
	try {
		return sniffArchiveFormat(await Bun.file(absolutePath).slice(0, length).bytes()) === format;
	} catch {
		return false;
	}
}

/**
 * Whether the non-directory at `absolutePath` is the archive its extension names; stat errors throw. `.lib` also
 * names text (SPICE models), so `ar` needs the `!<arch>` header; JSON-selector reads also defer plain JSON stored
 * under an archive extension (e.g. HTTP-decoded `data.json.gz`) to `readJson`.
 */
async function isClaimedArchive(archivePath: string, absolutePath: string, hasJsonSelector = false): Promise<boolean> {
	const stat = await Bun.file(absolutePath).stat();
	if (stat.isDirectory()) return false;
	const format = archiveFormatFromPath(archivePath);
	if (format === "ar") return hasMagic(absolutePath, "ar", 8);
	if (hasJsonSelector && format !== undefined && stat.size > 0) {
		const isPlainJson = await peekFile(
			absolutePath,
			Math.min(stat.size, IMAGE_METADATA_HEADER_BYTES),
			isPlainJsonHeader,
		).catch(() => false);
		if (isPlainJson) return false;
	}
	return true;
}

/** `doc.docx:<member>` candidates: an existing ZIP file whose member part is no line selector. */
async function resolveZipDocumentMember(
	session: ToolSession,
	readPath: string,
): Promise<ResolvedArchiveReadPath | null> {
	const normalized = readPath.replace(/\\/g, "/");
	for (const match of normalized.matchAll(ZIP_DOCUMENT_MEMBER_RE)) {
		const end = (match.index ?? 0) + match[0].length;
		const subPath = normalized.slice(end + 1);
		if (subPath.length === 0 || parseSel(subPath).kind !== "none") continue;
		const absolutePath = await resolveReadPath(readPath.slice(0, end), session.cwd);
		const stat = await Bun.file(absolutePath)
			.stat()
			.catch(() => null);
		if (stat?.isFile() && (await hasMagic(absolutePath, "zip", 4))) {
			return { absolutePath, archiveSubPath: subPath, format: "zip" };
		}
	}
	return null;
}

/** Resolve a candidate container path without opening it or indexing its members. */
export async function resolveArchiveReadPath(
	session: ToolSession,
	readPath: string,
	suffixCache: SuffixMatchCache,
	signal?: AbortSignal,
	hasJsonSelector = false,
): Promise<ResolvedArchiveReadPath | null> {
	const candidates: (ArchivePathCandidate & { jsonSelector?: JsonSelector })[] = parseArchivePathCandidates(readPath);
	if (readPath.includes("?")) {
		candidates.push(...parseSingleStreamQueryCandidates(readPath));
	}
	for (const { archivePath, subPath, jsonSelector } of candidates) {
		const archiveSubPath = archivePath === readPath ? "" : subPath;
		const resolvedSelector = jsonSelector ? { jsonSelector } : undefined;
		const treatAsJsonSelector = archiveSubPath === "" && (jsonSelector !== undefined || hasJsonSelector);
		const absolutePath = await resolveReadPath(archivePath, session.cwd);
		try {
			if (await isClaimedArchive(archivePath, absolutePath, treatAsJsonSelector)) {
				return { absolutePath, archiveSubPath, ...resolvedSelector };
			}
			continue;
		} catch (error) {
			if (!isNotFoundError(error) || isRemoteMountPath(absolutePath)) continue;
		}
		const suffixMatch = await findSuffixMatchCached(session, suffixCache, archivePath, signal);
		if (!suffixMatch) continue;
		try {
			if (await isClaimedArchive(archivePath, suffixMatch.absolutePath, treatAsJsonSelector)) {
				return {
					absolutePath: suffixMatch.absolutePath,
					archiveSubPath,
					suffixResolution: { from: archivePath, to: suffixMatch.displayPath },
					...resolvedSelector,
				};
			}
		} catch (error) {
			if (!isNotFoundError(error)) throw error;
		}
	}
	return resolveZipDocumentMember(session, readPath);
}
