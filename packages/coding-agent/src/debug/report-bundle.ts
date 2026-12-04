/**
 * Debug report bundle creation.
 *
 * Creates a .tar.gz archive with session data, logs, system info, and optional profiling data.
 */

import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { WorkProfile } from "@oh-my-pi/pi-natives";
import {
	APP_NAME,
	getCustomSessionFilesDir,
	getLogPath,
	getLogsDir,
	getReportsDir,
	getTerminalSessionsDir,
	isEnoent,
	localDay,
	logger,
	normalizePathForComparison,
	spillIdOfFileName,
} from "@oh-my-pi/pi-utils";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import { JSONL_SUFFIX } from "../advisor/transcript-names";
import { resolveLocalRoot } from "../internal-urls/local-root";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";
import { readSessionHeaderId } from "../session/session-loader";
import { collectBreadcrumbSessionFiles, collectRegisteredSessionPaths } from "../session/session-paths";
import { collectSubSessions, isSubSessionTranscriptName } from "../session/sub-sessions";
import type { CpuProfile, MemoryStats } from "./profiler";
import { collectSystemInfo, sanitizeEnv } from "./system-info";

/** Maximum number of log lines to load into memory at once. */
const MAX_LOG_LINES = 5000;

/** Maximum bytes to read from the tail of a log file (2 MB). */
const MAX_LOG_BYTES = 2 * 1024 * 1024;

/** The last `n` lines of `text`, dropping its first line when that line is cut. */
function lastLines(text: string, startsMidLine: boolean, n: number): string {
	const lines = text.split("\n");
	if (startsMidLine) lines.shift();
	return lines.slice(-n).join("\n");
}

/** Read last N lines from a file, reading at most `maxBytes` from the tail. */
async function readLastLines(filePath: string, n: number, maxBytes = MAX_LOG_BYTES): Promise<string> {
	try {
		const file = Bun.file(filePath);
		const size = file.size;
		const start = Math.max(0, size - maxBytes);
		const content = start > 0 ? await file.slice(start, size).text() : await file.text();
		return lastLines(content, start > 0, n);
	} catch (err) {
		if (isEnoent(err)) return "";
		throw err;
	}
}

export interface ReportBundleOptions {
	/** Session file path */
	sessionFile: string | undefined;
	/** Settings to include */
	settings?: Record<string, unknown>;
	/** CPU profile (for performance reports) */
	cpuProfile?: CpuProfile;
	/** Numeric memory statistics, never raw heap contents */
	memoryStats?: MemoryStats;
	/** Work profile (for work scheduling reports) */
	workProfile?: WorkProfile;
	/** Raw provider SSE diagnostics captured by the session buffer */
	rawSseText?: string;
}

export interface ReportBundleResult {
	path: string;
	files: string[];
}

export interface DebugLogSource {
	getInitialText(): Promise<string>;
	hasOlderLogs(): boolean;
	loadOlderLogs(limitDays?: number): Promise<string>;
}

/**
 * Create a debug report bundle.
 *
 * Bundle contents:
 * - session.jsonl: Current session transcript
 * - artifacts/: Current session's artifacts subtree (recursive), including any
 *   subagent session transcripts nested under it
 * - logs.txt: Recent log entries
 * - session-logs.txt: Today's log records of this session and its subagents
 * - system.json: OS, arch, CPU, memory, versions
 * - env.json: Sanitized environment variables
 * - config.json: Resolved settings
 * - profile.cpuprofile: CPU profile (performance report only)
 * - raw-sse.txt: Recent raw provider SSE diagnostics (when captured)
 * - profile.md: Markdown CPU profile (performance report only)
 * - memory.json: Numeric process and heap statistics (memory report only)
 * - work.folded: Work profile folded stacks (work report only)
 * - work.md: Work profile summary (work report only)
 * - work.svg: Work profile flamegraph (work report only)
 */
export async function createReportBundle(options: ReportBundleOptions): Promise<ReportBundleResult> {
	const reportsDir = getReportsDir();
	await fs.mkdir(reportsDir, { recursive: true });

	const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
	const outputPath = path.join(reportsDir, `omp-report-${timestamp}.tar.gz`);

	const data: Record<string, string | Uint8Array> = {};
	const files: string[] = [];

	// Collect system info
	const systemInfo = await collectSystemInfo();
	data["system.json"] = JSON.stringify(systemInfo, null, 2);
	files.push("system.json");

	// Sanitized environment
	data["env.json"] = JSON.stringify(sanitizeEnv(Bun.env as Record<string, string>), null, 2);
	files.push("env.json");

	// Settings/config
	if (options.settings) {
		data["config.json"] = JSON.stringify(options.settings, null, 2);
		files.push("config.json");
	}

	// Recent raw provider SSE diagnostics
	if (options.rawSseText && options.rawSseText.trim().length > 0) {
		data["raw-sse.txt"] = options.rawSseText;
		files.push("raw-sse.txt");
	}

	// Session file
	if (options.sessionFile) {
		try {
			const sessionContent = await Bun.file(options.sessionFile).text();
			data["session.jsonl"] = sessionContent;
			files.push("session.jsonl");
		} catch {
			// Session file might not exist yet
		}

		// Artifacts subtree (same path without .jsonl). Recursing captures the
		// current session's nested subagent transcripts and their artifacts while
		// staying inside this session's own directory — unrelated co-located
		// sessions in the sessions root are never touched (#8648).
		const artifactsDir = options.sessionFile.slice(0, -6);
		await addDirectoryToArchive(data, files, artifactsDir, "artifacts");
	}

	// Recent logs (last 1000 lines) across every same-day process. PID-qualified
	// filenames mean a report generated from a later invocation must still gather
	// the crashed process's log, so read all of today's files, not just our own.
	// Every record those files hold for this session or its subagents goes to
	// session-logs.txt, however far back in the file it sits.
	const { tails, sessionLines } = await collectSameDayLogs(1000, await collectSessionIds(options.sessionFile));
	if (tails) {
		data["logs.txt"] = tails;
		files.push("logs.txt");
	}
	if (sessionLines) {
		data["session-logs.txt"] = sessionLines;
		files.push("session-logs.txt");
	}

	// CPU profile
	if (options.cpuProfile) {
		data["profile.cpuprofile"] = options.cpuProfile.data;
		files.push("profile.cpuprofile");
		data["profile.md"] = options.cpuProfile.markdown;
		files.push("profile.md");
	}

	// Memory statistics exclude heap contents, which can contain credentials.
	if (options.memoryStats) {
		data["memory.json"] = JSON.stringify(options.memoryStats, null, 2);
		files.push("memory.json");
	}

	// Work profile
	if (options.workProfile) {
		data["work.folded"] = options.workProfile.folded;
		files.push("work.folded");
		data["work.md"] = options.workProfile.summary;
		files.push("work.md");
		if (options.workProfile.svg) {
			data["work.svg"] = options.workProfile.svg;
			files.push("work.svg");
		}
	}

	// Write archive
	await writeArchive(outputPath, "tar.gz", Object.entries(data));

	return { path: outputPath, files };
}

/** Recursively add every file under a directory to the archive. */
async function addDirectoryToArchive(
	data: Record<string, string | Uint8Array>,
	files: string[],
	dirPath: string,
	archivePrefix: string,
): Promise<void> {
	let entries: Dirent[];
	try {
		entries = await fs.readdir(dirPath, { withFileTypes: true });
	} catch {
		// Directory doesn't exist
		return;
	}
	for (const entry of entries) {
		const entryPath = path.join(dirPath, entry.name);
		const archivePath = `${archivePrefix}/${entry.name}`;
		if (entry.isDirectory()) {
			await addDirectoryToArchive(data, files, entryPath, archivePath);
			continue;
		}
		if (!entry.isFile()) continue;
		try {
			data[archivePath] = await Bun.file(entryPath).text();
			files.push(archivePath);
		} catch {
			// Skip files we can't read
		}
	}
}

/**
 * Ids of the session and its subagents, found the way `/export` finds subagent
 * transcripts, so other JSONL artifacts never pull in an unrelated session.
 */
async function collectSessionIds(sessionFile: string | undefined): Promise<Set<string>> {
	const ids = new Set<string>();
	if (!sessionFile) return ids;
	const ownId = await readSessionHeaderId(sessionFile).catch(() => undefined);
	if (ownId) ids.add(ownId);
	const subSessions = await collectSubSessions(sessionFile).catch(() => ({}));
	for (const sub of Object.values(subSessions)) if (sub.header) ids.add(sub.header.id);
	return ids;
}

/**
 * Concatenate the tail of every same-day process log so a report generated
 * after a crash still captures the fatal PID's `omp.<date>.<pid>.log`. Files
 * are ordered oldest-first by mtime and separated by a filename header.
 * `sessionLines` holds every record of those files whose `sessionId` is in
 * `sessionIds`, in the same file order, capped at the last {@link MAX_LOG_LINES}.
 */
async function collectSameDayLogs(
	linesPerFile: number,
	sessionIds: ReadonlySet<string>,
): Promise<{ tails: string; sessionLines: string }> {
	logger.flush();
	const logsDir = getLogsDir();
	// Log files are named with the local day (see localDay / RotatingFileSink),
	// so match them with the local day too — the UTC key misses the live log
	// between local midnight and UTC midnight.
	const today = localDay(new Date());
	const sameDay: Array<{ name: string; mtimeMs: number }> = [];
	try {
		const entries = await fs.readdir(logsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const match = LOG_FILE_PATTERN.exec(entry.name);
			if (!match || match[1] !== today) continue;
			try {
				const stat = await fs.stat(path.join(logsDir, entry.name));
				sameDay.push({ name: entry.name, mtimeMs: stat.mtimeMs });
			} catch {
				// File may have rotated away between readdir and stat.
			}
		}
	} catch {
		return { tails: "", sessionLines: "" };
	}
	sameDay.sort((a, b) => a.mtimeMs - b.mtimeMs);

	const chunks: string[] = [];
	const sessionLines: string[] = [];
	for (const { name } of sameDay) {
		const filePath = path.join(logsDir, name);
		if (sessionIds.size === 0) {
			const text = await readLastLines(filePath, linesPerFile);
			if (text) chunks.push(`===== ${name} =====\n${text}`);
			continue;
		}
		// One read serves both files, so the tail and the session lines agree;
		// the tail keeps the same byte cap as a tail read.
		let bytes: Uint8Array;
		try {
			bytes = await Bun.file(filePath).bytes();
		} catch (err) {
			if (isEnoent(err)) continue; // Rotated away since the listing.
			throw err;
		}
		const tailStart = Math.max(0, bytes.length - MAX_LOG_BYTES);
		const decoder = new TextDecoder();
		const text = lastLines(decoder.decode(bytes.subarray(tailStart)), tailStart > 0, linesPerFile);
		if (text) chunks.push(`===== ${name} =====\n${text}`);
		const lines = decoder.decode(bytes).split("\n");
		for (const line of lines) {
			if (!line.includes('"sessionId":')) continue;
			try {
				const { sessionId } = JSON.parse(line) as { sessionId?: unknown };
				if (typeof sessionId === "string" && sessionIds.has(sessionId)) sessionLines.push(line);
			} catch {
				// A torn last line of a live file.
			}
		}
		// Keep only what can reach the archive, file by file.
		if (sessionLines.length > MAX_LOG_LINES) sessionLines.splice(0, sessionLines.length - MAX_LOG_LINES);
	}
	return { tails: chunks.join("\n\n"), sessionLines: sessionLines.join("\n") };
}

const LOG_FILE_PATTERN = new RegExp(`^${APP_NAME}\\.(\\d{4}-\\d{2}-\\d{2})\\.\\d+\\.log(?:\\.\\d+)?$`);

export async function createDebugLogSource(): Promise<DebugLogSource> {
	const logsDir = getLogsDir();
	const todayPath = getLogPath();
	const todayName = path.basename(todayPath);
	let olderFiles: string[] = [];
	try {
		const entries = await fs.readdir(logsDir, { withFileTypes: true });
		const datedFiles = entries
			.filter(entry => entry.isFile())
			.map(entry => {
				const match = LOG_FILE_PATTERN.exec(entry.name);
				return match ? { name: entry.name, date: match[1] } : undefined;
			})
			.filter((entry): entry is { name: string; date: string } => entry !== undefined)
			.filter(entry => entry.name !== todayName)
			.sort((a, b) => b.date.localeCompare(a.date));
		olderFiles = datedFiles.map(entry => entry.name);
	} catch {
		olderFiles = [];
	}

	let cursor = 0;

	const getInitialText = async (): Promise<string> => {
		logger.flush();
		return readLastLines(todayPath, MAX_LOG_LINES);
	};

	const hasOlderLogs = (): boolean => cursor < olderFiles.length;

	const loadOlderLogs = async (limitDays: number = 1): Promise<string> => {
		if (!hasOlderLogs()) {
			return "";
		}
		const count = Math.max(1, limitDays);
		const slice = olderFiles.slice(cursor, cursor + count);
		cursor += slice.length;
		const chunks: string[] = [];
		for (const filename of slice.reverse()) {
			const filePath = path.join(logsDir, filename);
			try {
				const content = await readLastLines(filePath, MAX_LOG_LINES);
				if (content.length > 0) {
					chunks.push(content);
				}
			} catch (err) {
				if (!isEnoent(err)) {
					throw err;
				}
			}
		}
		return chunks.filter(chunk => chunk.length > 0).join("\n");
	};

	return {
		getInitialText,
		hasOlderLogs,
		loadOlderLogs,
	};
}

/** One session's artifact directory (which may not exist), transcript path, and initial last use. */
interface ArtifactDir {
	path: string;
	transcriptPath: string;
	/** Newest top-level directory or transcript mtime, before checking transcripts in spill roots. */
	lastUsed: Date;
}

/** Subdirectories of `dir`, skipping dot-entries (locks, markers). Missing or unreadable dirs yield nothing. */
async function subdirectories(dir: string): Promise<string[]> {
	try {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		return entries.filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).map(entry => entry.name);
	} catch {
		return [];
	}
}

/**
 * Sessions under `sessionsDir`, grouped by project. A session can have an artifact directory,
 * a regular `.jsonl` transcript, or both. Skip dot-entries, and keep the transcript's mtime
 * for transcript-only sessions.
 */
async function listArtifactDirs(sessionsDir: string): Promise<ArtifactDir[]> {
	const dirs: ArtifactDir[] = [];
	for (const project of await subdirectories(sessionsDir)) {
		const projectDir = path.join(sessionsDir, project);
		let entries: Dirent[];
		try {
			entries = await fs.readdir(projectDir, { withFileTypes: true });
		} catch {
			continue;
		}
		const directoryNames = new Set<string>();
		for (const entry of entries) {
			if (entry.isDirectory()) directoryNames.add(entry.name);
		}
		for (const entry of entries) {
			const { name } = entry;
			if (name.startsWith(".")) continue;
			if (entry.isDirectory()) {
				const dirPath = path.join(projectDir, name);
				const transcriptPath = `${dirPath}.jsonl`;
				let lastUsed: Date;
				try {
					lastUsed = (await fs.stat(dirPath)).mtime;
				} catch {
					continue;
				}
				try {
					const transcriptMtime = (await fs.stat(transcriptPath)).mtime;
					if (transcriptMtime > lastUsed) lastUsed = transcriptMtime;
				} catch {
					// Orphaned artifacts: the transcript is gone, so the directory's own mtime decides.
				}
				dirs.push({ path: dirPath, transcriptPath, lastUsed });
			} else if (entry.isFile() && name.endsWith(".jsonl")) {
				const stem = name.slice(0, -6);
				if (directoryNames.has(stem)) continue;
				const dirPath = path.join(projectDir, stem);
				try {
					// Use the filesystem's name matching for a directory with different casing.
					if ((await fs.lstat(dirPath)).isDirectory()) continue;
				} catch (err) {
					if (!isEnoent(err)) continue;
				}
				const transcriptPath = path.join(projectDir, name);
				try {
					const transcript = await fs.lstat(transcriptPath);
					if (transcript.isFile()) dirs.push({ path: dirPath, transcriptPath, lastUsed: transcript.mtime });
				} catch {
					// Skip a transcript that disappeared or became inaccessible.
				}
			}
		}
	}
	return dirs;
}

// ArtifactManager.allocatePath wrote <id>.<tool>.log. Match the old reader before b279532036 folded artifact:// into local://.
const LEGACY_SPILL_NAME = /^(\d+)\..*\.log$/;
// The suffixes are from writeArtifact and replaceAfterWindowsRenameFailure, respectively.
const SPILL_UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const SPILL_LEFTOVER_SUFFIX = new RegExp(String.raw`(?:\.tmp-${SPILL_UUID}|\.\d+\.${SPILL_UUID}\.bak)$`);

export interface ArtifactCacheOptions {
	platform?: NodeJS.Platform;
	tmpDir?: string;
	/** Registry of session files that the scan of the sessions folder cannot find (`<agentDir>/custom-session-files`). */
	customSessionFilesDir?: string;
	/** Terminal breadcrumbs, each naming its terminal's last session file (`<agentDir>/terminal-sessions`). */
	terminalSessionsDir?: string;
}

interface SpillDir {
	directory: string;
	spills: string[];
	pruneBoundary: string;
}

function isOutsideSessionDir(sessionDir: string, candidate: string): boolean {
	const relative = path.relative(sessionDir, candidate);
	return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/** State one session's walk fills: its last use and the temporary `local://` roots that it reaches. */
interface SessionWalk {
	lastUsed: Date;
	temporaryRoots: Set<string>;
	/** A session's header could not be read, so any temporary root may be in use. */
	rootsUnknown: boolean;
}

/**
 * The session folder is a spill root, and so is each child directory beside a regular transcript that subagent
 * discovery reads (`isSubSessionTranscriptName` with the default scope): an advisor transcript or a transcript
 * whose name holds `.bak` makes no spill root.
 * Every regular `.jsonl` file directly in a spill root can raise the session's last-use date.
 * Compare names exactly: only a child named exactly `LOCAL_ROOT_DIR` (`local`) has the local role. No child
 * with that name, in any case, is a spill root: a clone with that id, or a clone folder on a case-insensitive
 * volume, can share the folder with the session's `local://` root.
 * Only roots look for transcripts and descend into children. Each root also checks for a
 * temporary `local://` directory outside the session tree, even if the root itself is missing.
 * It adds that directory's path to `walk.temporaryRoots` and does not walk it: copies of a transcript
 * can share it, so the caller walks it once.
 * Select regular legacy spills at roots and regular `<N>.log` spills in local directories,
 * including write leftovers for both. Never follow symlinked spill directories.
 */
async function* sessionSpillDirs(
	directory: string,
	pruneBoundary: string,
	options: Required<ArtifactCacheOptions>,
	walk: SessionWalk,
	transcriptPath: string | undefined,
	isSpillLocal = false,
): AsyncGenerator<SpillDir> {
	const isSpillRoot = transcriptPath !== undefined;
	if (isSpillRoot) {
		const { platform, tmpDir } = options;
		const getArtifactsDir = () => directory;
		// Probe without an id: in-tree local roots need no transcript read.
		const candidate = resolveLocalRoot({ getArtifactsDir }, platform, tmpDir);
		if (isOutsideSessionDir(pruneBoundary, candidate)) {
			let id: string | undefined;
			try {
				id = await readSessionHeaderId(transcriptPath);
			} catch {
				// A read error other than a missing file: this session can use any temporary root.
				walk.rootsUnknown = true;
			}
			if (id !== undefined) {
				// Resolve the external leaf with the actual session id.
				const external = resolveLocalRoot({ getArtifactsDir, getSessionId: () => id }, platform, tmpDir);
				if (isOutsideSessionDir(pruneBoundary, external)) {
					// Reject a symlink at omp-local, but allow the OS temporary directory itself to be a symlink.
					const parent = await fs.lstat(path.dirname(external)).catch(() => undefined);
					if (parent?.isDirectory()) walk.temporaryRoots.add(external);
				}
			}
		}
	}

	let entries: Dirent[];
	try {
		if (!(await fs.lstat(directory)).isDirectory()) return;
		entries = await fs.readdir(directory, { withFileTypes: true });
	} catch {
		return;
	}

	let transcriptStems: Set<string> | undefined;
	if (isSpillRoot) {
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(JSONL_SUFFIX)) continue;
			if (isSubSessionTranscriptName(entry.name)) {
				(transcriptStems ??= new Set()).add(entry.name.slice(0, -JSONL_SUFFIX.length));
			}
			const mtime = (await fs.stat(path.join(directory, entry.name)).catch(() => undefined))?.mtime;
			if (mtime && mtime > walk.lastUsed) walk.lastUsed = mtime;
		}
	}

	let spills: string[] | undefined;
	for (const entry of entries) {
		if (isSpillRoot && entry.isDirectory()) {
			const name = entry.name;
			const isLocal = name === LOCAL_ROOT_DIR;
			const isRoot = name.toLowerCase() !== LOCAL_ROOT_DIR && (transcriptStems?.has(name) ?? false);
			if (isLocal || isRoot) {
				const child = path.join(directory, name);
				yield* sessionSpillDirs(
					child,
					pruneBoundary,
					options,
					walk,
					isRoot ? `${child}.jsonl` : undefined,
					isLocal,
				);
			}
		} else if (entry.isFile()) {
			const name = entry.name.replace(SPILL_LEFTOVER_SUFFIX, "");
			if ((isSpillRoot && LEGACY_SPILL_NAME.test(name)) || (isSpillLocal && spillIdOfFileName(name) !== undefined)) {
				(spills ??= []).push(path.join(directory, entry.name));
			}
		}
	}
	if (spills) yield { directory, spills, pruneBoundary };
}

/** Spill directories that share one last use: those in one session's folder, or those of one temporary root. */
interface SpillGroup {
	spillDirs: SpillDir[];
	lastUsed: Date;
	/** The clear removes nothing of this group in this run. */
	kept?: boolean;
}

/**
 * Walk one session whole: its spill directories in its folder, the temporary `local://` roots that its walk
 * reaches, whether a header that cannot be read leaves those roots unknown, and its last use with every
 * transcript in its spill roots.
 */
async function walkSession(
	dir: ArtifactDir,
	options: Required<ArtifactCacheOptions>,
): Promise<SpillGroup & Pick<SessionWalk, "temporaryRoots" | "rootsUnknown">> {
	const walk: SessionWalk = { lastUsed: dir.lastUsed, temporaryRoots: new Set(), rootsUnknown: false };
	const spillDirs = await Array.fromAsync(sessionSpillDirs(dir.path, dir.path, options, walk, dir.transcriptPath));
	return { spillDirs, temporaryRoots: walk.temporaryRoots, rootsUnknown: walk.rootsUnknown, lastUsed: walk.lastUsed };
}

/**
 * Session files that the custom-session-files registry and the terminal breadcrumbs name and that the walk of
 * the sessions folder did not list (`listed` holds the normalized transcript paths it listed): a transcript
 * outside the sessions folder, or a transcript-only symlink inside it. Keep a `.jsonl` file whose transcript or
 * folder (the file without `.jsonl`) exists; its last use is the newer mtime of those two that exist, following
 * a symlink. Return undefined when either folder cannot be read for a reason other than a missing folder.
 */
async function listOutsideSessionDirs(
	listed: ReadonlySet<string>,
	options: Required<ArtifactCacheOptions>,
): Promise<ArtifactDir[] | undefined> {
	const files = new Map<string, string>();
	let registered: string[];
	let breadcrumbs: string[];
	try {
		registered = await collectRegisteredSessionPaths(options.customSessionFilesDir);
		breadcrumbs = await collectBreadcrumbSessionFiles(options.terminalSessionsDir);
	} catch {
		// A session that cannot be read can use any temporary root, so no temporary root can be dated.
		return undefined;
	}
	for (const file of [...registered, ...breadcrumbs]) files.set(normalizePathForComparison(file), file);
	const dirs: ArtifactDir[] = [];
	for (const transcriptPath of files.values()) {
		if (!transcriptPath.endsWith(JSONL_SUFFIX) || listed.has(normalizePathForComparison(transcriptPath))) continue;
		const dirPath = transcriptPath.slice(0, -JSONL_SUFFIX.length);
		let lastUsed: Date | undefined;
		for (const target of [dirPath, transcriptPath]) {
			const mtime = (await fs.stat(target).catch(() => undefined))?.mtime;
			if (mtime && (!lastUsed || mtime > lastUsed)) lastUsed = mtime;
		}
		if (lastUsed) dirs.push({ path: dirPath, transcriptPath, lastUsed });
	}
	return dirs;
}

/**
 * Walk every session, then each temporary `local://` root once. Copies of a transcript share one session id,
 * so their sessions can reach the same root. Return one group per session, with the spills in its folder and
 * its last use, and one group per temporary root, with its spills and the newest last use of the sessions
 * that reach it. A session file that the custom-session-files registry or a terminal breadcrumb names, and
 * that the walk of the sessions folder did not list (outside the sessions folder, or a transcript-only symlink
 * inside it), dates each temporary root that it shares with a session in the sessions folder, but adds no
 * group: the spills in its own folder, and a temporary root that only such sessions reach, are neither counted
 * nor removed. When the registry or the terminal-sessions folder cannot be read for a reason other than a
 * missing folder, or a session's transcript header cannot be read for a reason other than a missing file,
 * neither the stats nor the clear throws: each temporary root's group is kept, so the clear removes no spill of
 * a temporary `local://` root in that run but still removes spills in the folders of sessions in the sessions
 * folder, and the stats count every spill.
 */
async function collectSpillGroups(sessionsDir: string, options: Required<ArtifactCacheOptions>): Promise<SpillGroup[]> {
	const groups: SpillGroup[] = [];
	const rootUses = new Map<string, Date>();
	const listed = new Set<string>();
	let rootsUnknown = false;
	for (const dir of await listArtifactDirs(sessionsDir)) {
		listed.add(normalizePathForComparison(dir.transcriptPath));
		const { spillDirs, temporaryRoots, lastUsed, rootsUnknown: unknown } = await walkSession(dir, options);
		if (unknown) rootsUnknown = true;
		groups.push({ spillDirs, lastUsed });
		for (const root of temporaryRoots) {
			const seen = rootUses.get(root);
			if (!seen || lastUsed > seen) rootUses.set(root, lastUsed);
		}
	}
	const outside = await listOutsideSessionDirs(listed, options);
	if (outside === undefined) rootsUnknown = true;
	for (const dir of outside ?? []) {
		// Skip the session's own spill groups: it only dates the roots that a session in the sessions folder reaches.
		const { temporaryRoots, lastUsed, rootsUnknown: unknown } = await walkSession(dir, options);
		if (unknown) rootsUnknown = true;
		for (const root of temporaryRoots) {
			const seen = rootUses.get(root);
			if (seen && lastUsed > seen) rootUses.set(root, lastUsed);
		}
	}
	for (const [root, lastUsed] of rootUses) {
		// A temporary root is no spill root, so its walk records nothing in its `SessionWalk`.
		const spillDirs = await Array.fromAsync(
			sessionSpillDirs(
				root,
				root,
				options,
				{ lastUsed, temporaryRoots: new Set(), rootsUnknown: false },
				undefined,
				true,
			),
		);
		groups.push({ spillDirs, lastUsed, kept: rootsUnknown });
	}
	return groups;
}

/** Prune empty directories up to the session folder in-tree, or only the temporary leaf outside it. */
async function pruneEmptySpillDirs(directory: string, pruneBoundary: string): Promise<void> {
	for (let dir = directory; ; dir = path.dirname(dir)) {
		try {
			await fs.rmdir(dir);
		} catch {
			return;
		}
		if (dir === pruneBoundary) return;
	}
}

/**
 * Count and size spills of any age, including spills in temporary `local://` roots.
 * Copies of a transcript can share one `%TEMP%/omp-local/<session id>` folder. The stats and the clear walk
 * that folder once, and the clear removes its spills only when each of those sessions is unused for 30 days.
 * The oldest date is the earliest last use among session folders and temporary roots with spills. A session's
 * last use is its newest mtime from its folder, its transcript, or a regular transcript directly in a spill root.
 * A temporary root's last use is the newest last use of the sessions that reach it.
 * A session file that the custom-session-files registry or a terminal breadcrumb names, and that the walk of
 * the sessions folder did not list (outside the sessions folder, or a transcript-only symlink inside it), dates
 * each temporary root that it shares with a session in the sessions folder; the stats count nothing in that
 * session's own folder. When the registry or the terminal-sessions folder cannot be read for a reason other
 * than a missing folder, or a session's transcript header cannot be read for a reason other than a missing
 * file, neither the stats nor the clear throws: the stats count every spill, and the clear removes no spill of a
 * temporary `local://` root in that run but still removes spills in the folders of sessions in the sessions
 * folder.
 */
export async function getArtifactCacheStats(
	sessionsDir: string,
	{
		platform = process.platform,
		tmpDir = os.tmpdir(),
		customSessionFilesDir = getCustomSessionFilesDir(),
		terminalSessionsDir = getTerminalSessionsDir(),
	}: ArtifactCacheOptions = {},
): Promise<{ count: number; totalSize: number; oldestDate: Date | null }> {
	const options = { platform, tmpDir, customSessionFilesDir, terminalSessionsDir };
	let count = 0;
	let totalSize = 0;
	let oldestDate: Date | null = null;
	for (const { spillDirs, lastUsed } of await collectSpillGroups(sessionsDir, options)) {
		const previousCount = count;
		for (const { spills } of spillDirs) {
			for (const spill of spills) {
				try {
					const stat = await fs.lstat(spill);
					if (!stat.isFile()) continue;
					count++;
					totalSize += stat.size;
				} catch {
					// Skip files removed or made inaccessible during the scan.
				}
			}
		}
		if (count > previousCount && (!oldestDate || lastUsed < oldestDate)) oldestDate = lastUsed;
	}
	return { count, totalSize, oldestDate };
}

/**
 * Remove and count spills only when their last use is more than `daysOld` days old. Spills in a session's
 * folder take the newest mtime of the session folder, its transcript, and regular transcripts directly in
 * its spill roots. Copies of a transcript can share one `%TEMP%/omp-local/<session id>` folder. The clear
 * and the stats walk that folder once, and the clear removes its spills only when each of those sessions
 * is unused for `daysOld` days, so the clear walks the sessions it keeps too.
 * A session file that the custom-session-files registry or a terminal breadcrumb names, and that the walk of
 * the sessions folder did not list (outside the sessions folder, or a transcript-only symlink inside it), dates
 * each temporary root that it shares with a session in the sessions folder; the clear removes nothing in that
 * session's own folder. When the registry or the terminal-sessions folder cannot be read for a reason other
 * than a missing folder, or a session's transcript header cannot be read for a reason other than a missing
 * file, neither the clear nor the stats throws: the clear removes no spill of a temporary `local://` root in
 * that run but still removes spills in the folders of sessions in the sessions folder, and the stats count
 * every spill.
 * Check in-tree spill directories and temporary `local://` roots, including for transcript-only sessions.
 * Keep other files. Remove only directories the clear leaves empty, and never the parents of a
 * temporary `local://` root.
 */
export async function clearArtifactCache(
	sessionsDir: string,
	daysOld: number = 30,
	{
		platform = process.platform,
		tmpDir = os.tmpdir(),
		customSessionFilesDir = getCustomSessionFilesDir(),
		terminalSessionsDir = getTerminalSessionsDir(),
	}: ArtifactCacheOptions = {},
): Promise<{ removed: number }> {
	const options = { platform, tmpDir, customSessionFilesDir, terminalSessionsDir };
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - daysOld);
	let removed = 0;
	for (const { spillDirs, lastUsed, kept } of await collectSpillGroups(sessionsDir, options)) {
		if (kept || lastUsed >= cutoff) continue;
		const changedDirs: Pick<SpillDir, "directory" | "pruneBoundary">[] = [];
		for (const { directory, spills, pruneBoundary } of spillDirs) {
			const previousCount = removed;
			for (const spill of spills) {
				try {
					await fs.unlink(spill);
					removed++;
				} catch {
					// Skip files that cannot be removed.
				}
			}
			if (removed > previousCount) changedDirs.push({ directory, pruneBoundary });
		}
		for (const { directory, pruneBoundary } of changedDirs) await pruneEmptySpillDirs(directory, pruneBoundary);
	}
	return { removed };
}
