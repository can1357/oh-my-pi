import {
	type ArchiveFormat,
	archiveFormatFromPath,
	parseArchivePathCandidates,
	sniffArchiveFormat,
} from "@oh-my-pi/pi-utils/ar";
import type { ToolSession } from "../sdk";
import { resolveReadPath } from "./path-utils";
import {
	findSuffixMatchCached,
	isNotFoundError,
	isRemoteMountPath,
	type SuffixMatchCache,
} from "./read-path-resolution";
import type { JsonSelector } from "./read-json";
import { parseSel } from "./read-selector";

/** Existing archive and the member or selector addressed by the read. */
export interface ResolvedArchiveReadPath {
	absolutePath: string;
	archiveSubPath: string;
	suffixResolution?: { from: string; to: string };
	/** Container format, when the file's extension does not name it (`report.docx:word/document.xml`). */
	format?: ArchiveFormat;
	/**
	 * Set by URL reads, which split an encoded member from its query themselves: the JSON query to apply
	 * when no member is named `archiveSubPath`, or null. Absent, `archiveSubPath` is split at its `?`.
	 */
	jsonQuery?: { memberPath: string; selector: JsonSelector } | null;
}

/** ZIP-container documents followed by a `:member` part (`doc.docx:word/document.xml`); bare reads convert to text. */
const ZIP_DOCUMENT_MEMBER_RE = /\.(?:docx|docm|dotx|xlsx|xlsm|pptx|pptm|odt|ods|odp|epub)(?=:)/gi;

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
 * names text (SPICE models), so `ar` needs the `!<arch>` header; other extensions are trusted until opened.
 */
export async function isClaimedArchive(archivePath: string, absolutePath: string): Promise<boolean> {
	if ((await Bun.file(absolutePath).stat()).isDirectory()) return false;
	return archiveFormatFromPath(archivePath) !== "ar" || hasMagic(absolutePath, "ar", 8);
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
): Promise<ResolvedArchiveReadPath | null> {
	for (const { archivePath, subPath } of parseArchivePathCandidates(readPath)) {
		const archiveSubPath = archivePath === readPath ? "" : subPath;
		const absolutePath = await resolveReadPath(archivePath, session.cwd);
		try {
			if (await isClaimedArchive(archivePath, absolutePath)) return { absolutePath, archiveSubPath };
			continue;
		} catch (error) {
			if (!isNotFoundError(error) || isRemoteMountPath(absolutePath)) continue;
		}
		const suffixMatch = await findSuffixMatchCached(session, suffixCache, archivePath, signal);
		if (!suffixMatch) continue;
		try {
			if (await isClaimedArchive(archivePath, suffixMatch.absolutePath)) {
				return {
					absolutePath: suffixMatch.absolutePath,
					archiveSubPath,
					suffixResolution: { from: archivePath, to: suffixMatch.displayPath },
				};
			}
		} catch (error) {
			if (!isNotFoundError(error)) throw error;
		}
	}
	return resolveZipDocumentMember(session, readPath);
}
