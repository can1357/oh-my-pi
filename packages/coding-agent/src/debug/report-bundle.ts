/**
 * Debug report bundle creation.
 *
 * Creates a .tar.gz archive with session data, logs, system info, and optional profiling data.
 */

import type { Dirent } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkProfile } from "@oh-my-pi/pi-natives";
import {
	APP_NAME,
	getAgentDir,
	getLogPath,
	getLogsDir,
	getReportsDir,
	isEnoent,
	localDay,
	logger,
	spillIdOfFileName,
} from "@oh-my-pi/pi-utils";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";
import { JSONL_SUFFIX } from "../advisor/transcript-names";
import { LOCAL_ROOT_DIR } from "../session/artifacts-dir-entries";
import { Settings } from "../config/settings";
import { buildBranchSecretObfuscator } from "../secrets";
import type { JsonValue, SecretObfuscator } from "../secrets/obfuscator";
import { SecretValueSet } from "../secrets/placeholder";
import { collectJsonKeysAndStringsRegexSecretValues, mapJsonKeysAndStrings } from "../secrets/placeholder-scan";
import type { SessionEntry, SessionHeader } from "../session/session-entries";
import { loadEntriesFromFile, readSessionHeaderId } from "../session/session-loader";
import { collectSubSessions, isSubSessionTranscriptName } from "../session/sub-sessions";
import { type AgentDebugSnapshot, formatAgentSnapshots, rawSseFileName } from "./agents";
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
	/** Every agent of the process with its latest request and raw SSE capture (`snapshotAgents` in `./agents`) */
	agents?: readonly AgentDebugSnapshot[];
	/** Optional session secret obfuscator to redact bundle text members. */
	obfuscator?: SecretObfuscator;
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
 * - agents.md: Every agent (main, subagents, advisors): status, model, activity, and its latest
 *   provider request's phase, timing, retries and headers
 * - raw-sse/<agent>.txt: Each agent's recent raw provider SSE diagnostics (when captured)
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
	const sanitizedEnv = sanitizeEnv(Bun.env as Record<string, string>);
	data["env.json"] = JSON.stringify(sanitizedEnv, null, 2);
	files.push("env.json");

	// Settings/config
	if (options.settings) {
		data["config.json"] = JSON.stringify(options.settings, null, 2);
		files.push("config.json");
	}

	// Every agent's state, latest request and raw provider SSE capture
	if (options.agents && options.agents.length > 0) {
		data["agents.md"] = formatAgentSnapshots(options.agents);
		files.push("agents.md");
		for (const agent of options.agents) {
			if (agent.rawSse === undefined) continue;
			const name = `raw-sse/${rawSseFileName(agent.id)}`;
			data[name] = agent.rawSse;
			files.push(name);
		}
	}

	let obfuscator = options.obfuscator;
	if (!obfuscator) {
		try {
			let branch: SessionEntry[] = [];
			let cwd = process.cwd();
			if (options.sessionFile) {
				const fileEntries = await loadEntriesFromFile(options.sessionFile);
				const header = fileEntries.find((entry): entry is SessionHeader => entry.type === "session");
				branch = fileEntries.filter((entry): entry is SessionEntry => entry.type !== "session");
				if (header?.cwd) cwd = header.cwd;
			}
			const rawSettings = options.settings;
			const rawSecretsEnabled =
				rawSettings && typeof rawSettings === "object"
					? (rawSettings["secrets.enabled"] ??
						(rawSettings.secrets && typeof rawSettings.secrets === "object"
							? (rawSettings.secrets as Record<string, unknown>).enabled
							: undefined))
					: undefined;
			const settings =
				rawSecretsEnabled === "on" || rawSecretsEnabled === "auto" || rawSecretsEnabled === "off"
					? Settings.isolated({ "secrets.enabled": rawSecretsEnabled })
					: await Settings.loadReadOnly({ cwd });
			obfuscator = await buildBranchSecretObfuscator({
				branch,
				cwd,
				agentDir: getAgentDir(),
				settings,
			});
		} catch (error) {
			throw new Error(
				`Failed to initialize secret redactor for debug report bundle: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	const gzippedTextKeys = new Set<string>();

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
		await addDirectoryToArchive(data, files, artifactsDir, "artifacts", obfuscator, gzippedTextKeys);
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

	if (obfuscator?.hasSecrets()) {
		const structuredValues = new Map<string, unknown>();
		if (options.settings) structuredValues.set("config.json", options.settings);
		structuredValues.set("env.json", sanitizedEnv);
		const textKeys = Object.keys(data).filter(
			key =>
				(key === "config.json" ||
					key === "env.json" ||
					key === "agents.md" ||
					key.startsWith("raw-sse/") ||
					key === "session.jsonl" ||
					key === "logs.txt" ||
					key === "session-logs.txt" ||
					key.startsWith("artifacts/")) &&
				typeof data[key] === "string",
		);
		obfuscator.withOutputRedaction(() => {
			obfuscator.batch(() => {
				const sharedRegexValues = new SecretValueSet();
				const collectText = (text: string): void => {
					for (const val of obfuscator.collectRegexSecretValuesForObfuscation(text)) {
						sharedRegexValues.add(val);
					}
				};
				const collectJson = (value: unknown): void => {
					for (const val of collectJsonKeysAndStringsRegexSecretValues(obfuscator, value as JsonValue)) {
						sharedRegexValues.add(val);
					}
				};
				const parseLineJson = (line: string): { parsed: unknown } | undefined => {
					const trimmed = line.trim();
					if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined;
					try {
						return { parsed: JSON.parse(trimmed) };
					} catch {
						return undefined;
					}
				};
				const parseSseDataJson = (line: string): { prefix: string; parsed: unknown } | undefined => {
					const match = /^(\s*data:\s*)(.*)$/.exec(line);
					if (!match) return undefined;
					const payload = parseLineJson(match[2]!);
					return payload ? { prefix: match[1]!, parsed: payload.parsed } : undefined;
				};

				for (const key of textKeys) {
					if (structuredValues.has(key)) {
						collectJson(structuredValues.get(key));
						continue;
					}
					const raw = data[key] as string;
					if (key.endsWith(".json")) {
						try {
							const parsed: unknown = JSON.parse(raw);
							structuredValues.set(key, parsed);
							collectJson(parsed);
							continue;
						} catch {
							// Fall back to raw text collection when JSON is malformed.
						}
					}
					if (
						key === "session.jsonl" ||
						key === "logs.txt" ||
						key === "session-logs.txt" ||
						key.endsWith(".jsonl") ||
						key.endsWith(".jsonl.gz") ||
						key.endsWith(".log")
					) {
						for (const line of raw.split("\n")) {
							const json = parseLineJson(line);
							if (json) collectJson(json.parsed);
							else collectText(line);
						}
						continue;
					}
					if (key.startsWith("raw-sse/")) {
						for (const line of raw.split("\n")) {
							const sse = parseSseDataJson(line);
							if (sse) collectJson(sse.parsed);
							else collectText(line);
						}
						continue;
					}
					collectText(raw);
				}

				const redactText = (text: string): string => obfuscator.obfuscate(text, sharedRegexValues);
				const redactJson = (value: unknown): unknown => mapJsonKeysAndStrings(value as JsonValue, redactText);

				for (const key of textKeys) {
					if (structuredValues.has(key)) {
						data[key] = JSON.stringify(redactJson(structuredValues.get(key)), null, 2);
						continue;
					}
					const raw = data[key] as string;
					if (
						key === "session.jsonl" ||
						key === "logs.txt" ||
						key === "session-logs.txt" ||
						key.endsWith(".jsonl") ||
						key.endsWith(".jsonl.gz") ||
						key.endsWith(".log")
					) {
						data[key] = raw
							.split("\n")
							.map(line => {
								const json = parseLineJson(line);
								return json ? JSON.stringify(redactJson(json.parsed)) : redactText(line);
							})
							.join("\n");
						continue;
					}
					if (key.startsWith("raw-sse/")) {
						data[key] = raw
							.split("\n")
							.map(line => {
								const sse = parseSseDataJson(line);
								if (!sse) return redactText(line);
								const redacted = redactJson(sse.parsed);
								if (
									redacted &&
									typeof redacted === "object" &&
									!Array.isArray(redacted) &&
									"delta" in redacted &&
									redacted.delta &&
									typeof redacted.delta === "object" &&
									!Array.isArray(redacted.delta) &&
									typeof (redacted.delta as Record<string, unknown>).partial_json === "string"
								) {
									const delta = { ...(redacted.delta as Record<string, unknown>) };
									try {
										delta.partial_json = JSON.stringify(redactJson(JSON.parse(delta.partial_json as string)));
									} catch {
										delta.partial_json = "[redacted partial_json]";
									}
									return `${sse.prefix}${JSON.stringify({ ...redacted, delta })}`;
								}
								return `${sse.prefix}${JSON.stringify(redacted)}`;
							})
							.join("\n");
						continue;
					}
					data[key] = redactText(raw);
				}
			});
		});
	}
	for (const key of gzippedTextKeys) {
		const value = data[key];
		if (typeof value === "string") {
			data[key] = Bun.gzipSync(new TextEncoder().encode(value));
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
	obfuscator: SecretObfuscator | undefined,
	gzippedTextKeys: Set<string>,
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
			await addDirectoryToArchive(data, files, entryPath, archivePath, obfuscator, gzippedTextKeys);
			continue;
		}
		if (!entry.isFile()) continue;
		try {
			const bytes = await Bun.file(entryPath).bytes();
			if (entry.name.endsWith(".jsonl.gz") && obfuscator?.hasSecrets()) {
				try {
					data[archivePath] = new TextDecoder("utf-8", { fatal: true }).decode(Bun.gunzipSync(bytes));
					gzippedTextKeys.add(archivePath);
				} catch {
					data[archivePath] = bytes;
				}
			} else if (!bytes.includes(0)) {
				try {
					data[archivePath] = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
				} catch {
					data[archivePath] = bytes;
				}
			} else {
				data[archivePath] = bytes;
			}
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

/** One session artifact directory, `<sessions>/<project>/<session>/`, and when its session was last used. */
interface ArtifactDir {
	path: string;
	/** Newer of the directory's and its transcript's (`<session>.jsonl`) mtime; a resumed session stays fresh. */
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
 * Session artifact directories under `sessionsDir`. Sessions live in one folder per project
 * (`<project>/<session>.jsonl`), each with its artifact directory beside it (`<project>/<session>/`);
 * project folders and transcripts are never artifacts.
 */
async function listArtifactDirs(sessionsDir: string): Promise<ArtifactDir[]> {
	const dirs: ArtifactDir[] = [];
	for (const project of await subdirectories(sessionsDir)) {
		const projectDir = path.join(sessionsDir, project);
		for (const session of await subdirectories(projectDir)) {
			const dirPath = path.join(projectDir, session);
			let lastUsed: Date;
			try {
				lastUsed = (await fs.stat(dirPath)).mtime;
			} catch {
				continue;
			}
			try {
				const transcriptMtime = (await fs.stat(`${dirPath}.jsonl`)).mtime;
				if (transcriptMtime > lastUsed) lastUsed = transcriptMtime;
			} catch {
				// Orphaned artifacts: the transcript is gone, so the directory's own mtime decides.
			}
			dirs.push({ path: dirPath, lastUsed });
		}
	}
	return dirs;
}

// ArtifactManager.allocatePath wrote <id>.<tool>.log. Match the old reader before b279532036 folded artifact:// into local://.
const LEGACY_SPILL_NAME = /^(\d+)\..*\.log$/;
// The suffixes are from writeArtifact and replaceAfterWindowsRenameFailure, respectively.
const SPILL_UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
const SPILL_LEFTOVER_SUFFIX = new RegExp(String.raw`(?:\.tmp-${SPILL_UUID}|\.\d+\.${SPILL_UUID}\.bak)$`);

interface SpillDir {
	directory: string;
	spills: string[];
	pruneBoundary: string;
}

/** State one session's walk fills: its last use. */
interface SessionWalk {
	lastUsed: Date;
}

/**
 * The session folder is a spill root, and so is each child directory beside a regular transcript that subagent
 * discovery reads (`isSubSessionTranscriptName` with the default scope): an advisor transcript or a transcript
 * whose name holds `.bak` makes no spill root.
 * Every regular `.jsonl` file directly in a spill root can raise the session's last-use date.
 * Compare names exactly: only a child named exactly `LOCAL_ROOT_DIR` (`local`) has the local role. No child
 * with that name, in any case, is a spill root: a clone with that id, or a clone folder on a case-insensitive
 * volume, can share the folder with the session's `local://` root.
 * Only roots look for transcripts and descend into children.
 * Select regular legacy spills at roots and regular `<N>.log` spills in local directories,
 * including write leftovers for both. Never follow symlinked spill directories.
 */
async function* sessionSpillDirs(
	directory: string,
	pruneBoundary: string,
	walk: SessionWalk,
	isSpillRoot: boolean,
	isSpillLocal = false,
): AsyncGenerator<SpillDir> {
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
				yield* sessionSpillDirs(path.join(directory, name), pruneBoundary, walk, isRoot, isLocal);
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

/** One session's spill directories in its folder, and its last use. */
interface SpillGroup {
	spillDirs: SpillDir[];
	lastUsed: Date;
}

/** Walk one session's folder whole: its spill directories, and its last use with every transcript in its spill roots. */
async function walkSession(dir: ArtifactDir): Promise<SpillGroup> {
	const walk: SessionWalk = { lastUsed: dir.lastUsed };
	const spillDirs = await Array.fromAsync(sessionSpillDirs(dir.path, dir.path, walk, true));
	return { spillDirs, lastUsed: walk.lastUsed };
}

/** Walk the folder of every session in the sessions folder: one group per session, with its spills and its last use. */
async function collectSpillGroups(sessionsDir: string): Promise<SpillGroup[]> {
	const groups: SpillGroup[] = [];
	for (const dir of await listArtifactDirs(sessionsDir)) groups.push(await walkSession(dir));
	return groups;
}

/** Remove `directory`, then each parent that it leaves empty, up to and including the session folder (`pruneBoundary`). */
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
 * Count and size spills of any age in the folders of sessions in the sessions folder. The oldest date is the
 * earliest last use among sessions with spills. A session's last use is its newest mtime from its folder, its
 * transcript, or a regular transcript directly in a spill root.
 * Read only the folders of sessions in the sessions folder: read no transcript header and nothing outside the
 * sessions folder. Saved tool outputs in a Windows `%TEMP%/omp-local/<session id>` folder stay: neither counted
 * nor removed.
 */
export async function getArtifactCacheStats(
	sessionsDir: string,
): Promise<{ count: number; totalSize: number; oldestDate: Date | null }> {
	let count = 0;
	let totalSize = 0;
	let oldestDate: Date | null = null;
	for (const { spillDirs, lastUsed } of await collectSpillGroups(sessionsDir)) {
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
 * Remove and count spills of sessions whose last use is more than `daysOld` days old. A session's last use is
 * the newest mtime of its folder, its transcript, and regular transcripts directly in its spill roots.
 * Read only the folders of sessions in the sessions folder: read no transcript header and nothing outside the
 * sessions folder. Saved tool outputs in a Windows `%TEMP%/omp-local/<session id>` folder stay: neither counted
 * nor removed.
 * Keep other files. Remove only directories the clear leaves empty, up to the session folder.
 */
export async function clearArtifactCache(sessionsDir: string, daysOld: number = 30): Promise<{ removed: number }> {
	const cutoff = new Date();
	cutoff.setDate(cutoff.getDate() - daysOld);
	let removed = 0;
	for (const { spillDirs, lastUsed } of await collectSpillGroups(sessionsDir)) {
		if (lastUsed >= cutoff) continue;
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
