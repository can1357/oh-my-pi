import { ChangeJournal } from "../commit/selective/journal";
import { CHANGE_BLOBS_DIR, CHANGE_JOURNAL_FILE, LOCAL_ROOT_DIR } from "./artifacts-dir-entries";
import type { SessionModelPreset } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { cfgDefaultThinkingLevel } from "./settings";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
	ImageContent,
	Message,
	MessageAttribution,
	ServiceTierByFamily,
	TextContent,
	Usage,
} from "@oh-my-pi/pi-ai";
import {
	$env,
	directoryIsEnterable,
	directoryIsMissing,
	getBlobsDir,
	getProjectDir,
	getSessionsDir,
	isEexist,
	isEnoent,
	isEnotdir,
	isEnotempty,
	isFsError,
	isRecord,
	logger,
	pathIsWithin,
	spillIdOfFileName,
	stringifyJson,
	toError,
	withLoopPhase,
} from "@oh-my-pi/pi-utils";
import { isTaskToolDetails } from "../task/task-details";
import { isUserRequestEntry } from "./transcript/transcript-entry";
import { sessionHeaderFromPrefix } from "./session-header-id";
import { type AiuCall, callAiu, sessionAiu } from "./aiu-billing";
import type { SessionTreePosition } from "../modes/view-model/status-line/host";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { moveFileAcrossDevices, publishStagedFileSync, statPathByHandle } from "../utils/atomic-file";
import { hasAnnotationDraftsSync } from "../extensibility/custom-commands/bundled/annotate/draft-store";
import { resolveLocalRoot } from "../internal-urls/local-root";
import { ArtifactManager, type ArtifactManagerApi, ProjectLocation, type SpillAllocation } from "./artifacts";
import { type ProjectPathMove, remapMovePath } from "./move-control";
import { ProjectMoveWriter } from "./project-move-writer";
import { OfflineLeaseContention } from "./lease-client";
import { type BlobPutOptions, type BlobPutResult, BlobStore, lazyImageDataSync } from "./blob-store";
import { invalidateMessageCache } from "@oh-my-pi/pi-agent-core/compaction";
import { ColdStore, readColdTransiently } from "./cold-store";
import type { CompactionMethod } from "./compaction";
import {
	type BashExecutionMessage,
	type CustomMessage,
	type FileMentionMessage,
	type HookMessage,
	normalizeCustomMessagePayload,
	type PythonExecutionMessage,
	sanitizeRehydratedOpenAIResponsesAssistantMessage,
	stripInternalDetailsFields,
} from "./messages";
import {
	createInterruptedToolResults,
	SESSION_ACTIVATION_CUSTOM_TYPE,
	sessionExitFollowsLastMessage,
} from "./exit-diagnostics";
import {
	type BuildSessionContextOptions,
	buildBranchContext,
	type SessionContext,
	snapcompactHistoryBlockOptions,
} from "./session-context";
import { projectShakeBranch, SHAKE_DELTA_TYPE, type ShakeDelta } from "./shake-delta";
import { isToolArchive } from "./diagnostic-transcript";
import {
	type AssistantCacheStatistics,
	type BranchSummaryEntry,
	type CompactionEntry,
	type CredentialPinEntry,
	CURRENT_SESSION_VERSION,
	type CustomEntry,
	type CustomMessageEntry,
	EPHEMERAL_MODEL_CHANGE_ROLE,
	PREWALK_MODEL_CHANGE_ROLE,
	TEMPORARY_MODEL_CHANGE_ROLE,
	type FileEntry,
	type LabelEntry,
	type ModeChangeEntry,
	type ModelChangeEntry,
	type ModelFallbackCause,
	type ModelUsageEntry,
	type ModelUsageRecord,
	lastSelfSelectedLeafId,
	type NewSessionOptions,
	isAutomaticForkTrigger,
	type SessionForkTrigger,
	parseSessionOrigin,
	type ResetBoundaryEntry,
	type SamplingChangeEntry,
	type SamplingOverrides,
	type ServiceTierChangeEntry,
	sessionEntryLeafId,
	type SessionEntry,
	type SessionHeader,
	type PersistedSessionInit,
	type SessionInitEntry,
	type SessionMessageEntry,
	type SessionOrigin,
	type SessionTitleSource,
	type SessionSpend,
	type SessionTreeNode,
	TAN_FORK_BOUNDARY_CUSTOM_TYPE,
	type ThinkingLevelChangeEntry,
	TITLE_CHANGE_ENTRY_TYPE,
	type TitleChangeEntry,
	type TtsrInjectionEntry,
	type UsageStatistics,
} from "./session-entries";
import { readSessionHeaderIdSync } from "./session-header-id";
import { type SubagentTreeSpend, sessionSpend } from "./session-spend";
import { currentRuntimeIdentity, type RuntimeIdentity } from "./runtime-identity";
import {
	findMostRecentNonEmptySession,
	findRecentSessionContinuation,
	findSessionContinuation,
	isEmptySession,
	listAllSessions,
	listAllSessionsForPicker,
	listSessions,
	listSessionsForPicker,
	movesConversation,
	parseSessionFileName,
	type PickerListing,
	resolveExplicitSessionId,
	type SessionContinuation,
	type SessionInfo,
} from "./session-listing";
import {
	loadSessionFile,
	journalBodyMatch,
	normalizeAssistantUsage,
	parseSessionContent,
	readAppendJournal,
	readSessionHeaderId,
	resolveBlobRefsInEntries,
	resolveBlobRefsInEntriesSync,
	type SessionLoadResult,
	visitEntriesFromFile,
} from "./session-loader";
import { generateId, migrateToCurrentVersion } from "./session-migrations";
import {
	computeDefaultSessionDir,
	computeDefaultSessionDirAsync,
	hasPositiveMovedProjectEvidence,
	readTerminalBreadcrumbEntry,
	resolveManagedSessionRoot,
	worktreeSessionDirs,
	writeTerminalBreadcrumb,
} from "./session-paths";
import { forgetExternalizedBlobs, prepareEntryForPersistence } from "./session-persistence";
import { loadPinnedSessionIds, sortPinnedFirst } from "./session-pins";
import {
	customSessionStorage,
	FileSessionStorage,
	joinSessionLines,
	MemorySessionStorage,
	SessionFileMissingError,
	SessionFileReplacedError,
	type SessionLine,
	type SessionStorage,
	type SessionStorageWriter,
	SessionWriteConflictError,
} from "./session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "./session-title-slot";
import {
	additionalWorkspaceDirectories,
	normalizeSessionWorkspace,
	normalizeWorkspaceDirectory,
} from "./session-workspace";
import {
	recordPredictionAcceptance,
	recordPredictionOffers,
	recordSessionRecap,
	recordSessionTitle,
} from "./session-index";

const JSONL_SUFFIX_LENGTH = ".jsonl".length;
const DRAFT_ONLY_SESSION_MARKER = ".draft-only-session";
const DISCARDED_ENTRY_BRANCH_MARKER = "discarded-entry-branch";
/** `model_usage` purpose carrying the billed usage of an assistant turn removed by `discardEntryDurably`. */
const DISCARDED_TURN_USAGE_PURPOSE = "discarded-turn";
/**
 * Read-back-and-retry passes one full rewrite makes after meeting another
 * writer's entries. Each pass re-reads the file, so only a writer that appends
 * inside every read-to-publish window exhausts them.
 */
const MAX_WRITE_CONFLICT_RECOVERIES = 3;
/** Where an automatic fork branches off: the last entry it kept, and the session whose own turn that is. */
export interface SessionBranchOrigin {
	forkedAt: string | null;
	branchOf: string;
}

/** Bytes read from a session file to find its header when walking a rewind's `branchOf` chain. */
const SESSION_HEADER_PEEK_BYTES = 64 * 1024;

/** A fresh session id. */
export function mintSessionId(): string {
	return Bun.randomUUIDv7();
}

/**
 * `moveTo` refused before anything moved: another live omp process writes the
 * session, or the session file at the destination.
 */
export class SessionMoveRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionMoveRefusedError";
	}
}

function nowIso(): string {
	return new Date().toISOString();
}

function fileSafeTimestamp(iso: string): string {
	return iso.replace(/[:.]/g, "-");
}

function artifactsDirectoryFor(sessionFile: string | undefined): string | null {
	if (!sessionFile?.endsWith(".jsonl")) return null;
	return sessionFile.slice(0, -JSONL_SUFFIX_LENGTH);
}

function sessionLocalRoot(sessionDir: string | null, sessionId: string): string {
	return resolveLocalRoot({ getArtifactsDir: () => sessionDir, getSessionId: () => sessionId });
}

function publishStagedEntry(operation: StagedOperation): boolean {
	if (operation.kind === "dir") {
		try {
			fs.mkdirSync(operation.to);
		} catch (error) {
			if (!isEexist(error)) throw error;
			return fs.lstatSync(operation.to).isDirectory();
		}
	} else if (operation.kind === "symlink") {
		try {
			fs.symlinkSync(operation.target, operation.to);
		} catch (error) {
			if (!isFsError(error) || error.code !== "EEXIST") throw error;
		}
	} else {
		publishStagedFileSync(operation.from, operation.to);
	}
	return true;
}

function publishStagedArtifactsSync(stagingDir: string, destinationArtifactsDir: string): void {
	for (const entry of fs.readdirSync(stagingDir, { withFileTypes: true })) {
		const from = path.join(stagingDir, entry.name);
		const to = path.join(destinationArtifactsDir, entry.name);
		if (entry.isDirectory()) {
			if (publishStagedEntry({ kind: "dir", to })) publishStagedArtifactsSync(from, to);
		} else if (entry.isSymbolicLink()) {
			publishStagedEntry({ kind: "symlink", to, target: fs.readlinkSync(from) });
		} else if (entry.isFile()) {
			publishStagedEntry({ kind: "file", from, to });
		}
	}
}

function copySessionArtifactsSync(
	source: ArtifactCopyHop["source"],
	destinationArtifactsDir: string,
	scope: "complete" | "without-journal",
): boolean {
	let sourceArtifactsDir: string | null;
	if ("journal" in source) {
		let file = source.journal;
		try {
			file = fs.realpathSync(file);
		} catch (error) {
			if (!isEnoent(error)) logger.debug("Cannot resolve artifact source", { error: toError(error).message });
		}
		sourceArtifactsDir = artifactsDirectoryFor(file);
	} else sourceArtifactsDir = source.directory;
	if (!sourceArtifactsDir) return true;
	if (path.resolve(sourceArtifactsDir) === path.resolve(destinationArtifactsDir)) return true;
	let stagingDir: string | undefined;
	try {
		if (!fs.statSync(sourceArtifactsDir, { throwIfNoEntry: false })?.isDirectory()) return false;
		fs.mkdirSync(destinationArtifactsDir, { recursive: true });
		stagingDir = `${destinationArtifactsDir}.copy-${crypto.randomUUID()}`;
		const journal = path.join(sourceArtifactsDir, CHANGE_JOURNAL_FILE);
		const blobs = path.join(sourceArtifactsDir, CHANGE_BLOBS_DIR);
		fs.cpSync(sourceArtifactsDir, stagingDir, {
			recursive: true,
			force: false,
			errorOnExist: false,
			filter: scope === "without-journal" ? file => file !== journal && file !== blobs : undefined,
		});
		publishStagedArtifactsSync(stagingDir, destinationArtifactsDir);
		return true;
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to copy session artifacts", {
				sourceArtifactsDir,
				destinationArtifactsDir,
				error: toError(error).message,
			});
		}
		return false;
	} finally {
		if (stagingDir) {
			try {
				fs.rmSync(stagingDir, { recursive: true, force: true });
			} catch (error) {
				logger.warn("Failed to remove staged artifact copy", { stagingDir, error: toError(error).message });
			}
		}
	}
}

/**
 * Copy a session's artifact directory to another session, matching interactive
 * `/fork`. Never overwrites: a destination file written while the copy runs
 * (a session that already moved and kept working) wins over the source's copy.
 * Failures are logged, never thrown.
 */
type StagedOperation =
	| { kind: "dir"; to: string }
	| { kind: "symlink"; to: string; target: string }
	| { kind: "file"; from: string; to: string };

// Collect asynchronously, then publish synchronously: each destination
// mutation runs in the same turn as its supersession check, so a synchronous
// drain (flushSync) cannot interleave a consume/delete between check and link.
async function publishStagedArtifacts(
	stagingDir: string,
	destinationArtifactsDir: string,
	shouldPublish?: () => boolean,
): Promise<void> {
	const operations: StagedOperation[] = [];
	const collect = async (fromDir: string, toDir: string): Promise<void> => {
		for (const entry of await fs.promises.readdir(fromDir, { withFileTypes: true })) {
			const from = path.join(fromDir, entry.name);
			const to = path.join(toDir, entry.name);
			if (entry.isDirectory()) {
				operations.push({ kind: "dir", to });
				await collect(from, to);
			} else if (entry.isSymbolicLink()) {
				operations.push({ kind: "symlink", to, target: await fs.promises.readlink(from) });
			} else if (entry.isFile()) {
				operations.push({ kind: "file", from, to });
			}
		}
	};
	await collect(stagingDir, destinationArtifactsDir);
	let skipped: string | undefined;
	for (const operation of operations) {
		if (shouldPublish && !shouldPublish()) return;
		if (skipped && operation.to.startsWith(skipped)) continue;
		skipped = publishStagedEntry(operation) ? undefined : operation.to + path.sep;
	}
}

interface ArtifactCopyHop {
	source: { journal: string } | { directory: string };
	waitingForChanges?: boolean;
	staged?: { directory: string; destination: string } | "copying";
}

export async function copySessionArtifacts(
	sourceSessionFile: string,
	destinationSessionFile: string,
	shouldPublish?: () => boolean,
): Promise<void> {
	const destination = artifactsDirectoryFor(destinationSessionFile);
	if (destination) await stageSessionArtifacts({ source: { journal: sourceSessionFile } }, destination, shouldPublish);
}

async function stageSessionArtifacts(
	hop: ArtifactCopyHop,
	destinationArtifactsDir: string,
	shouldPublish?: () => boolean,
): Promise<void> {
	const { source } = hop;
	let sourceArtifactsDir: string | null;
	if ("journal" in source) {
		let file = source.journal;
		try {
			file = await fs.promises.realpath(file);
		} catch (error) {
			if (!isEnoent(error)) logger.debug("Cannot resolve artifact source", { error: toError(error).message });
		}
		sourceArtifactsDir = artifactsDirectoryFor(file);
	} else sourceArtifactsDir = source.directory;
	if (!sourceArtifactsDir) return;
	if (path.resolve(sourceArtifactsDir) === path.resolve(destinationArtifactsDir)) return;
	let stagingDir: string | undefined;
	try {
		if ((await fs.promises.stat(sourceArtifactsDir)).isDirectory()) {
			if (shouldPublish && !shouldPublish()) return;
			// Stage beside the destination and publish per file without
			// overwriting: an interrupted copy never leaves a partial file at
			// the destination, and a file the moved session already wrote wins.
			fs.mkdirSync(destinationArtifactsDir, { recursive: true });
			stagingDir = `${destinationArtifactsDir}.copy-${crypto.randomUUID()}`;
			hop.staged = "copying";
			await fs.promises.cp(sourceArtifactsDir, stagingDir, {
				recursive: true,
				force: false,
				errorOnExist: false,
			});
			hop.staged = { directory: stagingDir, destination: destinationArtifactsDir };
			await publishStagedArtifacts(stagingDir, destinationArtifactsDir, shouldPublish);
		}
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to copy session artifacts", {
				sourceArtifactsDir,
				destinationArtifactsDir,
				error: toError(error).message,
			});
		}
	} finally {
		hop.staged = undefined;
		if (stagingDir) {
			try {
				await fs.promises.rm(stagingDir, { recursive: true, force: true });
			} catch (error) {
				logger.warn("Failed to remove staged artifact copy", { stagingDir, error: toError(error).message });
			}
		}
	}
}

/** The spill id a file `prefix + name` of a session directory carries (`local/<id>.log`), if any. */
function artifactIdOf(name: string, prefix: string): string | undefined {
	if (prefix !== "local/") return undefined;
	const id = spillIdOfFileName(name);
	return id === undefined ? undefined : String(id);
}

/**
 * Move one directory entry without replacing anything that has appeared at
 * `to` since the caller listed the destination. `link(2)` refuses an existing
 * target where `rename(2)` would silently overwrite it; where hard links are
 * unavailable an exclusive copy keeps the same guarantee. A directory rename
 * only ever replaces an empty directory, which is harmless.
 */
async function moveEntryWithoutReplacing(from: string, to: string, isDirectory: boolean): Promise<void> {
	if (isDirectory) {
		await fs.promises.rename(from, to);
		return;
	}
	try {
		await fs.promises.link(from, to);
	} catch (err) {
		if (isEexist(err)) throw err;
		await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
	}
	try {
		await fs.promises.unlink(from);
	} catch (err) {
		// The entry has landed; a second copy left behind is not a failed move.
		if (!isEnoent(err)) logger.debug("Artifact placed but its source copy could not be removed", { from, to });
	}
}

/** What `destination` currently holds: entries by name, and the spill ids (`local/<id>.log`) already in use. */
async function destinationOccupancy(
	destination: string,
	prefix: string,
): Promise<{ occupants: Map<string, fs.Dirent>; takenIds: Set<string> }> {
	const present = await fs.promises.readdir(destination, { withFileTypes: true });
	const occupants = new Map(present.map(entry => [entry.name, entry]));
	const takenIds = new Set<string>();
	for (const entry of present) {
		const id = artifactIdOf(entry.name, prefix);
		if (id !== undefined) takenIds.add(id);
	}
	return { occupants, takenIds };
}

/**
 * Move `source`'s entries into `destination`, recursing into directories that
 * exist on both sides, then remove `source` once it is empty. Nothing at the
 * destination is ever replaced: an entry whose name — or, for `local/<id>.log`
 * spill files, whose id — is already taken stays at the source, as does one
 * whose move fails. Once moving has begun this never throws, so the caller is
 * never left with a session file rolled back away from artifacts that already
 * moved. Returns the entries left at the source, each with its reason.
 */
async function mergeDirectoryInto(
	source: string,
	destination: string,
	stranded: string[] = [],
	prefix = "",
): Promise<string[]> {
	let { occupants, takenIds } = await destinationOccupancy(destination, prefix);
	const strandedBefore = stranded.length;
	for (const entry of await fs.promises.readdir(source, { withFileTypes: true })) {
		const from = path.join(source, entry.name);
		const to = path.join(destination, entry.name);
		const label = prefix + entry.name;
		const id = artifactIdOf(entry.name, prefix);
		try {
			// A writer can publish another `<id>.*` file while earlier entries move,
			// and a different file name slips past link(2)'s EEXIST; list again right
			// before an id-bearing move so the check is one syscall old, not the
			// whole merge. Inside the boundary: a failed listing strands this entry
			// like a failed move would, instead of aborting a merge already under way.
			if (id !== undefined) ({ occupants, takenIds } = await destinationOccupancy(destination, prefix));
			const occupant = occupants.get(entry.name);
			if (occupant === undefined && (id === undefined || !takenIds.has(id))) {
				if (entry.isDirectory()) {
					try {
						await moveEntryWithoutReplacing(from, to, true);
					} catch (err) {
						if (!isFsError(err) || err.code !== "EXDEV") throw err;
						await fs.promises.mkdir(to);
						await mergeDirectoryInto(from, to, stranded, `${label}/`);
					}
				} else {
					await moveEntryWithoutReplacing(from, to, false);
				}
			} else if (occupant?.isDirectory() && entry.isDirectory()) {
				await mergeDirectoryInto(from, to, stranded, `${label}/`);
			} else {
				stranded.push(`${label} (${occupant === undefined ? "id" : "name"} taken)`);
			}
		} catch (err) {
			// ENOENT: the entry vanished under us (a writer's temp file); nothing to move.
			if (!isEnoent(err)) stranded.push(`${label} (${isFsError(err) ? err.code : String(err)})`);
		}
	}
	try {
		await fs.promises.rmdir(source);
	} catch (err) {
		// Still occupied by a collision recorded above, by an entry a writer landed
		// mid-merge, or held open (EBUSY): the directory stays behind.
		if (!isEnoent(err) && (stranded.length === strandedBefore || !isEnotempty(err))) {
			stranded.push(`${prefix || "."} (${isFsError(err) ? err.code : String(err)})`);
		}
	}
	return stranded;
}

/**
 * Relocate a session's artifacts directory for {@link SessionManager.moveTo}.
 *
 * The destination may already exist: a session moving back into a bucket it
 * lived in before finds its own `<id>/` there whenever a writer that captured
 * the old path — subagents adopt the parent's `ArtifactManager`, eval
 * subprocesses inherit `PI_ARTIFACTS_DIR` — kept writing after the move away.
 * Renaming onto an existing directory fails with a platform-specific code
 * (ENOTEMPTY, EEXIST, EPERM on Windows), so the fallback is decided by what is
 * there, not by the code: an existing directory is merged into.
 *
 * A name or spill id taken on both sides is left at the source rather than
 * resolved: `local://<id>.log` names one file of one directory, so
 * overwriting the destination copy or parking a renamed duplicate beside it
 * would each destroy or misdirect a referenced artifact. The copy already at
 * the destination keeps the id; the session's own copy stays at the source,
 * retained on disk under the path the header's `previousSessionFiles` records
 * but not reachable as a spill — two writers that shared one id
 * space cannot both be.
 */
async function relocateArtifactsDirectory(source: string, destination: string): Promise<"renamed" | "merged"> {
	try {
		await fs.promises.rename(source, destination);
		return "renamed";
	} catch (err) {
		// lstat on both sides: a symlink is never merged through, whichever end it
		// is on — the destination's target is not this session's directory, and a
		// symlinked source would have its target's contents moved out from under
		// it. Only a real directory on each side is a merge.
		const [occupant, origin] = await Promise.all([
			fs.promises.lstat(destination).catch((statErr: unknown) => {
				if (isEnoent(statErr)) return null;
				throw err;
			}),
			fs.promises.lstat(source),
		]);
		if (occupant === null && origin.isDirectory() && isFsError(err) && err.code === "EXDEV") {
			await fs.promises.mkdir(destination);
		} else if (occupant === null || !occupant.isDirectory() || !origin.isDirectory()) {
			throw err;
		}
	}
	const stranded = await mergeDirectoryInto(source, destination);
	if (stranded.length > 0) {
		logger.warn("Merged session artifacts into an existing directory; some entries left at source", {
			source,
			destination,
			stranded,
		});
	} else {
		logger.info("Merged session artifacts into an existing directory", { source, destination });
	}
	return "merged";
}

/**
 * Resolve a breadcrumb's recorded session file to its interactive root. Subagent
 * (and other artifact) sessions live inside a parent session's artifacts dir —
 * `<parent>.jsonl` strips its suffix to `<parent>/`, and a child writes
 * `<parent>/<agentId>.jsonl`. A breadcrumb that points at such a child — a
 * pre-fix poisoned crumb left by a subagent that opened in the parent's TTY, or
 * any nested artifact — must resolve back up to the top-level session so
 * `--continue` resumes the real conversation instead of a subagent transcript.
 */
function resolveBreadcrumbToInteractiveRoot(sessionFile: string): string {
	let current = path.resolve(sessionFile);
	// Walk up while the containing dir is itself a session's artifacts dir
	// (`<dir>.jsonl` exists). Capped to defend against pathological layouts.
	for (let depth = 0; depth < 8; depth++) {
		const parentSessionFile = `${path.dirname(current)}.jsonl`;
		if (!fs.existsSync(parentSessionFile)) return current;
		current = parentSessionFile;
	}
	return current;
}

function emptyUsageStatistics(): UsageStatistics {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		orchestrationInput: 0,
		orchestrationOutput: 0,
		orchestrationCacheRead: 0,
		premiumRequests: 0,
		cost: 0,
		subagentCost: 0,
		aiuNano: 0,
		aiuUnknownCalls: 0,
	};
}

function taskUsageFrom(details: unknown): Usage | undefined {
	if (details === null || typeof details !== "object") return undefined;
	const maybeUsage = (details as Record<string, unknown>).usage;
	return maybeUsage !== null && typeof maybeUsage === "object" ? (maybeUsage as Usage) : undefined;
}

function entryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "model_usage") return entry.usage;
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (message.role === "assistant") return message.usage;
	if (message.role === "toolResult" && message.toolName === "task") return taskUsageFrom(message.details);
	return undefined;
}

/** Complete incomplete assistant usage in loaded history; returns how many messages were repaired. */
function normalizeLoadedUsage(entries: readonly FileEntry[]): number {
	let repaired = 0;
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantUsage(entry.message)) {
			repaired++;
		}
	}
	return repaired;
}

function addUsage(target: UsageStatistics, usage: Usage | undefined): void {
	if (!usage) return;
	target.input += usage.input;
	target.output += usage.output;
	target.cacheRead += usage.cacheRead;
	target.cacheWrite += usage.cacheWrite;
	target.totalTokens += usage.totalTokens;
	target.orchestrationInput += usage.orchestration?.input ?? 0;
	target.orchestrationOutput += usage.orchestration?.output ?? 0;
	target.orchestrationCacheRead += usage.orchestration?.cacheRead ?? 0;
	target.premiumRequests += usage.premiumRequests ?? 0;
	target.cost += usage.cost.total;
}

/**
 * Zero the monetary attribution on one usage record in place, leaving token
 * counts untouched. Cost, credit meters, and premium-request counts describe
 * billing; forks that must not inherit spend (see {@link SessionManager.forkFrom}
 * `resetInheritedCost`) drop them while keeping the tokens compaction relies on.
 */
function resetUsageCost(usage: Usage | undefined): void {
	if (!usage) return;
	usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	usage.credits = undefined;
	usage.premiumRequests = undefined;
	usage.aiu = undefined;
	usage.aiuMissing = undefined;
}

/** Clear child billing kept in task results without discarding their token counts. */
function resetTaskResultBilling(details: unknown): void {
	if (!isTaskToolDetails(details)) return;
	resetUsageCost(taskUsageFrom(details));
	for (const result of details.results) {
		if (result === null || typeof result !== "object") continue;
		resetUsageCost(taskUsageFrom(result));
		resetNestedTaskBilling(result.extractedToolData);
	}
	const progress = details.progress;
	if (Array.isArray(progress)) {
		for (const item of progress) {
			if (item === null || typeof item !== "object") continue;
			if (typeof item.cost === "number") item.cost = 0;
			resetTaskResultBilling(item.inflightTaskDetails);
			resetNestedTaskBilling(item.extractedToolData);
		}
	}
}

/** Recurse only through task snapshots extracted from the task subprocess tool. */
function resetNestedTaskBilling(extractedToolData: Record<string, unknown[]> | undefined): void {
	const tasks = extractedToolData?.task;
	if (!Array.isArray(tasks)) return;
	for (const task of tasks) resetTaskResultBilling(task);
}

/**
 * `SessionHeader.inheritedThroughEntryId` for a session holding only `kept` of `all`: the last kept
 * entry at or before `marker` in `all`'s file order, so the inherited prefix still ends where it did.
 */
function inheritedMarkerWithin(
	kept: readonly SessionEntry[],
	all: readonly SessionEntry[],
	marker: string | undefined,
): string | undefined {
	if (marker === undefined) return undefined;
	const position = new Map(all.map((entry, index) => [entry.id, index]));
	const markerAt = position.get(marker);
	if (markerAt === undefined) return undefined;
	let inherited: string | undefined;
	for (const entry of kept) {
		const at = position.get(entry.id);
		if (at !== undefined && at <= markerAt) inherited = entry.id;
	}
	return inherited;
}

/**
 * End of `entries`' inherited prefix: the header's `inheritedThroughEntryId`, else, for a `/tan` clone
 * written before that marker, the entry before its last `tan-fork-boundary` (the boundary follows the
 * copied entries). Derived sessions carry the result as their header marker, so the prefix survives a
 * branch that drops the boundary itself.
 */
function inheritedPrefixEnd(marker: string | undefined, entries: readonly SessionEntry[]): string | undefined {
	if (marker !== undefined) return marker;
	let previous: string | undefined;
	let end: string | undefined;
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === TAN_FORK_BOUNDARY_CUSTOM_TYPE) {
			end = previous;
			continue;
		}
		previous = entry.id;
	}
	return end;
}

function isAssistantEntry(entry: SessionEntry): boolean {
	return entry.type === "message" && entry.message.role === "assistant";
}

function isDraftOnlyMetadataEntry(entry: SessionEntry): boolean {
	// Startup-recorded selector state that does not survive as user intent
	// once the draft is cleared. `mode_change` covers the `plan.defaultOnStartup`
	// path (interactive-mode.ts enters plan mode before draft restoration) and
	// `/plan` toggles that leave the session otherwise empty; entries carrying
	// real conversation state — messages, compactions, branch summaries,
	// custom/custom_message, session_init, labels, title/tool selection — never
	// reach this branch and always keep the file resumable.
	switch (entry.type) {
		case "model_change":
		case "thinking_level_change":
		case "service_tier_change":
		case "model_preset":
		case "mode_change":
		case "credential_pin":
			return true;
		case "custom":
			// A process start or session switch (`--restore` boundary), not conversation state.
			return entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE;
		default:
			return false;
	}
}

function orderedByTimestamp(a: SessionTreeNode, b: SessionTreeNode): number {
	return new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime();
}

function entriesByTimestamp(a: SessionEntry, b: SessionEntry): number {
	return new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
}

function sameTreePosition(a: SessionTreePosition | undefined, b: SessionTreePosition | undefined): boolean {
	if (a === undefined || b === undefined) return a === b;
	return a.ahead === b.ahead && a.branch?.index === b.branch?.index && a.branch?.count === b.branch?.count;
}

/**
 * The most recent model role on `branch`, or undefined when no model change
 * was recorded. `skipEphemeral` passes over temporary switches (retry fallback
 * hops, prewalk, context promotion), returning the role last assigned.
 */
export function lastModelChangeRole(
	branch: readonly SessionEntry[],
	options?: { skipEphemeral?: boolean },
): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "model_change") continue;
		const role = entry.role ?? "default";
		if (options?.skipEphemeral && (role === EPHEMERAL_MODEL_CHANGE_ROLE || role === PREWALK_MODEL_CHANGE_ROLE)) {
			continue;
		}
		return role;
	}
	return undefined;
}

/**
 * The newest of `entries` that {@link movesConversation}, when `branch` ends at it: where the
 * conversation stands. `undefined` when there is none, or the branch sits on an older entry or another branch.
 */
export function conversationTip(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): SessionEntry | undefined {
	const branchTip = branch.findLast(movesConversation);
	return branchTip && branchTip === entries.findLast(movesConversation) ? branchTip : undefined;
}

/**
 * Maintains the derived views over a session's entry list: id lookup, the
 * parent→children adjacency, the resolved label map, the active leaf, and the
 * running usage totals. Kept in lockstep with the manager's `#entries` so reads
 * stay O(1)/O(children) instead of rescanning the whole journal. Also backs
 * the main thread's read-only view of a worker-homed session's entries.
 */
export class SessionEntryIndex {
	#entriesById = new Map<string, SessionEntry>();
	#children = new Map<string | null, SessionEntry[]>();
	#labels = new Map<string, string>();
	#leaf: string | null = null;
	#usage = emptyUsageStatistics();
	// Branch memo: getBranch() walks leaf-to-root per call (array + Set +
	// reverse) on per-frame/per-turn paths. The branch only changes on
	// insert/rebuild/setLeaf, so cache the array keyed on (leaf, generation).
	// An insert that extends the current leaf appends to the memo in place
	// (O(1)) instead of discarding it. `branchView()` hands the memo out
	// read-only and live: it grows when such an insert lands, while a leaf
	// change or rebuild starts a fresh array (the old one is never mutated).
	#generation = 0;
	#branchCache:
		| {
				leaf: string | null | undefined;
				generation: number;
				branch: SessionEntry[];
				model?: { revision: number; scanned: number; projected?: SessionEntry[] };
		  }
		| undefined;
	/**
	 * Ids of the entries whose subtree holds a user turn ({@link isUserRequestEntry}): the
	 * branches a fork counts. Recovery paths that drop a failed reply branch the
	 * session too, but leave no user turn behind, so they never read as forks.
	 */
	#withUserTurn = new Set<string>();
	#treePositionMemo: { generation: number; position: SessionTreePosition | undefined } | undefined;
	/** Compactions counted over `branch` (a branch memo) up to `scanned`: an append to the leaf scans one entry. */
	#compactionMemo: { branch: readonly SessionEntry[]; scanned: number; count: number } | undefined;
	/** Own assistant prompt-cache counters on `branch` since the latest compaction or reset boundary. */
	#assistantCacheMemo:
		| { branch: readonly SessionEntry[]; scanned: number; input: number; cacheRead: number; cacheWrite: number }
		| undefined;

	clear(): void {
		this.#entriesById.clear();
		this.#children.clear();
		this.#withUserTurn.clear();
		this.#labels.clear();
		this.#leaf = null;
		this.#usage = emptyUsageStatistics();
		this.#generation++;
		this.#branchCache = undefined;
		this.#compactionMemo = undefined;
		this.#assistantCacheMemo = undefined;
	}

	rebuild(entries: readonly SessionEntry[]): void {
		this.clear();
		for (const entry of entries) this.insert(entry);
		// A captured late-usage leaf can dangle after its target was rolled back or rewritten away.
		if (this.#leaf !== null && !this.#entriesById.has(this.#leaf)) this.setLeaf(lastSelfSelectedLeafId(entries));
	}

	insert(entry: SessionEntry): void {
		const previousLeaf = this.#leaf;
		const isNew = !this.#entriesById.has(entry.id);
		this.#entriesById.set(entry.id, entry);
		// Late usage is physically last but replays to the active leaf captured at append time.
		const nextLeaf = sessionEntryLeafId(entry);
		this.#leaf = nextLeaf;
		this.#generation++;
		const cache = this.#branchCache;
		if (
			isNew &&
			nextLeaf === entry.id &&
			cache !== undefined &&
			cache.generation === this.#generation - 1 &&
			cache.leaf === previousLeaf &&
			entry.parentId === previousLeaf &&
			entry.parentId !== null
		) {
			cache.branch.push(entry);
			cache.leaf = entry.id;
			cache.generation = this.#generation;
		} else {
			this.#branchCache = undefined;
		}

		const bucket = this.#children.get(entry.parentId);
		if (bucket) bucket.push(entry);
		else this.#children.set(entry.parentId, [entry]);
		// A child indexed before its parent (an out-of-order journal) already holds a user turn.
		if (isUserRequestEntry(entry) || this.#children.get(entry.id)?.some(child => this.#withUserTurn.has(child.id))) {
			this.#markUserTurn(entry);
		}

		if (entry.type === "label") {
			if (entry.label) this.#labels.set(entry.targetId, entry.label);
			else this.#labels.delete(entry.targetId);
		}

		const usage = entryUsage(entry);
		addUsage(this.#usage, usage);
		// Completed `task` results carry the child's spend; tracked apart so the
		// status line can split the session's own cost from its subagents'.
		if (usage && entry.type === "message" && entry.message.role === "toolResult") {
			this.#usage.subagentCost += usage.cost.total;
		}
		// Credits count only where calls are recorded; a reset fork's copies had theirs cleared.
		const call: AiuCall | undefined =
			entry.type === "model_usage"
				? entry
				: entry.type === "message" && entry.message.role === "assistant"
					? entry.message
					: undefined;
		const aiu = call ? callAiu(call) : undefined;
		if (aiu === "unknown") this.#usage.aiuUnknownCalls++;
		else if (aiu !== undefined) this.#usage.aiuNano += aiu;
	}

	has(id: string): boolean {
		return this.#entriesById.has(id);
	}

	get(id: string): SessionEntry | undefined {
		return this.#entriesById.get(id);
	}

	/**
	 * The live id→entry map. Read-only for callers (lookups + `generateId`
	 * collision checks); never mutate it directly — go through `insert`/`rebuild`.
	 */
	entriesById(): Map<string, SessionEntry> {
		return this.#entriesById;
	}

	leafId(): string | null {
		return this.#leaf;
	}

	leafEntry(): SessionEntry | undefined {
		return this.#leaf ? this.#entriesById.get(this.#leaf) : undefined;
	}

	setLeaf(id: string | null): void {
		if (this.#leaf === id) return;
		this.#leaf = id;
		this.#generation++;
		this.#branchCache = undefined;
	}

	/**
	 * Stop extending the issued branch view in place: the next insert starts a
	 * fresh memo. For inserts whose leaf move is undone right after, which must
	 * not grow a view held by callers.
	 */
	detachBranchView(): void {
		this.#branchCache = undefined;
	}

	/** Mark `entry` and its ancestors as holding a user turn, stopping at the first already marked. */
	#markUserTurn(entry: SessionEntry): void {
		let cursor: SessionEntry | undefined = entry;
		while (cursor && !this.#withUserTurn.has(cursor.id)) {
			this.#withUserTurn.add(cursor.id);
			cursor = cursor.parentId === null ? undefined : this.#entriesById.get(cursor.parentId);
		}
	}

	/**
	 * Where the active leaf sits in the tree: the branch it is on at the deepest
	 * fork its path passes through, and the user turns on the newest
	 * continuation below it. Undefined at the tip of a session without forks;
	 * the same object while the position is unchanged.
	 */
	treePosition(): SessionTreePosition | undefined {
		const memo = this.#treePositionMemo;
		if (memo?.generation === this.#generation) return memo.position;
		const next = this.#computeTreePosition();
		const position = memo && sameTreePosition(memo.position, next) ? memo.position : next;
		this.#treePositionMemo = { generation: this.#generation, position };
		return position;
	}

	/** Compaction entries on the active branch: how many times its context was compacted. */
	compactionCount(): number {
		const branch = this.branchView();
		let memo = this.#compactionMemo;
		if (memo?.branch !== branch) memo = this.#compactionMemo = { branch, scanned: 0, count: 0 };
		for (; memo.scanned < branch.length; memo.scanned++) {
			if (branch[memo.scanned]!.type === "compaction") memo.count++;
		}
		return memo.count;
	}

	/**
	 * Prompt-cache token counters for this session's own assistant turns on the
	 * active branch since the latest compaction or reset boundary. Excludes
	 * auxiliary `model_usage` calls, subagent `task` rollups, and pre-compaction
	 * or off-branch history so `cache_hit` reflects current agent cache health.
	 */
	assistantCacheUsage(): AssistantCacheStatistics {
		const branch = this.branchView();
		let memo = this.#assistantCacheMemo;
		if (memo?.branch !== branch) {
			memo = this.#assistantCacheMemo = { branch, scanned: 0, input: 0, cacheRead: 0, cacheWrite: 0 };
		}
		for (; memo.scanned < branch.length; memo.scanned++) {
			const entry = branch[memo.scanned]!;
			if (entry.type === "compaction" || entry.type === "reset_boundary") {
				memo.input = 0;
				memo.cacheRead = 0;
				memo.cacheWrite = 0;
				continue;
			}
			if (entry.type === "message" && entry.message.role === "assistant" && entry.message.usage) {
				memo.input += entry.message.usage.input;
				memo.cacheRead += entry.message.usage.cacheRead;
				memo.cacheWrite += entry.message.usage.cacheWrite;
			}
		}
		return { input: memo.input, cacheRead: memo.cacheRead, cacheWrite: memo.cacheWrite };
	}

	#computeTreePosition(): SessionTreePosition | undefined {
		const path = this.branchView();
		let branch: SessionTreePosition["branch"];
		for (let index = path.length - 1; index >= 0 && branch === undefined; index--) {
			const entry = path[index]!;
			const siblings = this.#children.get(entry.parentId);
			if (!siblings || siblings.length < 2) continue;
			const branches = siblings.filter(sibling => sibling === entry || this.#withUserTurn.has(sibling.id));
			if (branches.length < 2) continue;
			branches.sort(entriesByTimestamp);
			branch = { index: branches.indexOf(entry) + 1, count: branches.length };
		}

		let ahead = 0;
		const seen = new Set<string>();
		let cursor = this.#leaf;
		while (true) {
			const next = this.#children
				.get(cursor)
				?.filter(child => this.#withUserTurn.has(child.id))
				.sort(entriesByTimestamp)
				.at(-1);
			if (!next || seen.has(next.id)) break;
			seen.add(next.id);
			if (isUserRequestEntry(next)) ahead++;
			cursor = next.id;
		}

		if (branch === undefined) return ahead === 0 ? undefined : { ahead };
		return { branch, ahead };
	}

	childrenOf(parentId: string): SessionEntry[] {
		return [...(this.#children.get(parentId) ?? [])];
	}

	labelFor(id: string): string | undefined {
		return this.#labels.get(id);
	}

	labelsInEffect(): IterableIterator<[string, string]> {
		return this.#labels.entries();
	}

	usageSnapshot(): UsageStatistics {
		return { ...this.#usage };
	}

	pathTo(id: string | null | undefined = this.#leaf): SessionEntry[] {
		// The memoized default-leaf branch stays private — callers may
		// sort/reverse/splice the result (the return type is SessionEntry[]),
		// so hand out a copy. Explicit fromId walks (rare) bypass the cache.
		if (id === undefined || id === this.#leaf) return this.branchView().slice();
		return this.#walk(id);
	}

	/** Assistant reply ending the turn at `leafId`, skipping any later side-channel entries. */
	predictionTurnId(leafId: string): string | undefined {
		const leaf = this.#entriesById.get(leafId);
		if (leaf?.type === "message" && leaf.message.role === "assistant") return leaf.id;
		const branch = leafId === this.#leaf ? this.branchView() : this.#walk(leafId);
		return branch.findLast(entry => entry.type === "message" && entry.message.role === "assistant")?.id;
	}

	/** The memoized active-leaf branch, without copying. Callers MUST NOT mutate it. */
	branchView(): readonly SessionEntry[] {
		const cache = this.#branchCache;
		if (cache !== undefined && cache.generation === this.#generation) return cache.branch;
		const branch = this.#walk(this.#leaf);
		this.#branchCache = { leaf: this.#leaf, generation: this.#generation, branch };
		return branch;
	}

	/** Active branch with its model-only edits applied; ordinary appends extend the cached projection. */
	modelBranchView(revision: number): readonly SessionEntry[] {
		this.branchView();
		const cache = this.#branchCache!;
		const branch = cache.branch;
		let memo = cache.model;
		if (!memo || memo.revision !== revision) cache.model = memo = { revision, scanned: 0 };
		let needsProjection = false;
		for (let i = memo.scanned; i < branch.length; i++) {
			const entry = branch[i];
			memo.projected?.push(entry);
			if (entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE) needsProjection = true;
		}
		if (needsProjection) memo.projected = projectShakeBranch(memo.projected ?? branch);
		memo.scanned = branch.length;
		return memo.projected ?? branch;
	}

	#walk(leaf: string | null): SessionEntry[] {
		const branch: SessionEntry[] = [];
		// Per-path visited set: a corrupt cyclic parentId chain must stop at
		// the FIRST repeated id (a bare depth cap of `size` still duplicates
		// entries when unrelated entries inflate the index — e.g. a self-cycle
		// plus one unrelated entry yields [entry, entry]).
		const seen = new Set<string>();
		let cursor = leaf ? this.#entriesById.get(leaf) : undefined;

		while (cursor && !seen.has(cursor.id)) {
			seen.add(cursor.id);
			branch.push(cursor);
			cursor = cursor.parentId ? this.#entriesById.get(cursor.parentId) : undefined;
		}
		branch.reverse();
		return branch;
	}

	tree(entries: readonly SessionEntry[]): SessionTreeNode[] {
		const nodes = new Map<string, SessionTreeNode>();
		const roots: SessionTreeNode[] = [];

		for (const entry of entries) {
			nodes.set(entry.id, { entry, children: [], label: this.#labels.get(entry.id) });
		}

		for (const entry of entries) {
			const node = nodes.get(entry.id)!;
			const parentId = entry.parentId;
			if (parentId === null || parentId === entry.id) {
				roots.push(node);
				continue;
			}

			const parent = nodes.get(parentId);
			if (parent) parent.children.push(node);
			else roots.push(node);
		}

		const stack = [...roots];
		while (stack.length > 0) {
			const node = stack.pop()!;
			node.children.sort(orderedByTimestamp);
			stack.push(...node.children);
		}

		return roots;
	}
}

export type ReadonlySessionManager = Pick<
	SessionManager,
	| "getCwd"
	| "getRecordedCwd"
	| "getSessionDir"
	| "getSessionId"
	| "getSessionFile"
	| "getSessionName"
	| "getArtifactsDir"
	| "ensureOnDisk"
	| "getArtifactManager"
	| "allocateArtifactPath"
	| "saveArtifact"
	| "getArtifactPath"
	| "getLeafId"
	| "getLeafEntry"
	| "getEntry"
	| "getLabel"
	| "getBranch"
	| "getHeader"
	| "getEntries"
	| "getTree"
	| "getUsageStatistics"
	| "putBlob"
	| "putBlobSync"
>;

/**
 * Opaque handle for an ownership claim detached during a transactional switch (see
 * {@link SessionManager.takeSessionClaim}, {@link SessionManager.commitSessionClaim},
 * and {@link SessionManager.restoreSessionClaim}).
 */
export interface SessionClaimHandle {
	readonly sessionId: string;
}

/**
 * This process's ownership claim on one session (file storage only). `release` is unset while
 * another live process holds the session, and once the claim was given up. `refs` counts
 * `#sessionClaim` plus every unsettled switch handle in `#switchClaims` that shares it, so a
 * nested switch leaving a reloaded session keeps the lease alive across the outer reload's commit.
 */
interface OwnedSessionClaim {
	readonly sessionId: string;
	release: (() => void) | undefined;
	refs: number;
}

interface SessionManagerStateSnapshot {
	cwd: string;
	sessionDir: string;
	sessionStorageDirs: readonly string[];
	sessionId: string;
	sessionName: string | undefined;
	titleSource: SessionTitleSource | undefined;
	sessionFile: string | undefined;
	expectedDiskSize: number | null;
	journalGeneration: number | undefined;
	publishedIdentity:
		| {
				ino: bigint;
				dev: bigint;
				entryCount: number;
				header: SessionHeader;
				slot?: string;
				verifyBeforeWrite?: boolean;
				mtimeNs?: bigint;
				bodyHash?: Bun.CryptoHasher;
				adoptedLeaf?: string | null;
		  }
		| undefined;
	titleUpdatedAt: string;
	hasTitleSlot: boolean;
	onDisk: boolean;
	forceFileCreation: boolean;
	needsRewrite: boolean;
	unpublishedRefusedRewrite: boolean;
	draftOnlySessionCleanupArmed: boolean;
	fallbackRuntimeOnly: boolean;
	/** Stashed sibling family candidate; moveTo drops it, so a rollback must restore it. */
	taskSiblingCandidate: string | undefined;
	header: SessionHeader;
	entries: SessionEntry[];
}

interface DiskQueueOptions {
	ignorePriorError?: boolean;
	ignoreEpoch?: boolean;
	epoch?: number;
}

interface AtomicEntryBatch {
	/** A single journal record needs no atomic file replacement. */
	appendOnly: boolean;
	collecting: boolean;
	entryIds: Set<string>;
	deferredNotifications: SessionEntry[];
	preBatchLeafId: string | null;
	externalLeafChanged: boolean;
	externalLeafId: string | null;
}

/**
 * The state a full-file body was serialized from, cheap to compare against
 * the live state. Entries change only by append, array replacement, or an
 * in-place update announced through `rewriteEntries()` (which bumps the
 * revision); the title slot and header are small and compared by value.
 */
interface SessionBodyStamp {
	entries: readonly SessionEntry[];
	entryCount: number;
	lastEntry: SessionEntry | undefined;
	adoptedLeaf?: string | null;
	bodyHash?: Bun.CryptoHasher;
	revision: number;
	titleLine: string;
	headerLine: string;
}

/**
 * Entry lines of a session file a fork copies verbatim instead of re-serializing its history, with
 * the journal state they stand for: they hold `entryCount` entries ending in `lastEntry` of
 * `entries`, at body `revision`. Loading them yields those entries, as resuming the source would.
 * Kept as the source's bytes: decoding them would double the memory and could change their length.
 */
interface VerbatimEntryLines {
	data: Uint8Array;
	bytes: number;
	entries: readonly SessionEntry[];
	entryCount: number;
	lastEntry: SessionEntry | undefined;
	revision: number;
}

/**
 * The entry lines of `data`'s first `size` bytes, when those bytes are exactly
 * `prefixLines` lines (title slot, header) followed by one newline-terminated line per entry,
 * `entryCount` of them, the last carrying `lastEntry`'s id. `undefined` when the bytes do not
 * line up with the entries (skipped malformed or blank lines, a file replaced since it was loaded).
 */
function verbatimEntryBytes(
	data: Uint8Array,
	size: number,
	prefixLines: number,
	entryCount: number,
	lastEntry: SessionEntry | undefined,
): { data: Uint8Array; bytes: number } | undefined {
	const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
	if (size <= 0 || buffer.length < size || buffer[size - 1] !== 0x0a) return undefined;
	let start = 0;
	for (let line = 0; line < prefixLines; line++) {
		const newline = buffer.indexOf(0x0a, start);
		if (newline === -1 || newline >= size) return undefined;
		start = newline + 1;
	}
	let lines = 0;
	let lastLineStart = start;
	for (let newline = buffer.indexOf(0x0a, start); newline !== -1 && newline < size;) {
		lines++;
		const next = buffer.indexOf(0x0a, newline + 1);
		if (next !== -1 && next < size) lastLineStart = newline + 1;
		newline = next;
	}
	if (lines !== entryCount) return undefined;
	if (lastEntry) {
		const idField = Buffer.from(`"id":${JSON.stringify(lastEntry.id)}`, "utf8");
		const at = buffer.indexOf(idField, lastLineStart);
		if (at === -1 || at >= size) return undefined;
	}
	return { data: buffer.subarray(start, size), bytes: size - start };
}

/**
 * One full-file serialization: title slot, header, and entry lines in file
 * order plus their total UTF-8 byte length. Kept as lines so the file backend
 * streams them instead of materializing one string the size of the session.
 * A fork's copied entry lines arrive as one byte run ({@link VerbatimEntryLines}).
 */
interface SessionFileBody {
	lines: SessionLine[];
	bytes: number;
	stamp: SessionBodyStamp;
}

const bodyDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Whether `text` is exactly the concatenation of `lines`, compared without building it. */
function textMatchesLines(text: string, lines: readonly SessionLine[]): boolean {
	let offset = 0;
	for (const line of lines) {
		const part = typeof line === "string" ? line : bodyDecoder.decode(line);
		if (!text.startsWith(part, offset)) return false;
		offset += part.length;
	}
	return offset === text.length;
}

/**
 * The storage may have published a write that rejected, and an authoritative
 * repair could not be proven durable. Callers must fail closed until recovery.
 */
export class SessionPersistenceIndeterminateError extends AggregateError {
	readonly operationError: Error;
	readonly recoveryErrors: readonly Error[];

	constructor(operationError: Error, recoveryErrors: readonly Error[]) {
		// A failed repair of an already indeterminate session names the failure that started it, not the
		// latched report, which would nest one level deeper on every retry.
		const cause =
			operationError instanceof SessionPersistenceIndeterminateError
				? operationError.operationError
				: operationError;
		super(
			[cause, ...recoveryErrors],
			`Session persistence is indeterminate after "${cause.message}" and authoritative repair failed.`,
		);
		this.name = "SessionPersistenceIndeterminateError";
		this.operationError = cause;
		this.recoveryErrors = [...recoveryErrors];
	}
}

/**
 * This session moved to a new file and keeps saving there. Not a failure:
 * nothing is latched. Delivered through {@link SessionManager.onPersistenceNotice}.
 */
export interface SessionPersistenceNotice {
	/**
	 * `"open-elsewhere"`: another writer holds the session.
	 * `"lease-lost"`: this writer lost contact with the daemon.
	 * `"replaced"`: the journal changed on disk and no longer
	 * reads as this session's journal, so it is left untouched. `"contested"`:
	 * a writer without the ownership lease kept changing `from` through every
	 * read-back-and-retry pass, so this session stops racing it.
	 */
	reason: "open-elsewhere" | "lease-lost" | "replaced" | "contested";
	/** The session file this session was saving to. */
	from: string;
	/** The fresh sibling it saves to from now on: same directory, a new session id whose `parentSession` is the old one. */
	to: string;
}

/**
 * Thrown by {@link SessionManager.forkFrom} when the fork source is missing.
 * The CLI maps this to a clean session-resolution failure at its own boundary
 * (this module must not import `main.ts`, where `SessionResolutionError` lives).
 */
export class ForkSourceNotFoundError extends Error {
	constructor(sourcePath: string) {
		super(`Session "${sourcePath}" not found.`);
		this.name = "ForkSourceNotFoundError";
	}
}

/**
 * Stores and navigates an append-only conversation journal.
 *
 * A session is a JSONL file: one header line followed by entries. Entries form a
 * tree by `(id, parentId)`, and the mutable leaf pointer selects which path is
 * active for future appends and for LLM context construction.
 *
 * Durability is software-crash safe but not power-loss safe: completed entries
 * (user/assistant/toolResult messages, tool_execution_start markers, custom
 * entries) are handed to the OS synchronously in-body on append and never
 * `fsync`'d. In-flight streaming text is intentionally not durable until
 * `message_end` persists the finished message.
 *
 * While an in-place atomic rewrite is publishing, a concurrent completed append
 * supersedes that publish with a synchronous full-body rewrite so the entry is
 * software-crash durable before the append returns; the abandoned atomic's
 * `commitGuard` then refuses to clobber the fresher body.
 *
 * During {@link moveTo}, appends write a full body to the live relocation path
 * (source until rename, destination once the rename has landed) so a crash mid-
 * move still preserves completed entries without recreating a vacated source.
 * A trailing atomic rewrite still rewrites the header cwd after the path is
 * repointed.
 */
export class SessionManager {
	#cwd: string;
	/** Additional workspace directories beyond cwd (multi-root). Normalized absolute, deduped, excludes cwd. */
	#additionalDirectories: string[] = [];
	#fallbackRuntimeOnly = false;
	#sessionDir: string;
	// A picked session file may sit beside project source. Its inferred parent
	// is not a storage directory; only directories designated for sessions are.
	#sessionStorageDirs: readonly string[];
	readonly #persist: boolean;
	readonly #storage: SessionStorage;
	readonly #blobs: BlobStore;
	/**
	 * history.db holding this session's idle recap journal; undefined: the
	 * process agent dir's, resolved on every write. See {@link setRecapJournalPath}.
	 */
	#recapJournalPath: string | undefined;

	#sessionId = "";
	/**
	 * Parent-derived sibling family candidate stashed by the Task executor once
	 * the child session exists. Session-scoped and non-persisted: the header
	 * never sees it, and forks, moves, and new-session resets start without it.
	 */
	#taskSiblingCandidate: string | undefined;
	#sessionName: string | undefined;
	#titleSource: SessionTitleSource | undefined;
	#titleRevision = 0;
	#branchNavigationRevision = 0;
	/** Bumped by in-place entry updates, which a {@link SessionBodyStamp} cannot otherwise see. */
	#bodyRevision = 0;
	/** Source entry lines the fork in progress publishes in place of serializing its history ({@link #serializeBody}). */
	#verbatimEntryLines: VerbatimEntryLines | undefined;
	#sessionFile: string | undefined;
	#header!: SessionHeader;
	#titleUpdatedAt = "";
	#hasTitleSlot = true;
	#entries: SessionEntry[] = [];
	#index = new SessionEntryIndex();
	/**
	 * Spill space for the bulky fields of messages outside the model's context ({@link #stowColdEntries});
	 * `undefined` until first needed, `null` when it could not be created.
	 */
	#cold: ColdStore | null | undefined;

	/** File reflects all current entries; appends can go incrementally. */
	#fileIsCurrent = false;
	/** In-memory entries diverged from disk (load-migration/sanitize) → next persist must full-rewrite. */
	#rewriteRequired = false;
	/** A writer rewrite was refused for ownership and its entries never published; close must persist or reject. Load-time normalization never sets this. */
	#unpublishedRefusedRewrite = false;
	/** Malformed records the loader skipped for the current session file; reported by `/dump anon`. */
	#loadedMalformedRecords = 0;
	/** Byte length this manager last loaded or durably wrote; `null` means the path was absent. */
	#expectedDiskSize: number | null = null;
	#journalGeneration: number | undefined;
	#publishedIdentity: SessionManagerStateSnapshot["publishedIdentity"];
	/**
	 * Generation of the latest deferred publish queued on a `defersSyncPublish`
	 * backend. A deferred-rewrite confirmation older than the latest queued
	 * publish is stale (the backend no longer holds its body) and must record
	 * nothing (rvEW).
	 */
	#deferredPublishGen = 0;
	/** Lazy gate crossed (ensureOnDisk / loaded file): every entry must persist from now on. */
	#forceFileCreation = false;
	/**
	 * Armed only when this manager observed a draft sidecar lifecycle that
	 * materialized an otherwise metadata-only session file, or by
	 * dropOnCloseIfEmpty() (ACP session/close). Other explicit ensureOnDisk()
	 * records (ACP session/new, handoff) must survive close().
	 */
	#draftOnlySessionCleanupArmed = false;

	/**
	 * Collab replication tap: invoked for every appended entry with the
	 * in-memory (pre-blob-externalization) entry, so inline images survive.
	 */
	onEntryAppended?: (entry: SessionEntry) => void;

	#turnBudgetTotal: number | null = null;
	#turnBudgetHard = false;
	#turnOutputBaseline = 0;
	#turnEvalOutput = 0;

	/** The single open append writer; the manager only ever writes one file at a time. */
	#writer: SessionStorageWriter | undefined;
	#detachedWriterCloses?: Set<Promise<void>>;
	#moveRollbackDirs?: string[];
	/** Sealed by {@link releaseRetainedEntries}: every later append/title/rewrite is a dropped no-op. */
	#released = false;
	// A move owns the journal descriptor, not the manager's lifetime claim. Async operations
	// that retain a path across an await must settle before we can hand that descriptor over.
	readonly #moveWriter = new ProjectMoveWriter();
	static readonly #local = new Set<WeakRef<SessionManager>>();
	static readonly #finalizer = new FinalizationRegistry<WeakRef<SessionManager>>(ref =>
		SessionManager.#local.delete(ref),
	);
	/** Set by {@link releaseRetainedEntries}: `#entries` was cleared, so `#serializeBody()` is no longer authoritative. */
	#entriesReleased = false;
	/** Serializes async disk work (flush/close/atomic rewrite). Appends are synchronous and bypass it. */
	#diskTail: Promise<void> = Promise.resolve();
	#diskFailure: Error | undefined;
	#diskFailureLogged = false;
	/** FIFO reservation for atomic batches and authoritative recovery. */
	#atomicPersistenceTail: Promise<void> = Promise.resolve();
	/** Observer notifications withheld until their entries are proven durable. */
	#pendingDurabilityNotifications: SessionEntry[] = [];
	/** Bumped on every sync rewrite / chain reset so stale queued tasks become no-ops. */
	#diskEpoch = 0;
	/**
	 * Epoch of the in-flight atomic rewrite, or `null` when no rewrite is running.
	 * The fence in {@link #appendToSessionFile} only applies while this matches
	 * `#diskEpoch`: once a synchronous rewrite (`flushSync` → `#rewriteSynchronously`)
	 * bumps the epoch, the pending atomic publish is guaranteed to abandon via
	 * its `commitGuard`, and appends can safely take the hot path against the
	 * freshly-published file.
	 */
	#atomicRewriteFenceEpoch: number | null = null;
	/** Set by synchronous appends that land while an atomic replacement is active. */
	#atomicRewriteDirty = false;
	/**
	 * The newest entry that waited for a fenced rewrite on a store that defers
	 * its publishes (see `#appendToCurrentSessionFile`) and that no landed body
	 * or append holds yet. Unlike `#atomicRewriteDirty`, which each pass of the
	 * rewrite loop clears before it serializes, it stays set until a body or
	 * append that holds the entry lands.
	 */
	#unsavedWaitingEntry: SessionEntry | undefined;
	/**
	 * Set when {@link seal} superseded a fenced rewrite that entries waited on
	 * (see `#appendToCurrentSessionFile`): {@link close} publishes the whole
	 * transcript with them.
	 */
	#sealSupersededWaitingEntries = false;
	/**
	 * The last body a full rewrite landed: the session file, how many entries
	 * it held, and the last of them. A title change whose append waited behind
	 * that rewrite skips the append when the body already holds its entry.
	 */
	#landedRewrite: { sessionFile: string; entryCount: number; lastEntry: SessionEntry | undefined } | undefined;
	/**
	 * Active {@link moveTo} relocation. Concurrent completed appends write a
	 * full body to the live path: source while it still exists, destination
	 * once rename has landed (source gone). Never recreates a vacated source.
	 * `null` outside an active relocation.
	 */
	#sessionFileRelocating: {
		source: string;
		dest: string;
		moved?: boolean;
		sourceIdentity?: { ino: bigint; dev: bigint };
	} | null = null;
	/** Atomic entry batch currently staged for a full-file commit. */
	#atomicEntryBatch: AtomicEntryBatch | undefined;

	#artifactManager: ArtifactManager | null = null;
	#adoptedArtifactManager: ArtifactManagerApi | null = null;
	#projectLocation = new ProjectLocation();
	readonly #snapshotResources = new WeakMap<
		SessionManagerStateSnapshot,
		{
			owned: ArtifactManager | null;
			adopted: ArtifactManagerApi | null;
			location: ProjectLocation;
			ready: Promise<void> | undefined;
		}
	>();

	#suppressBreadcrumb = false;
	/**
	 * Client this process serves, from `PI_SESSION_ORIGIN` (the Chrome extension's native host sets `chrome`): stamped
	 * on every session file the manager starts, and such a process writes no terminal breadcrumb, so `--continue`
	 * in a terminal never picks its sessions.
	 */
	readonly #origin: SessionOrigin | undefined;
	/**
	 * The last breadcrumb this manager wrote marked a lazy fresh session whose
	 * JSONL is not yet on disk. Cleared (and the crumb re-stamped non-fresh) once
	 * the session materializes, so a materialized-then-deleted session still falls
	 * back to the most-recent session instead of being treated as a fresh crumb.
	 */
	#breadcrumbFresh = false;
	#sessionNameChangedCallbacks = new Set<() => void>();
	#locationChangedCallbacks = new Set<() => void>();
	#persistenceErrorCallbacks = new Set<(error: Error) => void>();
	#persistenceNoticeCallbacks = new Set<(notice: SessionPersistenceNotice) => void>();
	/** Every notice raised so far, replayed to each later subscriber. */
	#persistenceNotices: SessionPersistenceNotice[] = [];
	/**
	 * This process's ownership claim on the session it last wrote (file storage
	 * only), keyed by session id so every path to the journal meets it.
	 * `release` is unset while another live process holds the session, and
	 * after {@link close} gave the claim up.
	 */
	#sessionClaim: OwnedSessionClaim | undefined;
	/**
	 * The outgoing sessions' claims that switches in flight hold, one handle per switch (see
	 * {@link takeSessionClaim}), each until {@link commitSessionClaim} or {@link restoreSessionClaim}
	 * settles it; a switch started while another runs holds a handle of its own, sharing the live
	 * claim when it leaves a session an outer switch already detached. {@link close} gives them all
	 * up, so a manager closed in the middle of a switch keeps no lease.
	 */
	readonly #switchClaims = new Map<SessionClaimHandle, OwnedSessionClaim>();
	/** A destination may be the next copy's source. The ordered tail `done` never rejects. */
	#pendingArtifactCopy:
		| {
				sessionFile: string;
				done: Promise<void>;
				hops: Map<string, ArtifactCopyHop>;
				inherited?: boolean;
		  }
		| undefined;

	private constructor(
		cwd: string,
		sessionDir: string,
		persist: boolean,
		storage: SessionStorage,
		sessionStorageDirs?: readonly string[],
	) {
		this.#cwd = cwd;
		// Absolute, so session files (and `PI_SESSION_FILE` in bash and eval) stay
		// valid after a command changes directory: `--session-dir` may be relative.
		this.#sessionDir = sessionDir ? path.resolve(sessionDir) : sessionDir;
		this.#sessionStorageDirs = sessionStorageDirs ?? (persist && this.#sessionDir ? [this.#sessionDir] : []);
		this.#persist = persist;
		this.#storage = storage;
		this.#blobs = new BlobStore(getBlobsDir());
		this.#origin = parseSessionOrigin($env.PI_SESSION_ORIGIN);
		const ref = new WeakRef(this);
		SessionManager.#local.add(ref);
		SessionManager.#finalizer.register(this, ref);

		if (persist && sessionDir) this.#storage.ensureDirSync(this.#sessionDir);
	}

	/** Include every local manager for these identities (not only sessions with a UI). */
	static projectMoveManagers(ids: ReadonlySet<string>): SessionManager[] {
		const managers: SessionManager[] = [];
		const owned = new Set<string>();
		for (const reference of SessionManager.#local) {
			const manager = reference.deref();
			if (!manager || manager.#released) continue;
			for (const claim of manager.#switchClaims.values()) {
				if (ids.has(claim.sessionId)) throw new Error(`Session ${claim.sessionId} is switching journals`);
			}
			if (!ids.has(manager.#sessionId)) continue;
			if (manager.#sessionClaim?.release && manager.#sessionClaim.sessionId === manager.#sessionId) {
				owned.add(manager.#sessionId);
			}
			managers.push(manager);
		}
		const unmatched = [...ids].filter(id => !owned.has(id));
		if (unmatched.length) throw new Error(`No cooperating journal owner for: ${unmatched.join(", ")}`);
		return managers;
	}

	async freezeProjectJournal(): Promise<void> {
		if (this.#sessionFileRelocating || this.#switchClaims.size) {
			throw new Error(`Session ${this.#sessionId} has a filesystem operation in progress`);
		}
		this.#moveWriter.freeze();
		try {
			this.#moveRollbackDirs = [this.#sessionDir, this.#cwd].filter(dir => dir && fs.existsSync(dir));
			await this.flush();
			if (this.#detachedWriterCloses?.size) await Promise.all(this.#detachedWriterCloses);
			await this.#drainAndCloseWriter();
			this.verifyProjectJournal([]);
		} catch (error) {
			this.#moveWriter.thaw();
			throw error;
		}
	}

	/** Verify the identity at the published (or rollback) path, including an unmaterialized draft. */
	verifyProjectJournal(paths: readonly ProjectPathMove[], rollback = false): void {
		if (rollback && this.#moveRollbackDirs?.some(dir => !fs.existsSync(dir))) {
			throw new Error(`Cannot thaw session ${this.#sessionId}: its original directory was not restored`);
		}
		if (!this.#persist || !this.#sessionFile) return;
		const file = remapMovePath(this.#sessionFile, paths);
		if (this.#expectedDiskSize === null && !this.#storage.existsSync(file)) return;
		if (readSessionHeaderIdSync(file) !== this.#sessionId) {
			throw new Error(`Cannot identify session ${this.#sessionId} at ${file}`);
		}
	}

	/** Called only after verification, with all writers parked. The coordinator already moved the bytes. */
	adoptProjectJournal(paths: readonly ProjectPathMove[]): void {
		this.#projectLocation = this.#projectLocation.advance(paths);
		const map = (value: string): string => remapMovePath(value, paths);
		if (this.#sessionFile) {
			this.#sessionFile = map(this.#sessionFile);
			const verifyBeforeWrite = this.#publishedIdentity?.verifyBeforeWrite;
			this.#recordJournalBaseline(this.#sessionFile);
			if (this.#publishedIdentity) this.#publishedIdentity.verifyBeforeWrite = verifyBeforeWrite;
			this.#expectedDiskSize = this.#storage.existsSync(this.#sessionFile)
				? this.#storage.statSync(this.#sessionFile).size
				: null;
		}
		this.#cwd = map(this.#cwd);
		this.#sessionDir = map(this.#sessionDir);
		this.#sessionStorageDirs = this.#sessionStorageDirs.map(map);
		this.#additionalDirectories = this.#additionalDirectories.map(map);
		this.#header.cwd = map(this.#header.cwd);
		if (this.#header.parentSession) this.#header.parentSession = map(this.#header.parentSession);
		if (this.#header.additionalDirectories) {
			this.#header.additionalDirectories = this.#header.additionalDirectories.map(map);
		}
		this.#landedRewrite = undefined;
		this.#notifyLocationListeners();
	}

	thawProjectJournal(): void {
		this.#moveRollbackDirs = undefined;
		this.#moveWriter.thaw();
	}

	#rememberBreadcrumb(cwd: string, sessionFile: string, fresh = false): void {
		this.#breadcrumbFresh = fresh;
		if (this.#suppressBreadcrumb || this.#origin) return;
		writeTerminalBreadcrumb(cwd, sessionFile, fresh, {
			remoteStorage: !(this.#storage instanceof FileSessionStorage),
		});
	}

	/**
	 * Re-stamp a fresh-session breadcrumb as non-fresh once the session has
	 * materialized on disk. A no-op unless the current breadcrumb is still fresh.
	 */
	#materializeBreadcrumb(): void {
		if (!this.#breadcrumbFresh || !this.#sessionFile) return;
		this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, false);
	}

	#clearDiskError(): void {
		this.#diskFailure = undefined;
		this.#diskFailureLogged = false;
	}

	/**
	 * Deliver one failure or notice to a single observer. Observer failures are
	 * swallowed: a host surface that throws must not corrupt session teardown.
	 */
	#invokePersistenceObserver<T>(observer: (value: T) => void, value: T): void {
		try {
			observer(value);
		} catch (callbackError) {
			logger.warn("Session persistence observer failed", {
				error: toError(callbackError).message,
			});
		}
	}

	#notifyPersistenceErrorObservers(error: Error): void {
		for (const observer of this.#persistenceErrorCallbacks) this.#invokePersistenceObserver(observer, error);
	}

	#noteDiskFailure(errorLike: unknown): Error {
		const error = toError(errorLike);
		if (!this.#diskFailure) this.#diskFailure = error;
		// A line that failed to land leaves its blob refs unreferenced on disk,
		// so the next persist must re-check those blobs instead of trusting the memo.
		forgetExternalizedBlobs(this.#blobs);

		if (!this.#diskFailureLogged) {
			this.#diskFailureLogged = true;
			logger.error("Session persistence error.", {
				sessionFile: this.#sessionFile,
				error: error.message,
				stack: error.stack,
			});
			this.#notifyPersistenceErrorObservers(error);
		}

		return this.#diskFailure;
	}

	#notifyPersistenceNotice(notice: SessionPersistenceNotice): void {
		logger.warn("Session moved to a new file", { ...notice });
		this.#persistenceNotices.push(notice);
		for (const observer of this.#persistenceNoticeCallbacks) this.#invokePersistenceObserver(observer, notice);
	}

	/**
	 * Hold this process's ownership claim on `#sessionId`, moving it off a
	 * previous session. Only write paths claim, so the first process to write a
	 * session owns it and inspection (`omp share`, `--export`, `render`) never
	 * does. A failed claim is retried on the next write, so a writer takes over
	 * once the owner closed the session or exited.
	 */
	#claimSession(): void {
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		if (!this.#persist || !sessionFile || !this.#storage.claimSession) return;
		const current = this.#sessionClaim;
		if (current?.sessionId === sessionId && current.release) return;
		SessionManager.#releaseClaimRef(current);
		// The storage also checks that the path still holds this session: if
		// another session was moved onto it, the claim fails and the next write
		// moves this session to a sibling instead of appending into that journal.
		this.#sessionClaim = {
			sessionId,
			release:
				this.#storage.claimSession(sessionId, sessionFile, {
					managed: true,
					draftCwd: this.#cwd,
					draftDirectories: this.#additionalDirectories,
				}) ?? undefined,
			refs: 1,
		};
		this.#journalGeneration ??= this.#storage.sessionGeneration?.(sessionId);
	}

	/** A local reopen can fail to reclaim this realm's lost lease before it gets its own release handle. */
	#continuationReason(): "open-elsewhere" | "lease-lost" | "replaced" | undefined {
		if (this.#released || this.#sessionFileRelocating) return;
		this.#claimSession();
		const claim = this.#sessionClaim;
		if (!claim || claim.sessionId !== this.#sessionId) return;
		if (!claim.release) {
			return this.#storage.isSessionClaimLost?.(claim.sessionId) ? "lease-lost" : "open-elsewhere";
		}
		if (this.#storage.hasSessionClaim?.(claim.sessionId, this.#sessionFile) === false) return "lease-lost";
	}

	/**
	 * `#sessionFile` when `error` reports that it changed since this manager
	 * last wrote it, which the caller can recover from; `undefined` reports the
	 * conflict as before. A fresh file that already exists is never recovered,
	 * so a colliding sibling cannot move again. Backends that defer sync
	 * publishes also report as before: there a conflict can be this manager
	 * racing its own unconfirmed publish, not another writer.
	 */
	#conflictedSessionFile(error: unknown): string | undefined {
		const sessionFile = this.#sessionFile;
		if (
			!(error instanceof SessionWriteConflictError) ||
			error.expectedSize === null ||
			!sessionFile ||
			(error.actualSize === null && this.#storage.hasDirectorySync?.(path.dirname(sessionFile)) === false) ||
			path.resolve(error.path) !== path.resolve(sessionFile) ||
			!this.#persist ||
			this.#released ||
			this.#sessionFileRelocating ||
			this.#storage.defersSyncPublish
		) {
			return undefined;
		}
		return sessionFile;
	}

	#needsRawSize(content: string): boolean {
		return (
			content.includes("\uFFFD") &&
			(customSessionStorage(this.#storage) === undefined ||
				this.#storage.statSync === FileSessionStorage.prototype.statSync)
		);
	}

	#matchesJournalHeader({ entries, invalidHeader, titleSlot }: SessionLoadResult): boolean {
		const header = entries[0];
		if (invalidHeader || header?.type !== "session" || header.id !== this.#sessionId) return false;
		const baseline = this.#publishedIdentity?.header ?? this.#header;
		if (!titleSlot) return !this.#hasTitleSlot && Bun.deepEquals(header, baseline);
		if (
			!this.#hasTitleSlot ||
			serializeTitleSlot(titleSlot) !== (this.#publishedIdentity?.slot ?? this.#titleSlotLine())
		)
			return false;
		return Bun.deepEquals(header, { ...baseline, title: header.title, titleSource: header.titleSource });
	}

	/** The entries the journal holds that this manager does not, or undefined on divergence. */
	#foreignEntriesIn(snapshot: string | Buffer): SessionEntry[] | undefined {
		const content = typeof snapshot === "string" ? snapshot : snapshot.toString("utf8");
		const parsed = parseSessionContent(content);
		if (!this.#matchesJournalHeader(parsed)) return undefined;
		const { entries } = parsed;
		normalizeLoadedUsage(entries);
		const current = this.#sessionFile && this.#journalIdentity(this.#sessionFile);
		const replaced =
			current &&
			this.#publishedIdentity &&
			(current.ino !== this.#publishedIdentity.ino || current.dev !== this.#publishedIdentity.dev);
		const retained = this.#publishedIdentity?.entryCount ?? 0;
		if (entries.length <= retained) return undefined;
		const foreign: SessionEntry[] = [];
		let matched = 0;
		for (let i = 1; i < entries.length; i++) {
			const entry = entries[i] as SessionEntry;
			const existing = this.#index.get(entry.id);
			if (!existing) {
				foreign.push(entry);
				continue;
			}
			if (retained && this.#lineFor(existing) !== this.#lineFor(entry)) return undefined;
			if (matched < retained && existing === this.#entries[matched]) matched++;
		}
		if (matched !== retained || (replaced && !foreign.length)) return undefined;
		return foreign;
	}

	/**
	 * Keep the entries another writer added to `#sessionFile`, whose bytes now
	 * measure `diskSize`. They join this session's tree as a side branch (their
	 * parents are entries both writers loaded), the active leaf stays this
	 * session's, and the retried rewrite republishes them with the rest.
	 */
	#adoptForeignEntries(
		foreign: readonly SessionEntry[],
		content: string | Buffer,
		identity: SessionLoadResult["sourceIdentity"],
	): void {
		const leaf = this.#index.leafId();
		const retained = this.#publishedIdentity?.entryCount ?? this.#entries.length;
		const pending = foreign.length && retained < this.#entries.length ? this.#entries.splice(retained) : undefined;
		let adopted = 0;
		for (const entry of foreign) {
			// A recovery that raced this one may already have kept it.
			if (this.#index.has(entry.id)) continue;
			this.#entries.push(entry);
			this.#index.insert(entry);
			adopted++;
		}
		if (pending) {
			for (const entry of pending) this.#entries.push(entry);
			this.#index.rebuild(this.#entries);
			this.#bodyRevision++;
		}
		this.#index.setLeaf(leaf);
		const offset = this.#hasTitleSlot ? content.indexOf("\n") + 1 : 0;
		const bodyHash =
			identity &&
			new Bun.CryptoHasher("sha256").update(
				typeof content === "string" ? content.slice(offset) : content.subarray(offset),
			);
		this.#recordJournalBaseline(identity, retained + adopted, undefined, bodyHash);
		if (adopted && !pending && this.#publishedIdentity) this.#publishedIdentity.adoptedLeaf = leaf;
		this.#expectedDiskSize = Buffer.byteLength(content);
		if (adopted > 0)
			logger.warn("Kept session entries another writer added", { sessionFile: this.#sessionFile, adopted });
	}

	/**
	 * A synchronous full rewrite of `#sessionFile` met bytes this manager did
	 * not write: usually a writer without the ownership lease (an older omp,
	 * an external tool) appending to the file this process owns. Overwriting
	 * would erase those entries and retrying blindly can never succeed, so read
	 * the file back, keep its new entries, and retry against the size just read.
	 * A deleted file is recreated; a file that no longer reads as this session
	 * is left untouched and the session moves to a sibling.
	 *
	 * After {@link MAX_WRITE_CONFLICT_RECOVERIES} passes (`recoveries`) the
	 * other writer is still racing every read-to-publish window: leave the file
	 * to it and move to a sibling rather than re-serializing on every write.
	 *
	 * Returns the path to retry, or `undefined` to report the conflict as before.
	 */
	#recoverFromWriteConflictSync(error: unknown, recoveries: number): string | undefined {
		const contested = this.#conflictedSessionFile(error);
		if (!contested) return undefined;
		if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#moveOffSessionFile("contested");
		if (!this.#storage.readTextSync) return undefined;
		let identity: SessionLoadResult["sourceIdentity"];
		let content: string | Buffer;
		try {
			identity = this.#journalIdentity(contested);
			const text =
				this.#storage.readTextSync === FileSessionStorage.prototype.readTextSync
					? undefined
					: this.#storage.readTextSync(contested);
			content = text === undefined || this.#needsRawSize(text) ? fs.readFileSync(contested) : text;
		} catch (readError) {
			if (!isEnoent(readError)) return this.#moveOffSessionFile("replaced");
			this.#expectedDiskSize = null;
			return contested;
		}
		const foreign = readColdTransiently(() => this.#foreignEntriesIn(content));
		if (!foreign) return this.#moveOffSessionFile("replaced");
		resolveBlobRefsInEntriesSync(foreign, this.#blobs);
		this.#adoptForeignEntries(foreign, content, identity);
		return contested;
	}

	/** Asynchronous {@link #recoverFromWriteConflictSync}. */
	async #recoverFromWriteConflict(error: unknown, recoveries: number): Promise<string | undefined> {
		const contested = this.#conflictedSessionFile(error);
		if (!contested) return undefined;
		if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#moveOffSessionFile("contested");
		const epoch = this.#diskEpoch;
		let identity: SessionLoadResult["sourceIdentity"];
		let content: string | Buffer;
		try {
			identity = this.#journalIdentity(contested);
			const text =
				this.#storage.readText === FileSessionStorage.prototype.readText
					? undefined
					: await this.#storage.readText(contested);
			content = text === undefined || this.#needsRawSize(text) ? await fs.promises.readFile(contested) : text;
		} catch (readError) {
			// A synchronous rewrite during the read already recovered; retry against its result.
			if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
			if (!isEnoent(readError)) return this.#moveOffSessionFile("replaced");
			this.#expectedDiskSize = null;
			return contested;
		}
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		const foreign = readColdTransiently(() => this.#foreignEntriesIn(content));
		if (!foreign) return this.#moveOffSessionFile("replaced");
		await resolveBlobRefsInEntries(foreign, this.#blobs);
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		this.#adoptForeignEntries(foreign, content, identity);
		return contested;
	}

	#queueArtifactCopy(from: string, to: string, spills?: { from: string; to: string }): Promise<void> {
		const destination = artifactsDirectoryFor(to);
		if (!destination && !spills) return Promise.resolve();
		this.#pendingArtifactCopy ??= {
			sessionFile: to,
			done: Promise.resolve(),
			hops: new Map<string, ArtifactCopyHop>(),
		};
		const queue = this.#pendingArtifactCopy;
		queue.sessionFile = to;
		const enqueue = (entry: ArtifactCopyHop, target: string, changes?: Promise<void>) => {
			queue.hops.set(target, entry);
			entry.waitingForChanges = !!changes;
			const previous = changes ? Promise.all([queue.done, changes]) : queue.done;
			const current = () => queue.hops.get(target) === entry;
			queue.done = previous.then(async () => {
				if (!current()) return;
				entry.waitingForChanges = false;
				try {
					await stageSessionArtifacts(entry, target, current);
				} finally {
					if (current()) queue.hops.delete(target);
					if (queue.hops.size === 0 && this.#pendingArtifactCopy === queue) this.#pendingArtifactCopy = undefined;
				}
			});
		};
		if (spills) enqueue({ source: { directory: spills.from } }, spills.to);
		if (destination) {
			const source = artifactsDirectoryFor(from);
			enqueue({ source: { journal: from } }, destination, source ? ChangeJournal.pending(source) : undefined);
		}
		return queue.done;
	}

	async #drainArtifactCopies(): Promise<void> {
		while (this.#pendingArtifactCopy) await this.#pendingArtifactCopy.done;
	}

	#drainArtifactCopiesSync(): void {
		const queue = this.#pendingArtifactCopy;
		if (!queue || queue.inherited) return;
		// Removing a published hop cancels its async publisher. A pending hop keeps its successors ordered.
		let waitingForHistory = false;
		let waitingForSpills = false;
		for (const [to, entry] of queue.hops) {
			const spill = "directory" in entry.source;
			waitingForHistory ||= !!entry.waitingForChanges;
			if (spill ? waitingForSpills : waitingForHistory) {
				copySessionArtifactsSync(entry.source, to, spill ? "complete" : "without-journal");
				continue;
			}
			if (entry.staged && entry.staged !== "copying") {
				publishStagedArtifactsSync(entry.staged.directory, entry.staged.destination);
			} else if (!copySessionArtifactsSync(entry.source, to, "complete")) {
				if (spill) waitingForSpills = true;
				else waitingForHistory = true;
				continue;
			}
			queue.hops.delete(to);
		}
		if (!queue.hops.size) this.#pendingArtifactCopy = undefined;
	}

	/**
	 * Leave `#sessionFile` untouched and continue as a fresh session in a
	 * sibling file. It gets a new session id whose header points back through
	 * `parentSession` and keeps the provider prompt-cache key, as {@link fork}
	 * does, so resume-by-id, the title index, and the picker never see two
	 * files for one id. Unlike a fork it also records `continuationOf`, so a
	 * later resume of the old file follows the conversation here (see
	 * `findSessionContinuation`). Nothing durable exists there yet: the caller
	 * publishes the whole transcript once and appends incrementally after that.
	 */
	#moveOffSessionFile(reason: SessionPersistenceNotice["reason"]): string {
		const from = this.#sessionFile as string;
		if (this.#storage.hasDirectorySync?.(path.dirname(from)) === false) {
			throw new SessionFileMissingError(from);
		}
		const previousSessionId = this.#sessionId;
		const timestamp = nowIso();
		const id = mintSessionId();
		const to = path.join(path.dirname(from), `${fileSafeTimestamp(timestamp)}_${id}.jsonl`);
		this.#sessionId = id;
		this.#taskSiblingCandidate = undefined;
		// The marker goes before the carried-over fields: the session listing
		// reads only the first 4 KB of a file, and a header grows with them.
		const {
			type: _type,
			id: _id,
			timestamp: _timestamp,
			parentSession: _parent,
			continuationOf: _of,
			...carried
		} = this.#header;
		this.#header = {
			type: "session",
			id: this.#sessionId,
			timestamp,
			parentSession: previousSessionId,
			continuationOf: previousSessionId,
			...carried,
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
		};
		this.#closeWriterEventually();
		this.#sessionFile = to;
		this.#expectedDiskSize = null;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		const sourceDir = artifactsDirectoryFor(from);
		const sessionDir = artifactsDirectoryFor(to);
		const oldRoot = this.#artifactManager?.dir ?? sessionLocalRoot(sourceDir, previousSessionId);
		const root = sessionLocalRoot(sessionDir, id);
		const adjacent =
			sourceDir &&
			sessionDir &&
			oldRoot === path.resolve(sourceDir, LOCAL_ROOT_DIR) &&
			root === path.resolve(sessionDir, LOCAL_ROOT_DIR);
		const spills = adjacent || oldRoot === root ? undefined : { from: oldRoot, to: root };
		const ready = this.#queueArtifactCopy(from, to, spills);
		this.#artifactManager?.adoptContinuation(root, sessionDir, ready);
		this.#rememberBreadcrumb(this.#cwd, to);
		this.#claimSession();
		this.#notifyLocationListeners();
		this.#notifyPersistenceNotice({ reason, from, to });
		return to;
	}

	#acceptsDiskReceipt(epoch: number): boolean {
		return epoch === this.#diskEpoch || (this.#released && epoch + 1 === this.#diskEpoch);
	}

	#scheduleDiskWork(work: () => Promise<void>, options: DiskQueueOptions = {}): Promise<void> {
		const epoch = options.epoch ?? this.#diskEpoch;
		const scheduled = this.#diskTail
			.catch(() => undefined)
			.then(async () => {
				if (!options.ignoreEpoch && epoch !== this.#diskEpoch) return;
				if (this.#diskFailure && !options.ignorePriorError) throw this.#diskFailure;
				await work();
			});

		const reported = scheduled.catch(err => {
			if (!options.ignoreEpoch && !this.#acceptsDiskReceipt(epoch)) throw err;
			throw this.#noteDiskFailure(err);
		});
		this.#diskTail = reported.catch(() => undefined);
		return reported;
	}

	async #withAtomicPersistenceLock<T>(operation: () => Promise<T>): Promise<T> {
		using _writer = this.#moveWriter.enter();
		const predecessor = this.#atomicPersistenceTail;
		const turn = Promise.withResolvers<void>();
		this.#atomicPersistenceTail = predecessor.catch(() => undefined).then(() => turn.promise);
		await predecessor.catch(() => undefined);
		try {
			return await operation();
		} finally {
			turn.resolve();
		}
	}

	async #drainAndCloseWriter(discardPath?: string): Promise<void> {
		let tail: Promise<void>;
		do {
			const closing = this.#writer
				? this.#scheduleDiskWork(() => this.#closeWriterHandle(discardPath), {
						ignorePriorError: true,
						ignoreEpoch: true,
					})
				: this.#diskTail;
			tail = this.#diskTail;
			await closing;
		} while (tail !== this.#diskTail || this.#writer);
	}

	#closeWriterEventually(): void {
		const writer = this.#writer;
		this.#writer = undefined;
		if (writer) {
			const closing = writer.close();
			(this.#detachedWriterCloses ??= new Set()).add(closing);
			void closing.catch(() => {}).finally(() => this.#detachedWriterCloses?.delete(closing));
		}
	}

	async #closeWriterHandle(discardPath?: string): Promise<void> {
		const writer = this.#writer;
		if (!writer) return;
		this.#writer = undefined;
		try {
			await writer.close();
		} catch (error) {
			if (!discardPath || discardPath !== this.#sessionFile || writer.getError() !== error) throw error;
			await this.#storage.drain().catch(failure => {
				if (failure !== error) throw failure;
			});
		}
	}

	#latchIndeterminate(operationError: Error, recoveryErrors: readonly Error[]): SessionPersistenceIndeterminateError {
		const error = new SessionPersistenceIndeterminateError(operationError, recoveryErrors);
		this.#diskFailure = error;
		forgetExternalizedBlobs(this.#blobs);
		if (!this.#diskFailureLogged) {
			this.#diskFailureLogged = true;
			logger.error("Session persistence became indeterminate.", {
				sessionFile: this.#sessionFile,
				error: error.message,
			});
			this.#notifyPersistenceErrorObservers(error);
		}
		return error;
	}

	#notifyDurableEntries(entries: readonly SessionEntry[] = []): void {
		const notifications = [...this.#pendingDurabilityNotifications, ...entries];
		this.#pendingDurabilityNotifications = [];
		const seen = new Set<string>();
		for (const entry of notifications) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			this.#notifyEntryAppended(entry);
		}
	}

	async #authoritativelyRewriteCurrentStateLocked(operationError: Error): Promise<void> {
		if (this.#released) {
			// Terminal seal: repair would reset the disk tail (escaping the
			// close() serialization) and atomically publish #serializeBody() — after
			// release that truncates, and a revival may already own the file.
			// The original operation error still propagates to the caller.
			logger.warn("Skipped authoritative session repair after terminal release", {
				error: String(operationError),
			});
			return;
		}
		if (!this.#persist || !this.#sessionFile) return;
		const previousDiskTail = this.#diskTail;
		const writer = this.#writer;
		this.#diskEpoch++;
		const epoch = this.#diskEpoch;
		this.#writer = undefined;
		this.#diskTail = Promise.resolve();
		this.#forceFileCreation = true;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#atomicRewriteFenceEpoch = epoch;
		if (!this.#diskFailure) this.#diskFailure = operationError;
		try {
			await previousDiskTail.catch(() => undefined);
			let closeError: Error | undefined;
			if (writer) {
				try {
					await writer.close();
				} catch (error) {
					closeError = toError(error);
				}
			}
			let drainError: Error | undefined;
			try {
				await this.#storage.drain();
			} catch (error) {
				drainError = toError(error);
			}
			if (writer?.isOpen()) {
				throw this.#latchIndeterminate(operationError, [
					closeError ?? new Error("Failed to close session writer before authoritative repair."),
					...(drainError ? [drainError] : []),
				]);
			}

			do {
				this.#atomicRewriteDirty = false;
				const sessionFile = this.#sessionFile;
				if (!sessionFile) {
					throw this.#latchIndeterminate(operationError, [
						new Error("Session file disappeared during authoritative repair."),
					]);
				}
				await this.#publishAuthoritativeBody(
					sessionFile,
					operationError,
					() => !this.#released && this.#diskEpoch === epoch,
				);
				if (this.#diskEpoch !== epoch) {
					throw this.#latchIndeterminate(operationError, [
						new Error("Authoritative session repair was superseded before verification."),
					]);
				}
			} while (this.#atomicRewriteDirty);

			this.#fileIsCurrent = true;
			this.#rewriteRequired = false;
			this.#hasTitleSlot = true;
			this.#clearDiskError();
		} catch (error) {
			if (error instanceof SessionPersistenceIndeterminateError) throw error;
			throw this.#latchIndeterminate(operationError, [toError(error)]);
		} finally {
			if (this.#atomicRewriteFenceEpoch === epoch) this.#atomicRewriteFenceEpoch = null;
		}
	}

	/**
	 * Publish the current in-memory journal as `sessionFile`'s authoritative
	 * body, tolerating a write whose own acknowledgment failed but that
	 * landed anyway: a readback matching the intended body still counts as
	 * durable. Callers own serialization (the disk queue) and any
	 * `#released`/epoch guard; this only writes and repairs
	 * `#expectedDiskSize` bookkeeping via {@link #recordFullRewrite}.
	 */
	async #publishAuthoritativeBody(
		sessionFile: string,
		operationError: Error,
		commitGuard?: () => boolean,
		recoveries = 0,
	): Promise<void> {
		const reason = sessionFile === this.#sessionFile ? this.#rewriteContinuationReason() : undefined;
		const target = reason ? this.#moveOffSessionFile(reason) : sessionFile;
		const body = this.#serializeBody();
		let refusal: SessionPersistenceNotice["reason"] | undefined;
		const current = () => target === this.#sessionFile && (!commitGuard || commitGuard());
		const guardedCommit = () => {
			if (!current()) return false;
			refusal ??= this.#publicationRefusal();
			return !refusal;
		};
		const options = {
			expectedSize: this.#expectedDiskSize,
			requireDirectory: this.#expectedDiskSize !== null || !!this.#header.continuationOf,
			stageGuard: current,
			commitGuard: guardedCommit,
		};
		try {
			await (this.#storage.writeLinesAtomic
				? this.#storage.writeLinesAtomic(target, body.lines, options)
				: this.#storage.writeTextAtomic(target, joinSessionLines(body.lines), options));
			if (!current()) return;
			if (refusal) {
				if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) {
					throw new Error("Session ownership was lost during authoritative repair.");
				}
				const sibling = this.#moveOffSessionFile(refusal);
				return this.#publishAuthoritativeBody(sibling, operationError, commitGuard, recoveries + 1);
			}
		} catch (error) {
			const retryPath = await this.#recoverFromWriteConflict(error, recoveries);
			if (retryPath) return this.#publishAuthoritativeBody(retryPath, operationError, commitGuard, recoveries + 1);
			const recoveryErrors = [toError(error)];
			try {
				await this.#storage.drain();
			} catch (drainFailure) {
				recoveryErrors.push(toError(drainFailure));
			}
			let actual: string;
			try {
				actual = await this.#storage.readText(target);
			} catch (readFailure) {
				recoveryErrors.push(toError(readFailure));
				throw this.#latchIndeterminate(operationError, recoveryErrors);
			}
			if (!textMatchesLines(actual, body.lines)) {
				recoveryErrors.push(new Error("Authoritative session repair did not match durable storage."));
				throw this.#latchIndeterminate(operationError, recoveryErrors);
			}
		}
		if (!current()) return;
		this.#recordFullRewrite(target, body.bytes, body.stamp);
		this.#refreshRelocationSourceIdentity(target);
	}

	#journalIdentity(file: string) {
		if (!(this.#storage instanceof FileSessionStorage)) return undefined;
		const stat = statPathByHandle(file);
		return stat && { ino: stat.ino, dev: stat.dev, size: Number(stat.size), mtimeNs: stat.mtimeNs };
	}

	#matchesRetainedJournal(file: string): boolean {
		let snapshot: string | undefined;
		try {
			const baseline = this.#publishedIdentity;
			if (baseline?.bodyHash)
				return journalBodyMatch(file, this.#storage, baseline.bodyHash, baseline.slot) !== undefined;
			snapshot = this.#storage.readTextSync?.(file);
		} catch (error) {
			logger.debug("Cannot verify retained session history", { error: toError(error).message });
			return false;
		}
		return snapshot !== undefined && readColdTransiently(() => this.#foreignEntriesIn(snapshot))?.length === 0;
	}

	#rewriteContinuationReason(target: "journal" | "title" = "journal"): SessionPersistenceNotice["reason"] | undefined {
		const reason = this.#continuationReason();
		if (reason || this.#released || this.#sessionFileRelocating || !this.#sessionFile) return reason;
		if (this.#expectedDiskSize === null) return;
		const current = this.#journalIdentity(this.#sessionFile);
		if (!current) return;
		const baseline = this.#publishedIdentity;
		if (current.size !== this.#expectedDiskSize) {
			if (target === "title" || this.#claimRebound()) return "replaced";
		} else if (baseline) {
			if (current.ino !== baseline.ino || current.dev !== baseline.dev) return "replaced";
			if (
				baseline.verifyBeforeWrite ||
				this.#claimRebound() ||
				(baseline.mtimeNs !== undefined && baseline.mtimeNs !== current.mtimeNs)
			) {
				if (!this.#matchesRetainedJournal(this.#sessionFile)) return "replaced";
				baseline.verifyBeforeWrite = true;
				baseline.mtimeNs = current.mtimeNs;
			}
		}
		this.#journalGeneration = this.#storage.sessionGeneration?.(this.#sessionId);
	}

	#publicationRefusal(target: "journal" | "title" = "journal"): SessionPersistenceNotice["reason"] | undefined {
		const reason = this.#rewriteContinuationReason(target);
		if (reason || this.#released) return reason;
		if (this.#storage.sessionClaimRevalidated?.(this.#sessionId) === false) return "lease-lost";
	}

	#claimRebound(): boolean {
		return (
			this.#journalGeneration !== undefined &&
			this.#journalGeneration !== this.#storage.sessionGeneration?.(this.#sessionId)
		);
	}

	#recordJournalBaseline(
		source: string | SessionLoadResult["sourceIdentity"],
		entryCount = this.#entries.length,
		header = this.#publishedIdentity?.header ?? this.#header,
		bodyHash = this.#publishedIdentity?.bodyHash,
	): void {
		const identity = typeof source === "string" ? this.#journalIdentity(source) : source;
		this.#publishedIdentity = identity && {
			ino: identity.ino,
			dev: identity.dev,
			mtimeNs: identity.mtimeNs,
			bodyHash,
			slot: this.#publishedIdentity?.slot,
			header: { ...header },
			entryCount,
		};
		this.#journalGeneration = this.#storage.sessionGeneration?.(this.#sessionId);
	}

	#appendWriter(): SessionStorageWriter {
		if (!this.#sessionFile) throw new Error("Cannot open a session writer before a session file exists");

		if (this.#writer?.isOpen()) return this.#writer;

		const epoch = this.#diskEpoch;
		this.#writer = this.#storage.openWriter(this.#sessionFile, {
			flags: "a",
			appendExistingOnly: true,
			managed: true,
			onAppended: bytes => {
				if (this.#acceptsDiskReceipt(epoch)) this.#publishedIdentity?.bodyHash?.update(bytes);
			},
			onError: err => {
				if (this.#acceptsDiskReceipt(epoch)) this.#noteDiskFailure(err);
			},
		});
		return this.#writer;
	}

	#lineFor(entry: FileEntry): string {
		return `${stringifyJson(prepareEntryForPersistence(entry, this.#blobs)) ?? "null"}\n`;
	}
	#appendHandoff(
		writer: SessionStorageWriter,
		generation: number | undefined,
	): "lease-lost" | "open-elsewhere" | "replaced" | undefined {
		if (generation === undefined || writer.bindingGeneration?.() === generation) return;
		const reason = this.#continuationReason();
		if (reason) return reason;
		const file = this.#sessionFile;
		if (!file) return "replaced";
		const identity = this.#journalIdentity(file);
		if (!identity || !this.#publishedIdentity?.bodyHash || !this.#matchesRetainedJournal(file)) return "replaced";
		this.#recordJournalBaseline(identity, this.#publishedIdentity?.entryCount);
	}

	#recordDurableAppend(line: string, writer: SessionStorageWriter): void {
		if (this.#publishedIdentity) {
			this.#publishedIdentity.entryCount = this.#entries.length;
			this.#publishedIdentity.verifyBeforeWrite = false;
			this.#publishedIdentity.mtimeNs = writer.lastAppendMtimeNs;
		}
		this.#expectedDiskSize = (this.#expectedDiskSize ?? 0) + Buffer.byteLength(line, "utf8");
	}

	#recordFullRewrite(
		sessionFile: string,
		bytes: number,
		{ entryCount, lastEntry, adoptedLeaf, bodyHash, titleLine }: SessionBodyStamp,
	): void {
		if (lastEntry && adoptedLeaf !== undefined) lastEntry.activeLeafId = adoptedLeaf;
		this.#recordJournalBaseline(sessionFile, entryCount, this.#header, bodyHash);
		if (this.#publishedIdentity) this.#publishedIdentity.slot = titleLine;
		this.#landedRewrite = { sessionFile, entryCount, lastEntry };
		this.#expectedDiskSize = bytes;
		this.#unpublishedRefusedRewrite = false;
	}

	/**
	 * Confirm a publish the backend only queued. The manager's durability state
	 * (durable size, current-marking) advances only here, never at queue time:
	 * until the store confirms, the record still describes the last confirmed
	 * publish. A rejected publish is realigned with the size the store actually
	 * holds and latched, so the next append retries the transcript instead of
	 * reusing an `expectedSize` the backend never reached.
	 *
	 * `onConfirm` runs only once the backend confirms the queued publish. A
	 * deferred rewrite must neither record the replacement nor mark the manager
	 * current before then (hV-oB): an append racing the unconfirmed publish
	 * would otherwise take the hot path and land a bare append on a body the
	 * backend may still reject, inflating the CAS token past anything durable.
	 * A rewrite racing it instead carries the last confirmed token, which the
	 * store's queue-time size check fail-fasts before a second provisional
	 * publish can queue behind the unconfirmed one.
	 */
	#confirmDeferredPublish(sessionFile: string, onConfirm?: () => void): void {
		const generation = ++this.#deferredPublishGen;
		const id = this.#sessionId;
		const current = () =>
			generation === this.#deferredPublishGen && id === this.#sessionId && sessionFile === this.#sessionFile;
		const confirmed = this.#storage.confirmWrites?.(sessionFile);
		if (!confirmed) return;
		void confirmed
			.then(() => {
				if (current()) onConfirm?.();
			})
			.catch(err => {
				if (!current()) return;
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				try {
					this.#expectedDiskSize = this.#storage.existsSync(sessionFile)
						? this.#storage.statSync(sessionFile).size
						: null;
				} catch {
					// Backend unreadable: leave the record for the next write to re-establish.
				}
				this.#noteDiskFailure(err);
			});
	}

	#titleSlotLine(): string {
		return serializeTitleSlot({
			title: this.#sessionName,
			source: this.#titleSource,
			updatedAt: this.#titleUpdatedAt || this.#header.timestamp,
		});
	}

	/**
	 * Serialize the whole file — title slot, header, entries — as lines, stamped with the state they came from.
	 * Runs as the `session.rewrite` loop phase: a long transcript takes hundreds of milliseconds to stringify.
	 */
	#serializeBody(): SessionFileBody {
		const titleLine = this.#titleSlotLine();
		const headerLine = this.#lineFor(this.#header);
		const entries = this.#entries;
		const adoptedLeaf =
			this.#publishedIdentity?.entryCount === entries.length ? this.#publishedIdentity.adoptedLeaf : undefined;
		const lines: SessionLine[] = [titleLine, headerLine];
		const bodyHash =
			this.#storage instanceof FileSessionStorage ? new Bun.CryptoHasher("sha256").update(headerLine) : undefined;
		let bytes = Buffer.byteLength(titleLine, "utf8") + Buffer.byteLength(headerLine, "utf8");
		// A fork's history is its source's: copy those lines, serializing only entries recorded since.
		const verbatim = this.#verbatimEntryLines;
		let first = 0;
		if (
			verbatim &&
			verbatim.entries === entries &&
			verbatim.revision === this.#bodyRevision &&
			entries.length >= verbatim.entryCount &&
			(verbatim.entryCount === 0 || entries[verbatim.entryCount - 1] === verbatim.lastEntry)
		) {
			if (verbatim.bytes > 0) {
				lines.push(verbatim.data);
				bodyHash?.update(verbatim.data);
			}
			bytes += verbatim.bytes;
			first = verbatim.entryCount;
		}
		withLoopPhase("session.rewrite", () =>
			readColdTransiently(() => {
				for (let index = first; index < entries.length; index++) {
					const entry = entries[index];
					const line = this.#lineFor(
						adoptedLeaf !== undefined && index === entries.length - 1
							? { ...entry, activeLeafId: adoptedLeaf }
							: entry,
					);
					bodyHash?.update(line);
					bytes += Buffer.byteLength(line, "utf8");
					lines.push(line);
				}
			}),
		);
		const stamp: SessionBodyStamp = {
			entries,
			entryCount: entries.length,
			lastEntry: entries.at(-1),
			adoptedLeaf,
			bodyHash,
			revision: this.#bodyRevision,
			titleLine,
			headerLine,
		};
		return { lines, bytes, stamp };
	}

	#historyContainsAssistantMessage(): boolean {
		return this.#entries.some(isAssistantEntry);
	}

	#shouldHaveSessionFile(): boolean {
		return (
			this.#forceFileCreation ||
			this.#fileIsCurrent ||
			this.#unpublishedRefusedRewrite ||
			this.#historyContainsAssistantMessage()
		);
	}

	/** Refresh the tracked live-journal identity after an own rewrite replaced the source or destination inode. */
	#refreshRelocationSourceIdentity(targetPath: string): void {
		const relocating = this.#sessionFileRelocating;
		if (!relocating || (targetPath !== relocating.source && targetPath !== relocating.dest)) return;
		try {
			const stat = fs.statSync(targetPath, { bigint: true });
			relocating.sourceIdentity = { ino: stat.ino, dev: stat.dev };
		} catch {
			// Journal vanished mid-rewrite: keep the recorded identity.
		}
	}

	/**
	 * Live path for concurrent completed appends during {@link moveTo}.
	 * Prefers destination once rename has landed (source gone); otherwise
	 * source. Never invents a path that does not already exist.
	 */
	#liveRelocationWritePath(): string | null {
		const relocating = this.#sessionFileRelocating;
		if (!relocating) return null;
		const { source, dest, moved, sourceIdentity } = relocating;
		const current = moved ? dest : source;
		const other = moved ? source : dest;
		if (!this.#storage.existsSync(current)) return this.#storage.existsSync(other) ? other : dest;
		if (!sourceIdentity || !this.#storage.existsSync(other)) return current;
		const carriesJournal = (file: string) => {
			const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
			return stat?.ino === sourceIdentity.ino && stat.dev === sourceIdentity.dev;
		};
		return !carriesJournal(current) && carriesJournal(other) ? other : current;
	}

	/**
	 * Whether the relocation's live journal (source before the rename,
	 * destination after) is no longer ours. Relocation disables the usual
	 * continuation check, so writes during the move drain ask here instead.
	 */
	#relocationOwnershipLost(): boolean {
		const relocating = this.#sessionFileRelocating;
		if (!relocating || !this.#storage.claimSession) return false;
		const ownedPath = relocating.moved ? relocating.dest : relocating.source;
		return this.#storage.hasSessionClaim?.(this.#sessionId, ownedPath) === false;
	}

	/**
	 * Synchronously rewrite the whole file (header + entries) and keep no open
	 * writer; the next append re-opens one. `writeTextSync` returns with the
	 * bytes in the kernel page cache, so the file is software-crash durable.
	 *
	 * During {@link moveTo}, writes to the live relocation path (source pre-
	 * rename, destination post-rename) rather than always `#sessionFile`, so
	 * concurrent completed entries are durable without recreating a vacated source.
	 */
	#rewriteSynchronously(observedLoss?: SessionPersistenceNotice["reason"]): void {
		if (this.#released) return;
		if (!this.#persist || !this.#shouldHaveSessionFile()) return;
		let targetPath = this.#liveRelocationWritePath() ?? this.#sessionFile;
		if (!targetPath) return;
		if (this.#relocationOwnershipLost()) {
			// Defer the write instead of rewriting a journal a peer now owns;
			// the entry stays for the post-move rewrite.
			this.#deferRefusedRewrite();
			return;
		}

		const guardedPath = targetPath;
		const captureIdentity = () => {
			if (!(this.#storage instanceof FileSessionStorage)) return null;
			const stat = fs.statSync(guardedPath, { bigint: true, throwIfNoEntry: false });
			return stat ? { ino: stat.ino, dev: stat.dev } : null;
		};

		if (this.#storage.hasDirectorySync?.(path.dirname(targetPath)) === false) {
			// The journal directory is gone (a session delete took it while this
			// manager was open): defer instead of recreating it. A missing
			// journal in a kept directory still republishes below.
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			this.#noteDiskFailure(new SessionFileMissingError(targetPath));
			return;
		}

		try {
			let expectedIdentity = captureIdentity();
			const reason = observedLoss ?? this.#rewriteContinuationReason();
			if (reason) targetPath = this.#moveOffSessionFile(reason);
			let body = this.#serializeBody();
			this.#diskEpoch++;
			this.#diskTail = Promise.resolve();
			this.#closeWriterEventually();
			for (let recoveries = 0; ; recoveries++) {
				let refused: SessionPersistenceNotice["reason"] | undefined;
				try {
					const options = {
						expectedSize: this.#expectedDiskSize,
						expectedIdentity: targetPath === guardedPath ? expectedIdentity : undefined,
						commitGuard: () => {
							if (this.#released || this.#relocationOwnershipLost()) return false;
							refused ??= this.#publicationRefusal();
							return !refused;
						},
					};
					if (this.#storage.writeLinesSync) this.#storage.writeLinesSync(targetPath, body.lines, options);
					else this.#storage.writeTextSync(targetPath, joinSessionLines(body.lines), options);
					this.#refreshRelocationSourceIdentity(targetPath);
					break;
				} catch (err) {
					const lostReason =
						err instanceof SessionFileReplacedError ? (refused ?? this.#rewriteContinuationReason()) : undefined;
					let identityRefused = false;
					if (err instanceof SessionFileReplacedError && targetPath === guardedPath) {
						try {
							const stat = fs.statSync(targetPath, { bigint: true });
							identityRefused =
								expectedIdentity === null ||
								stat.ino !== expectedIdentity.ino ||
								stat.dev !== expectedIdentity.dev;
						} catch {
							identityRefused = expectedIdentity !== null;
						}
					}
					if (lostReason || identityRefused) {
						if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) throw err;
						targetPath = this.#moveOffSessionFile(lostReason ?? "lease-lost");
						body = this.#serializeBody();
						continue;
					}
					if (err instanceof SessionWriteConflictError && targetPath === guardedPath)
						expectedIdentity = captureIdentity();
					const retryPath = this.#recoverFromWriteConflictSync(err, recoveries);
					if (!retryPath) throw err;
					targetPath = retryPath;
					body = this.#serializeBody();
				}
			}
			this.#clearDiskError();
			if (this.#storage.defersSyncPublish) {
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				// The publish is only queued: record nothing and stay non-current
				// until the backend confirms (hV-oB). A racing rewrite still
				// carries the last confirmed token, so the store's queue-time
				// size check fail-fasts it instead of queueing a second
				// provisional publish behind the unconfirmed one; a racing
				// append retries the transcript on the cold path instead of
				// landing a bare append on a body the backend may still reject.
				// The success handler below is the single place the replacement
				// becomes durable state.
				const { bytes, stamp } = body;
				const publishedPath = targetPath;
				this.#confirmDeferredPublish(publishedPath, () => {
					this.#recordFullRewrite(publishedPath, bytes, stamp);
					const bodyIsCurrent = this.#entriesRecordedSince(stamp)?.length === 0;
					if (!bodyIsCurrent) {
						// Entries raced the unconfirmed publish: the confirmed
						// body predates them. Stay non-current and re-issue the
						// full transcript instead of declaring it durable
						// (rvEW); the re-issued publish carries the
						// just-confirmed size token, so its queue-time check
						// passes.
						this.#fileIsCurrent = false;
						this.#rewriteRequired = true;
						this.#rewriteSynchronously();
						return;
					}
					if (!this.#sessionFileRelocating || publishedPath === this.#sessionFile) {
						this.#fileIsCurrent = true;
						this.#materializeBreadcrumb();
						this.#rewriteRequired = false;
						this.#hasTitleSlot = true;
					}
				});
				return;
			}
			this.#recordFullRewrite(targetPath, body.bytes, body.stamp);
			// Only mark the manager current when writing the active session path.
			// Mid-move writes update the live relocation path; `#sessionFile` is
			// still the pre-repoint source until moveTo repoints it.
			if (!this.#sessionFileRelocating || targetPath === this.#sessionFile) {
				this.#fileIsCurrent = true;
				this.#materializeBreadcrumb();
				this.#rewriteRequired = false;
				this.#hasTitleSlot = true;
			} else {
				// Destination body is current on disk; in-memory still needs a
				// header-cwd rewrite after repoint, but entries are durable.
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				this.#hasTitleSlot = true;
			}
		} catch (err) {
			this.#noteDiskFailure(err);
		}
	}

	/**
	 * Rewrite the whole file atomically (temp-write + rename, EPERM-safe) on the
	 * disk chain. The body is serialized after the writer is closed. The fence
	 * is enabled BEFORE `#closeWriterHandle()` and stays active until the last
	 * atomic publish returns, so a sync append landing in the close-yield window
	 * cannot open a fresh writer that the pending replacement would then detach
	 * from the current JSONL path. A `commitGuard` also prevents a superseding
	 * synchronous rewrite from being overwritten by the stale body serialized
	 * before it ran.
	 */
	async #rewriteAtomically(): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#released) return;

		const startEpoch = this.#diskEpoch;
		await this.#scheduleDiskWork(
			async () => {
				if (await this.#runFencedAtomicRewrite(startEpoch)) {
					this.#fileIsCurrent = true;
					this.#materializeBreadcrumb();
					this.#rewriteRequired = false;
					this.#hasTitleSlot = true;
				}
			},
			{ epoch: startEpoch },
		);
	}

	async #reconcilePublishedSize(sessionFile: string, body: SessionFileBody, epoch: number): Promise<void> {
		const actual = await this.#storage.readText(sessionFile).catch(() => undefined);
		if (actual !== undefined && sessionFile === this.#sessionFile && textMatchesLines(actual, body.lines)) {
			if (!this.#released && this.#diskEpoch === epoch) {
				this.#recordFullRewrite(sessionFile, body.bytes, body.stamp);
				return;
			}
			this.#expectedDiskSize = body.bytes;
			if (this.#released) {
				const { entryCount, lastEntry } = body.stamp;
				this.#landedRewrite = { sessionFile, entryCount, lastEntry };
			}
		}
	}

	/**
	 * Shared fenced atomic-rewrite loop used by `#rewriteAtomically` and the
	 * `#persistTitleChangeEntry` fallback. Holds `#atomicRewriteActive` across
	 * the writer close and the full-file replace, and loops on
	 * `#atomicRewriteDirty` so any fenced append that lands during the rewrite
	 * is captured before the task resolves. On a store that defers its
	 * publishes, entries recorded while the body published follow it as one
	 * append when they are all the body lacks, instead of another full
	 * rewrite. Returns `false` when the disk epoch moved so callers skip
	 * current-marking updates; a body that landed before that change still
	 * advances the durable byte record after readback.
	 */
	async #runFencedAtomicRewrite(epoch: number): Promise<boolean> {
		if (this.#released) return false;
		this.#atomicRewriteFenceEpoch = epoch;
		// The first body holds every entry recorded before it, those that waited
		// on an earlier rewrite included.
		this.#unsavedWaitingEntry = undefined;
		let recoveries = 0;
		try {
			do {
				this.#atomicRewriteDirty = false;
				await this.#closeWriterHandle();
				if (this.#diskEpoch !== epoch) return false;
				const reason = this.#rewriteContinuationReason();
				if (reason) this.#moveOffSessionFile(reason);
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return false;
				// An entry that waited until here is in this body; one that waits from
				// here on is not, and replaces the one read here.
				const waitingInBody: SessionEntry | undefined = this.#unsavedWaitingEntry;
				const body = this.#serializeBody();
				let ownershipRefused = false;
				const current = () => !this.#released && this.#diskEpoch === epoch;
				const options = {
					expectedSize: this.#expectedDiskSize,
					requireDirectory: this.#expectedDiskSize !== null || !!this.#header.continuationOf,
					stageGuard: current,
					commitGuard: () => {
						if (!current()) return false;
						if (this.#publicationRefusal() || this.#relocationOwnershipLost()) {
							ownershipRefused = true;
							return false;
						}
						return true;
					},
				};
				try {
					await (this.#storage.writeLinesAtomic
						? this.#storage.writeLinesAtomic(sessionFile, body.lines, options)
						: this.#storage.writeTextAtomic(sessionFile, joinSessionLines(body.lines), options));
				} catch (error) {
					if (await this.#recoverFromWriteConflict(error, recoveries)) {
						recoveries++;
						// Publish the whole transcript against what the recovery found on the next pass.
						this.#atomicRewriteDirty = true;
						continue;
					}
					await this.#reconcilePublishedSize(sessionFile, body, epoch);
					throw error;
				}
				if (this.#diskEpoch !== epoch) {
					await this.#reconcilePublishedSize(sessionFile, body, epoch);
					return false;
				}
				if (ownershipRefused) {
					// Ownership was lost while staging and the epoch never moved, so
					// no superseding rewrite owns durability: nothing published.
					// Stay non-current; the next write continues lease-lost with
					// every entry still in memory.
					this.#deferRefusedRewrite();
					return false;
				}
				this.#recordFullRewrite(sessionFile, body.bytes, body.stamp);
				this.#refreshRelocationSourceIdentity(sessionFile);
				if (this.#unsavedWaitingEntry === waitingInBody) this.#unsavedWaitingEntry = undefined;
				if (this.#atomicRewriteDirty && this.#appendEntriesRecordedSince(sessionFile, body.stamp)) {
					this.#atomicRewriteDirty = false;
					this.#unsavedWaitingEntry = undefined;
				}
			} while (this.#atomicRewriteDirty);
			return true;
		} finally {
			// Only relinquish the fence if we still own it. A superseding
			// synchronous rewrite (`flushSync` → `#rewriteSynchronously`) may
			// have reset `#diskTail`, scheduled a fresh atomic task at the new
			// epoch, and that task may have taken ownership of the fence while
			// this stale rewrite was still awaiting storage. Clearing it here
			// unconditionally would strand appends during the newer publish.
			if (this.#atomicRewriteFenceEpoch === epoch) this.#atomicRewriteFenceEpoch = null;
			if (this.#released && this.#unsavedWaitingEntry && this.#storage.defersSyncPublish) {
				this.#sealSupersededWaitingEntries = true;
			}
		}
	}

	/**
	 * The entries recorded since `stamp`'s body was serialized, when appending
	 * them is all that body lacks; `undefined` when the journal changed in
	 * another way since (an entry updated in place, a new title slot or
	 * header, a replaced history), which only a full rewrite saves.
	 */
	#entriesRecordedSince(stamp: SessionBodyStamp): readonly SessionEntry[] | undefined {
		const entries = this.#entries;
		if (
			stamp.entries !== entries ||
			entries.length < stamp.entryCount ||
			entries[stamp.entryCount - 1] !== stamp.lastEntry ||
			stamp.revision !== this.#bodyRevision ||
			stamp.titleLine !== this.#titleSlotLine() ||
			stamp.headerLine !== this.#lineFor(this.#header)
		) {
			return undefined;
		}
		return entries.slice(stamp.entryCount);
	}

	/**
	 * On a store that defers its publishes, save the entries that waited for the
	 * fenced rewrite of `sessionFile` (see `#appendToCurrentSessionFile`) as one
	 * append after its landed body. Returns `false`, leaving them to another
	 * full rewrite, on any other store, during an atomic entry batch or a move,
	 * when the journal changed in another way than by those entries, or when
	 * that append fails before it reaches the store.
	 */
	#appendEntriesRecordedSince(sessionFile: string, stamp: SessionBodyStamp): boolean {
		if (
			!this.#storage.defersSyncPublish ||
			this.#atomicEntryBatch ||
			this.#sessionFileRelocating ||
			sessionFile !== this.#sessionFile
		) {
			return false;
		}
		const recorded = this.#entriesRecordedSince(stamp);
		if (!recorded) return false;
		// The body and the entries after it hold the whole journal: an entry
		// recorded before the caller marks the file current appends after them.
		this.#fileIsCurrent = true;
		this.#rewriteRequired = false;
		this.#unpublishedRefusedRewrite = false;
		if (recorded.length > 0) this.#appendEntriesToWriter(recorded);
		return this.#fileIsCurrent;
	}

	#appendToSessionFile(entry: SessionEntry): void {
		if (this.#released || !this.#persist || !this.#sessionFile) return;
		if (this.#atomicEntryBatch && !this.#atomicEntryBatch.appendOnly) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			this.#atomicRewriteDirty = true;
			return;
		}
		if (this.#diskFailure) {
			// The failed entry and any later entries remain in memory. A full
			// replacement is the writability probe and restores all of them once
			// transient storage pressure clears.
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
		}

		// Lazy gate: a brand-new session is not written until it has an assistant
		// message (or someone forced creation), so sessions that never produce
		// output never create a file.
		if (!this.#shouldHaveSessionFile()) {
			this.#fileIsCurrent = false;
			return;
		}

		// The first durable entry after draft consumption races the old manager's
		// close-time GC. Serialize that one transition with the GC; once any
		// durable entry exists, later appends cannot satisfy its delete predicate.
		try {
			if (
				this.#storage.withSessionFileLockSync &&
				this.#draftOnlySessionCleanupArmed &&
				!isDraftOnlyMetadataEntry(entry) &&
				this.#entries.every(candidate => candidate === entry || isDraftOnlyMetadataEntry(candidate))
			) {
				this.#storage.withSessionFileLockSync(this.#sessionFile, () => this.#appendToCurrentSessionFile(entry));
			} else {
				this.#appendToCurrentSessionFile(entry);
			}
		} catch (err) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			this.#noteDiskFailure(err);
		}
	}

	#appendToCurrentSessionFile(entry: SessionEntry): void {
		// Atomic replacement / move window: do not open a fresh append writer that
		// a Windows EPERM replace could detach from the current JSONL path.
		// - moveTo: write a full body to the live relocation path (source pre-
		//   rename, destination post-rename) so completed entries are durable
		//   without recreating a vacated source.
		// - in-place atomic fence: supersede the pending publish with a
		//   synchronous full-body rewrite; bumping `#diskEpoch` abandons the
		//   in-flight atomic via its `commitGuard`. Not on a store that defers
		//   its publishes (`defersSyncPublish`): its index can already hold the
		//   in-flight body, so a synchronous rewrite stated against the size
		//   before it is refused. There the entry waits: the fenced rewrite
		//   appends it once its body lands, and an authoritative repair
		//   publishes the whole transcript again with it.
		if (this.#sessionFileRelocating) {
			this.#rewriteSynchronously();
			return;
		}
		if (this.#atomicRewriteFenceEpoch !== null && this.#atomicRewriteFenceEpoch === this.#diskEpoch) {
			this.#atomicRewriteDirty = true;
			if (this.#storage.defersSyncPublish) {
				this.#unsavedWaitingEntry = entry;
				return;
			}
			this.#rewriteSynchronously();
			return;
		}
		// Cold/divergent: not on disk yet, in-memory entries diverged from the
		// file, or another live process owns it → rewrite the whole file
		// synchronously (to a sibling in the last case) and keep going.
		if (
			!this.#fileIsCurrent ||
			this.#rewriteRequired ||
			(this.#sessionFile && this.#storage.existsConfirmedSync?.(this.#sessionFile) === false)
		) {
			this.#rewriteSynchronously();
			return;
		}
		if (this.#continueOnConflict()) return;

		// Hot path: write the entry directly on the writer, outside the async disk
		// chain. A mid-close writer leaves `#writer` undefined, so `#appendWriter`
		// simply opens a fresh append handle and the entry still lands.
		this.#appendEntriesToWriter([entry]);
	}

	#deferRefusedRewrite(): void {
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		this.#unpublishedRefusedRewrite = true;
	}

	#continueOnConflict(reason = this.#continuationReason()): boolean {
		if (!reason) return false;
		this.#deferRefusedRewrite();
		this.#rewriteSynchronously(reason);
		return true;
	}

	#reconcileAppendHistory(pending: readonly SessionEntry[]): boolean {
		const file = this.#sessionFile;
		if (!file || !this.#storage.readTextSync) return false;
		const baseline = this.#publishedIdentity;
		if (
			baseline?.bodyHash &&
			baseline.entryCount === this.#entries.length - pending.length &&
			journalBodyMatch(file, this.#storage, baseline.bodyHash, baseline.slot) === "complete"
		) {
			this.#recordJournalBaseline(file, baseline.entryCount);
			return true;
		}
		const parsed = readAppendJournal(file, this.#storage);
		if (!parsed || !this.#matchesJournalHeader(parsed)) return false;
		const { entries, malformedRecords } = parsed;
		normalizeLoadedUsage(entries);
		const retained = this.#entries.length - pending.length;
		if (malformedRecords || entries.length < retained + 1) return false;
		const requireSamePrefix = !this.#claimRebound();
		for (let i = 0; i < retained; i++) {
			const previous = this.#entries[i];
			const replacement = entries[i + 1];
			if (
				replacement.type !== previous.type ||
				replacement.id !== previous.id ||
				replacement.parentId !== previous.parentId ||
				(requireSamePrefix && this.#lineFor(previous) !== this.#lineFor(replacement))
			)
				return false;
		}
		for (let i = retained + 1; i < entries.length; i++) {
			if (entries[i].type === "session" || this.#index.has(entries[i].id)) return false;
		}
		resolveBlobRefsInEntriesSync(entries, this.#blobs);
		const history = entries.slice(1) as SessionEntry[];
		history.push(...pending);
		this.#recordJournalBaseline(file, entries.length - 1, undefined, parsed.bodyHash);
		if (this.#publishedIdentity)
			this.#publishedIdentity.slot = parsed.titleSlot && serializeTitleSlot(parsed.titleSlot);
		this.#entries = history;
		this.#index.rebuild(history);
		this.#bodyRevision++;
		this.#stowColdEntries();
		this.#expectedDiskSize = parsed.sourceSize;
		return true;
	}

	/**
	 * Write `entries` on the append writer as one append. Prefer appendSync so
	 * write failures latch `#diskFailure` before this call returns (not via a
	 * discarded rejected Promise after a later microtask). Callers stay
	 * non-throwing here — the core turn loop invokes
	 * appendMessage/appendCustomEntry without try/catch. A later entry retries
	 * all in-memory state through a full rewrite. File writers apply each line
	 * to the OS page cache before return.
	 */
	#appendEntriesToWriter(entries: readonly SessionEntry[]): void {
		let text = "";
		for (const entry of entries) text += this.#lineFor(entry);
		let unreconciled = false;
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const opening = !this.#writer?.isOpen();
				const writer = this.#appendWriter();
				if (!writer.appendSync || this.#storage.defersSyncPublish) {
					this.#appendAndConfirm(writer, text);
					return;
				}
				const generation = writer.bindingGeneration?.();
				if (generation !== undefined && this.#continueOnConflict()) return;
				const rebound = this.#claimRebound();
				const baseline = this.#publishedIdentity;
				if ((opening || rebound) && baseline && this.#sessionFile) {
					if (rebound && baseline.entryCount !== this.#entries.length - entries.length) {
						this.#rewriteSynchronously();
						return;
					}
					const current = this.#journalIdentity(this.#sessionFile);
					unreconciled ||=
						current !== undefined &&
						(rebound ||
							baseline.verifyBeforeWrite ||
							current.size !== this.#expectedDiskSize ||
							current.mtimeNs !== baseline.mtimeNs ||
							current.ino !== baseline.ino ||
							current.dev !== baseline.dev);
				}
				if (unreconciled) {
					if (!readColdTransiently(() => this.#reconcileAppendHistory(entries))) {
						this.#continueOnConflict("replaced");
						return;
					}
					unreconciled = false;
				}
				writer.appendSync(text, generation);
				const handoff = this.#appendHandoff(writer, generation);
				if (handoff && this.#continueOnConflict(handoff)) return;
				this.#recordDurableAppend(text, writer);
				return;
			} catch (error) {
				if (this.#continueOnConflict()) return;
				if (
					attempt === 0 &&
					error instanceof SessionFileReplacedError &&
					!this.#sessionFileRelocating &&
					this.#sessionFile &&
					this.#storage.existsSync(this.#sessionFile)
				) {
					unreconciled = true;
					this.#closeWriterEventually();
					continue;
				}
				if (unreconciled || (attempt !== 0 && error instanceof SessionFileReplacedError)) {
					logger.debug("Cannot reconcile replaced session journal", { error: toError(error).message });
					this.#continueOnConflict("replaced");
					return;
				}
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				if (error instanceof SessionFileMissingError) {
					logger.warn("Session file was deleted while open; rewriting it", { sessionFile: error.path });
					this.#rewriteSynchronously();
				} else {
					this.#noteDiskFailure(error);
				}
				return;
			}
		}
	}

	#appendAndConfirm(writer: SessionStorageWriter, text: string): void {
		const id = this.#sessionId;
		const file = this.#sessionFile;
		const epoch = this.#diskEpoch;
		const current = () => this.#acceptsDiskReceipt(epoch) && id === this.#sessionId && file === this.#sessionFile;
		writer.appendSync?.(text);
		const confirmed = writer.appendSync ? writer.flush() : writer.append(text);
		void confirmed
			.then(() => {
				if (current()) this.#recordDurableAppend(text, writer);
			})
			.catch(err => {
				if (!current()) return;
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				this.#noteDiskFailure(err);
			});
	}

	/**
	 * Whether the last body a full rewrite landed on `sessionFile` holds
	 * `entry`. `false` when the journal's entry at that body's end is no longer
	 * the body's last entry (a replaced or pruned history), so the caller
	 * writes the entry.
	 */
	#landedRewriteHolds(sessionFile: string, entry: SessionEntry): boolean {
		const landed = this.#landedRewrite;
		if (!landed || landed.sessionFile !== sessionFile) return false;
		const entries = this.#entries;
		if (landed.entryCount === 0 || entries[landed.entryCount - 1] !== landed.lastEntry) return false;
		// From the end: the entry is recent, and most entries the body holds lie before it.
		const at = entries.lastIndexOf(entry);
		return at !== -1 && at < landed.entryCount;
	}

	async #persistTitleChangeEntry(entry: TitleChangeEntry, update: SessionTitleUpdate): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#diskFailure) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			this.#rewriteSynchronously();
			if (this.#diskFailure) throw this.#diskFailure;
			return;
		}

		if (!this.#shouldHaveSessionFile()) {
			this.#fileIsCurrent = false;
			return;
		}

		// Title changes use their own asynchronous append path rather than
		// #appendToSessionFile. During move, write the full body (including the
		// title entry) to the live relocation path so a crash mid-move still
		// keeps the title change; the trailing rewrite still updates header cwd.
		if (this.#sessionFileRelocating) {
			this.#rewriteSynchronously();
			return;
		}

		if (
			!this.#fileIsCurrent ||
			this.#rewriteRequired ||
			!this.#hasTitleSlot ||
			!this.#storage.existsSync(this.#sessionFile)
		) {
			await this.#rewriteAtomically();
		} else if (await this.#updateTitleSlot(entry, update)) return;
		if (this.#released && this.#sessionFile && !this.#landedRewriteHolds(this.#sessionFile, entry)) {
			if (this.#storage.defersSyncPublish) this.#sealSupersededWaitingEntries = true;
			else this.#noteDiskFailure(new Error("Session title changes were not saved before the journal was sealed."));
		}
	}

	async #updateTitleSlot(entry: TitleChangeEntry, update: SessionTitleUpdate): Promise<boolean> {
		const epoch = this.#diskEpoch;
		const line = this.#lineFor(entry);
		let published = false;
		await this.#scheduleDiskWork(
			async () => {
				if (this.#released) return;
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return;
				try {
					// A fenced rewrite ahead of this task can already have published
					// the entry: its loop writes the whole transcript again when the
					// title changed while its body published.
					let loss: SessionPersistenceNotice["reason"] | undefined;
					let moveRefused = false;
					const current = () => !this.#released && this.#diskEpoch === epoch && sessionFile === this.#sessionFile;
					const canPublish = () => {
						if (!current()) return false;
						loss ??= this.#publicationRefusal("title");
						moveRefused ||= this.#relocationOwnershipLost();
						return !loss && !moveRefused;
					};
					let lineLanded = this.#landedRewriteHolds(sessionFile, entry);
					if (!lineLanded && current()) loss = this.#rewriteContinuationReason();
					if (!lineLanded && !loss && current()) {
						const writer = this.#appendWriter();
						if (canPublish()) {
							const generation = writer.bindingGeneration?.();
							await writer.append(line, generation);
							if (current()) loss = this.#appendHandoff(writer, generation) ?? this.#rewriteContinuationReason();
							lineLanded = !loss && current();
							if (lineLanded) this.#recordDurableAppend(line, writer);
						}
					}
					if (lineLanded && current()) {
						let titleRefused = false;
						await this.#storage.updateSessionTitle(sessionFile, update, {
							commitGuard: () => {
								titleRefused = !canPublish();
								return !titleRefused;
							},
							onWritten: mtimeNs => {
								if (current() && this.#publishedIdentity) this.#publishedIdentity.mtimeNs = mtimeNs;
							},
						});
						if (!titleRefused && current() && this.#publishedIdentity) {
							this.#publishedIdentity.slot = serializeTitleSlot(update);
							loss = this.#rewriteContinuationReason("title");
						}
						if (!titleRefused && !loss) {
							published = true;
							if (!this.#released && this.#diskEpoch === epoch) this.#fileIsCurrent = true;
							return;
						}
					}
					if (this.#released || this.#diskEpoch !== epoch) return;
					if (moveRefused) {
						this.#deferRefusedRewrite();
						return;
					}
					if (loss) this.#moveOffSessionFile(loss);
				} catch (error) {
					if (this.#released) throw error;
					if (this.#diskEpoch !== epoch) return;
					if (
						error instanceof SessionFileReplacedError &&
						!this.#sessionFileRelocating &&
						!this.#matchesRetainedJournal(sessionFile)
					) {
						this.#moveOffSessionFile("replaced");
					}
					logger.debug("Could not update the session title in place; rewriting the journal", {
						sessionFile,
						error: toError(error).message,
					});
				}
				if (this.#diskEpoch !== epoch || !(await this.#runFencedAtomicRewrite(epoch))) return;
				this.#clearDiskError();
				this.#fileIsCurrent = true;
				this.#rewriteRequired = false;
				this.#hasTitleSlot = true;
			},
			{ epoch },
		);
		return published;
	}

	#notifyEntryAppended(entry: SessionEntry): void {
		const callback = this.onEntryAppended;
		if (callback) {
			try {
				callback(entry);
			} catch (err) {
				logger.warn("collab entry hook failed", { error: String(err) });
			}
		}
	}

	/** `origin`: where an automatic fork that kept nothing branches off (see {@link resolveBranchOrigin}). */
	#resetToNewSession(
		options?: NewSessionOptions,
		forcedSessionFile?: string,
		origin?: SessionBranchOrigin,
	): string | undefined {
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();
		this.#expectedDiskSize = null;
		this.#journalGeneration = undefined;
		this.#publishedIdentity = undefined;
		this.#reconcileSessionDirForFallback();
		if (options?.sessionDir && this.#persist) {
			this.#sessionDir = path.resolve(options.sessionDir);
			this.#storage.ensureDirSync(this.#sessionDir);
			this.#rememberSessionStorageDir(this.#sessionDir);
		}
		this.#sessionId = options?.sessionId ?? mintSessionId();
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = undefined;
		this.#titleSource = undefined;
		this.#titleUpdatedAt = "";
		this.#hasTitleSlot = true;

		const timestamp = nowIso();
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			timestamp,
			cwd: this.#cwd,
			origin: this.#origin,
			parentSession: options?.parentSession,
			forkTrigger: options?.parentSession === undefined ? undefined : (options.forkTrigger ?? "linked"),
			...origin,
			providerPromptCacheKey: options?.providerPromptCacheKey,
			taskPromptCacheKey: options?.taskPromptCacheKey,
		};
		const workspace = normalizeSessionWorkspace({
			cwd: this.#cwd,
			directories: options?.additionalDirectories ?? [],
		});
		this.#additionalDirectories = additionalWorkspaceDirectories(workspace);
		if (this.#additionalDirectories.length > 0) {
			this.#header.additionalDirectories = [...this.#additionalDirectories];
		}
		this.#titleUpdatedAt = timestamp;

		this.#entries = [];
		this.#index.clear();
		this.#cold = undefined;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#unpublishedRefusedRewrite = false;
		this.#loadedMalformedRecords = 0;
		this.#forceFileCreation = false;
		this.#draftOnlySessionCleanupArmed = false;
		this.#turnBudgetTotal = null;
		this.#turnBudgetHard = false;
		this.#turnOutputBaseline = 0;
		this.#turnEvalOutput = 0;
		this.#artifactManager = null;
		this.#adoptedArtifactManager = null;

		if (this.#persist) {
			this.#sessionFile =
				forcedSessionFile ??
				path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
			this.#claimSession();
			this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, true);
		} else {
			this.#sessionFile = undefined;
		}

		return this.#sessionFile;
	}

	#applyEntries(header: SessionHeader, entries: SessionEntry[]): void {
		this.#header = header;
		this.#entries = entries;
		this.#cold = undefined;
		this.#sessionId = header.id;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = header.timestamp;
		const repairedUsage = normalizeLoadedUsage(entries);
		if (repairedUsage > 0) logger.warn("Loaded assistant messages with incomplete usage", { count: repairedUsage });
		this.#index.rebuild(entries);
	}

	#freshEntryFields(): { id: string; parentId: string | null; timestamp: string; runtime: RuntimeIdentity } {
		return {
			id: generateId(this.#index),
			parentId: this.#index.leafId(),
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
		};
	}

	#setLeaf(id: string | null): void {
		this.#index.setLeaf(id);
		const batch = this.#atomicEntryBatch;
		if (batch && !batch.collecting) {
			batch.externalLeafChanged = true;
			batch.externalLeafId = id;
		}
	}

	#recordEntry(entry: SessionEntry): void {
		this.#moveWriter.assertWritable();
		if (this.#released) {
			logger.warn("Dropped session entry appended after terminal release", { type: entry.type });
			return;
		}
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantUsage(entry.message)) {
			logger.warn("Assistant message recorded with incomplete usage", { id: entry.id });
		}
		this.#entries.push(entry);
		this.#index.insert(entry);
		const batch = this.#atomicEntryBatch;
		if (batch?.collecting) batch.entryIds.add(entry.id);
		if (batch && !batch.collecting) {
			batch.externalLeafChanged = true;
			// An off-branch entry replays to the leaf it captured, not to itself.
			batch.externalLeafId = sessionEntryLeafId(entry);
		}
		this.#appendToSessionFile(entry);
		if (batch) batch.deferredNotifications.push(entry);
		else this.#notifyEntryAppended(entry);
	}

	#rollbackAtomicEntryBatch(batch: AtomicEntryBatch): void {
		const retainedAncestor = (id: string | null): string | null => {
			const seen = new Set<string>();
			while (id && batch.entryIds.has(id) && !seen.has(id)) {
				seen.add(id);
				id = this.#index.get(id)?.parentId ?? null;
			}
			return id;
		};
		const retained = this.#entries.filter(entry => !batch.entryIds.has(entry.id));
		for (const entry of retained) {
			entry.parentId = retainedAncestor(entry.parentId);
			// An off-branch entry captured a staged leaf; keep it pointing at a surviving entry.
			if (typeof entry.activeLeafId === "string") {
				entry.activeLeafId = retainedAncestor(entry.activeLeafId);
			}
		}
		const restoredLeaf = retainedAncestor(batch.externalLeafChanged ? batch.externalLeafId : batch.preBatchLeafId);
		this.#entries = retained;
		this.#index.rebuild(retained);
		this.#index.setLeaf(restoredLeaf && this.#index.has(restoredLeaf) ? restoredLeaf : null);
	}

	#draftPath(): string | null {
		const artifactsDir = this.getArtifactsDir();
		return artifactsDir ? path.join(artifactsDir, "draft.txt") : null;
	}

	#draftOnlySessionMarkerPath(): string | null {
		const artifactsDir = artifactsDirectoryFor(this.#sessionFile);
		return artifactsDir ? path.join(artifactsDir, DRAFT_ONLY_SESSION_MARKER) : null;
	}

	#hasDraftOnlySessionMarker(): boolean {
		const markerPath = this.#draftOnlySessionMarkerPath();
		return markerPath !== null && this.#storage.existsSync(markerPath);
	}

	async #clearDraftOnlySessionMarker(): Promise<void> {
		const markerPath = this.#draftOnlySessionMarkerPath();
		if (!markerPath) return;
		try {
			await this.#storage.unlink(markerPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}

	/**
	 * The spill manager: the adopted parent's, else one over this session's
	 * `local://` root — `<session>/local`, or `$TMPDIR/omp-local/<sessionId>`
	 * without a session file. Rebuilt when that root moves.
	 */
	#artifactManagerForSession(): ArtifactManagerApi {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager;

		const sessionFile = this.#sessionFile;
		const sessionDir = artifactsDirectoryFor(sessionFile);
		const localRoot = sessionLocalRoot(sessionDir, this.#sessionId);
		if (this.#artifactManager?.dir === localRoot) return this.#artifactManager;

		const pendingCopy = this.#pendingArtifactCopy;
		this.#artifactManager = new ArtifactManager(
			localRoot,
			sessionDir,
			sessionFile && pendingCopy?.sessionFile === sessionFile ? pendingCopy.done : undefined,
		);
		return this.#artifactManager;
	}

	/** Refresh a held lease before mutating locations; a connected move fence may refuse the edit. */
	#updateOwner(file: string | undefined, cwd: string, directories: readonly string[]): void {
		if (file && this.#sessionClaim?.sessionId === this.#sessionId && this.#sessionClaim.release) {
			// `file` may be the destination. Only the current journal can validate a lost claim.
			if (
				this.#storage.isSessionClaimLost?.(this.#sessionId) !== false &&
				this.#storage.hasSessionClaim?.(this.#sessionId, this.#sessionFile) === false
			) {
				throw new SessionMoveRefusedError(`Cannot relocate "${this.#sessionFile}": ownership was lost.`);
			}
			try {
				this.#storage.updateSessionOwner?.(this.#sessionId, file, { draftCwd: cwd, draftDirectories: directories });
			} catch (error) {
				if (error instanceof OfflineLeaseContention) throw new SessionMoveRefusedError(error.message);
				throw error;
			}
		}
	}

	#notifyLocationListeners(): void {
		for (const callback of Array.from(this.#locationChangedCallbacks)) {
			try {
				callback();
			} catch (err) {
				logger.warn("SessionManager: location change hook failed", { error: String(err) });
			}
		}
	}

	#notifySessionNameListeners(): void {
		for (const callback of Array.from(this.#sessionNameChangedCallbacks)) {
			try {
				callback();
			} catch (err) {
				logger.warn("SessionManager: session name change hook failed", { error: String(err) });
			}
		}
	}

	static #cleanTitle(raw: string): string {
		return raw
			.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
			.replace(/ +/g, " ")
			.trim();
	}

	/** Puts a binary blob into the blob store and returns the blob reference. */
	async putBlob(data: Buffer, options?: BlobPutOptions): Promise<BlobPutResult> {
		return this.#blobs.put(data, options);
	}

	/** Synchronous variant of {@link putBlob} for rebuild-only render paths. */
	putBlobSync(data: Buffer, options?: BlobPutOptions): BlobPutResult {
		return this.#blobs.putSync(data, options);
	}

	captureState(): SessionManagerStateSnapshot {
		const snapshot = {
			cwd: this.#cwd,
			sessionDir: this.#sessionDir,
			sessionStorageDirs: this.#sessionStorageDirs,
			sessionId: this.#sessionId,
			sessionName: this.#sessionName,
			titleSource: this.#titleSource,
			titleUpdatedAt: this.#titleUpdatedAt,
			hasTitleSlot: this.#hasTitleSlot,
			sessionFile: this.#sessionFile,
			expectedDiskSize: this.#expectedDiskSize,
			journalGeneration: this.#journalGeneration,
			publishedIdentity: this.#publishedIdentity && {
				...this.#publishedIdentity,
				bodyHash: this.#publishedIdentity.bodyHash?.copy(),
			},
			onDisk: this.#fileIsCurrent,
			forceFileCreation: this.#forceFileCreation,
			needsRewrite: this.#rewriteRequired,
			unpublishedRefusedRewrite: this.#unpublishedRefusedRewrite,
			draftOnlySessionCleanupArmed: this.#draftOnlySessionCleanupArmed,
			fallbackRuntimeOnly: this.#fallbackRuntimeOnly,
			taskSiblingCandidate: this.#taskSiblingCandidate,
			// Entries are snapshotted by reference (switch/reload replaces the
			// array wholesale). The header is cloned: moveTo mutates it in place
			// (cwd, additionalDirectories), so a by-reference capture would let
			// a rollback observe the move it is undoing.
			header: structuredClone(this.#header),
			entries: [...this.#entries],
		};
		this.#snapshotResources.set(snapshot, {
			owned: this.#artifactManager,
			adopted: this.#adoptedArtifactManager,
			location: this.#projectLocation,
			ready:
				this.#pendingArtifactCopy?.sessionFile === this.#sessionFile ? this.#pendingArtifactCopy?.done : undefined,
		});
		return snapshot;
	}

	/**
	 * Create an independent manager for the current logical session and branch.
	 * The clone shares the storage backend but owns its entry index and writer, so
	 * callers can finish session-owned work after this manager switches elsewhere.
	 * Set `persist` false when the original session is intentionally being dropped.
	 */
	cloneCurrentSession(options?: { persist?: boolean }): SessionManager {
		const persist = options?.persist ?? this.#persist;
		const clone = new SessionManager(this.#cwd, this.#sessionDir, persist, this.#storage, this.#sessionStorageDirs);
		clone.#suppressBreadcrumb = true;
		clone.restoreState(this.captureState());
		if (options?.persist !== false) clone.#adoptedArtifactManager = this.#adoptedArtifactManager;
		if (persist && this.#pendingArtifactCopy && this.#pendingArtifactCopy.sessionFile === this.#sessionFile) {
			const { sessionFile, done } = this.#pendingArtifactCopy;
			const inherited = { sessionFile, done, hops: new Map<string, ArtifactCopyHop>(), inherited: true };
			clone.#pendingArtifactCopy = inherited;
			void done.then(() => {
				inherited.inherited = false;
				if (clone.#pendingArtifactCopy === inherited && !inherited.hops.size)
					clone.#pendingArtifactCopy = undefined;
			});
		}
		if (!persist) {
			clone.#sessionFile = undefined;
			clone.#expectedDiskSize = null;
			clone.#fileIsCurrent = false;
			clone.#rewriteRequired = false;
			clone.#unpublishedRefusedRewrite = false;
			clone.#forceFileCreation = false;
		}
		return clone;
	}

	restoreState(snapshot: SessionManagerStateSnapshot): void {
		this.#moveWriter.assertWritable();
		this.#diskEpoch++;
		this.#landedRewrite = undefined;
		this.#closeWriterEventually();
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();

		this.#cwd = snapshot.cwd;
		this.#sessionDir = snapshot.sessionDir;
		this.#sessionStorageDirs = snapshot.sessionStorageDirs;
		this.#sessionFile = snapshot.sessionFile;
		this.#expectedDiskSize = snapshot.expectedDiskSize;
		this.#journalGeneration = snapshot.journalGeneration;
		this.#publishedIdentity = snapshot.publishedIdentity && {
			...snapshot.publishedIdentity,
			bodyHash: snapshot.publishedIdentity.bodyHash?.copy(),
		};
		this.#fileIsCurrent = snapshot.onDisk;
		this.#rewriteRequired = snapshot.needsRewrite;
		this.#unpublishedRefusedRewrite = snapshot.unpublishedRefusedRewrite;
		this.#forceFileCreation = snapshot.forceFileCreation;
		this.#draftOnlySessionCleanupArmed = snapshot.draftOnlySessionCleanupArmed;
		this.#fallbackRuntimeOnly = snapshot.fallbackRuntimeOnly;
		// A completed moveTo drops the stash, so a rollback restores it here.
		this.#taskSiblingCandidate = snapshot.taskSiblingCandidate;
		this.#applyEntries(snapshot.header, [...snapshot.entries]);
		this.#additionalDirectories = snapshot.header.additionalDirectories ?? [];
		this.#sessionName = snapshot.sessionName;

		this.#titleSource = snapshot.titleSource;
		this.#titleUpdatedAt = snapshot.titleUpdatedAt;
		this.#hasTitleSlot = snapshot.hasTitleSlot;
		const artifacts = this.#snapshotResources.get(snapshot);
		this.#artifactManager = artifacts?.owned ?? null;
		const sessionDir = artifactsDirectoryFor(snapshot.sessionFile);
		const ready = artifacts?.ready;
		if ((this.#artifactManager || ready) && this.#artifactManager?.sessionDir !== sessionDir) {
			const root = sessionLocalRoot(sessionDir, snapshot.sessionId);
			if (this.#artifactManager)
				this.#artifactManager.adoptContinuation(root, sessionDir, ready ?? Promise.resolve());
			else this.#artifactManager = new ArtifactManager(root, sessionDir, ready);
		}
		this.#adoptedArtifactManager = artifacts?.adopted ?? null;

		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
	}

	/**
	 * Detach the current session's ownership lease without releasing its OS lock, so a
	 * transactional switch (`AgentSession.switchSession`) can hold the outgoing lease until
	 * commit and restore it on rollback with no gap another process could claim. When an outer
	 * switch already detached a live claim for the current session (for example, a nested switch
	 * started from a same-session reload), this switch shares that claim via a handle of its own.
	 * The switch passes the returned handle back to {@link commitSessionClaim} or
	 * {@link restoreSessionClaim}.
	 */
	takeSessionClaim(): SessionClaimHandle | undefined {
		this.#moveWriter.assertWritable();
		let claim = this.#sessionClaim;
		if (claim) {
			this.#sessionClaim = undefined;
			if (!claim.release) {
				SessionManager.#releaseClaimRef(claim);
				claim = undefined;
			}
		}
		if (!claim && !this.#released) {
			for (const active of this.#switchClaims.values()) {
				if (active.sessionId === this.#sessionId && active.release) {
					active.refs++;
					claim = active;
					break;
				}
			}
		}
		if (!claim) return undefined;
		const handle: SessionClaimHandle = { sessionId: claim.sessionId };
		this.#switchClaims.set(handle, claim);
		return handle;
	}

	/**
	 * Finalize a claim {@link takeSessionClaim} detached once its switch commits: releases this
	 * switch's reference when switching to another session (releasing the OS lock once no other
	 * holder remains), or retains the claim across a same-session reload without duplicating its
	 * holder count. On a sealed manager (a dispose ran during the switch) this reference is
	 * released either way: nothing would close it again.
	 */
	commitSessionClaim(previousClaim: SessionClaimHandle | undefined): void {
		if (!previousClaim) return;
		const claim = this.#switchClaims.get(previousClaim);
		if (!claim) return;
		this.#switchClaims.delete(previousClaim);
		if (!this.#released && claim.release && claim.sessionId === this.#sessionId && !this.#sessionClaim?.release) {
			SessionManager.#releaseClaimRef(this.#sessionClaim);
			this.#sessionClaim = claim;
			return;
		}
		SessionManager.#releaseClaimRef(claim);
	}

	/**
	 * Undo a switch's claim change on rollback: releases any claim acquired on the aborted
	 * target and restores the outgoing claim {@link takeSessionClaim} detached. On a sealed
	 * manager (a dispose ran during the switch) the outgoing claim is released, not restored.
	 * `sessionFile` is the file the rollback returns to. Where its header now names another
	 * session (a writer without the lease replaced it while the switch ran), every claim on the
	 * claim's session is given up, with every switch's handle on one, so no later commit attaches
	 * one again: the next write claims anew, the storage refuses the replaced file, and the
	 * session moves to a sibling.
	 */
	restoreSessionClaim(previousClaim: SessionClaimHandle | undefined, sessionFile: string | undefined): void {
		const claim = previousClaim ? this.#switchClaims.get(previousClaim) : undefined;
		if (previousClaim) this.#switchClaims.delete(previousClaim);
		SessionManager.#releaseClaimRef(this.#sessionClaim);
		this.#sessionClaim = undefined;
		if (!claim) return;
		if (this.#released) {
			SessionManager.#releaseClaimRef(claim);
			return;
		}
		// A restored claim lets the next write skip the storage's header check, so read the header
		// once here. A missing file or one with no readable header still counts as this session's,
		// as the storage's own claim counts it.
		const onDisk = sessionFile ? readSessionHeaderIdSync(sessionFile) : undefined;
		if (onDisk !== undefined && onDisk !== claim.sessionId) {
			this.#giveUpSessionClaims(claim.sessionId, claim);
			return;
		}
		this.#sessionClaim = claim;
	}

	/**
	 * Give up every ownership claim this manager holds on `sessionId` at once, `#sessionClaim` when
	 * it is on that session and every switch's handle on it, without closing the writer: for a
	 * session that failed closed and writes no more (`AgentSession.switchSession` when the cwd could
	 * not be changed back), so another process can claim it while this one lives on, also when a
	 * switch started meanwhile holds the claim in its own handle. Claims on other sessions stay. A
	 * later write claims anew.
	 */
	giveUpSessionClaim(sessionId: string): void {
		const claim = this.#sessionClaim?.sessionId === sessionId ? this.#sessionClaim : undefined;
		if (claim) this.#sessionClaim = undefined;
		this.#giveUpSessionClaims(sessionId, claim);
	}

	/**
	 * Give up `claim`, if any, and the claim of every switch's handle on `sessionId`, removing those
	 * handles, so no holder is left and no later commit attaches one again.
	 */
	#giveUpSessionClaims(sessionId: string, claim: OwnedSessionClaim | undefined): void {
		for (const [handle, held] of this.#switchClaims) {
			if (held.sessionId !== sessionId) continue;
			this.#switchClaims.delete(handle);
			SessionManager.#giveUpClaim(held);
		}
		SessionManager.#giveUpClaim(claim);
	}

	/** Drop one reference to `claim`, releasing its OS lease once the last holder settles. */
	static #releaseClaimRef(claim: OwnedSessionClaim | undefined): void {
		if (!claim || claim.refs <= 0) return;
		if (--claim.refs > 0) return;
		claim.release?.();
		claim.release = undefined;
	}

	/**
	 * Release `claim`'s OS lease at once regardless of remaining references: by {@link close}, and
	 * by {@link #giveUpSessionClaims} for a session whose file was replaced or that failed closed.
	 */
	static #giveUpClaim(claim: OwnedSessionClaim | undefined): void {
		if (!claim) return;
		claim.refs = 0;
		claim.release?.();
		claim.release = undefined;
	}

	/**
	 * Undo a {@link moveTo} using a {@link captureState} snapshot: rename the
	 * session and artifacts back into the captured bucket, then restore the
	 * captured metadata (cwd, header, additionalDirectories) and the stashed
	 * sibling candidate the forward move dropped. The captured header is
	 * persisted after relocation so a fresh open of the source session sees the
	 * pre-move metadata, including workspace roots the move filtered out.
	 * Rollbacks must not re-enter forward-move hooks, so this bypasses
	 * AgentSession entirely. If the rename-back itself fails, the
	 * manager stays pointed at the actual moved file (restoring the snapshot
	 * would split the transcript across a recreated source and the stranded
	 * target) and the error names where the session file actually lives.
	 */
	async rollbackMove(snapshot: SessionManagerStateSnapshot): Promise<void> {
		using _writer = this.#moveWriter.enter();
		const resources = this.#snapshotResources.get(snapshot);
		if (resources && resources.location !== this.#projectLocation) {
			const map = (file: string) => resources.location.resolve(file);
			const { header } = snapshot;
			snapshot = {
				...snapshot,
				cwd: map(snapshot.cwd),
				sessionDir: map(snapshot.sessionDir),
				sessionStorageDirs: snapshot.sessionStorageDirs.map(map),
				sessionFile: snapshot.sessionFile && map(snapshot.sessionFile),
				header: {
					...header,
					cwd: map(header.cwd),
					parentSession: header.parentSession && map(header.parentSession),
					additionalDirectories: header.additionalDirectories?.map(map),
				},
			};
			this.#snapshotResources.set(snapshot, { ...resources, location: this.#projectLocation });
		}
		try {
			const targetSessionDir = snapshot.sessionFile ? path.dirname(snapshot.sessionFile) : snapshot.sessionDir;
			await this.moveTo(snapshot.cwd, targetSessionDir);
		} catch (error) {
			const movedFile = this.getSessionFile();
			throw new Error(
				`could not relocate the session back to ${snapshot.sessionDir} (${error instanceof Error ? error.message : String(error)}); the session file remains at ${movedFile}`,
			);
		}
		// The inverse moveTo already rewrote the restored source file and left
		// #expectedDiskSize describing that on-disk body. restoreState resets it
		// to the pre-move snapshot size, so capture the post-relocation size and
		// reapply it — otherwise the final rewrite would compare a stale size and
		// reject an otherwise successful rollback.
		const relocatedDiskSize = this.#expectedDiskSize;
		this.restoreState(snapshot);
		// Persist the captured header so disk and memory agree after a fresh open.
		if (this.#persist && this.#sessionFile) {
			this.#expectedDiskSize = relocatedDiskSize;
			this.#recordJournalBaseline(this.#sessionFile);
			this.#forceFileCreation = true;
			this.#rewriteRequired = true;
			await this.#rewriteAtomically();
		}
	}
	/** Switch to a different session file (resume / branch). */
	async setSessionFile(sessionFile: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		await this.#setSessionFile(sessionFile);
	}

	async #setSessionFile(
		sessionFile: string,
		loadedSession?: SessionLoadResult,
		options?: { throwIfMissing?: boolean; newSession?: NewSessionOptions },
	): Promise<void> {
		this.#persistUnpublishedRefusedRewrite();
		const resolvedSessionFile = path.resolve(sessionFile);
		await this.#drainAndCloseWriter();
		const loaded = loadedSession ?? (await loadSessionFile(resolvedSessionFile, this.#storage));
		const sourceSize =
			loaded.sourceSize !== undefined
				? loaded.sourceSize
				: this.#storage.existsSync(resolvedSessionFile)
					? this.#storage.statSync(resolvedSessionFile).size
					: null;
		const { entries: fileEntries, titleSlot } = loaded;
		const header = fileEntries[0];
		if (loaded.invalidHeader || (header && header.type !== "session")) {
			throw new Error(
				`Cannot resume session "${resolvedSessionFile}": the session header is missing or malformed. The file was not modified.`,
			);
		}

		if (!header && options?.throwIfMissing) {
			throw new Error(
				`Cannot resume session "${resolvedSessionFile}": the session file holds no entries. The file was not modified.`,
			);
		}
		const migrated = header !== undefined && migrateToCurrentVersion(fileEntries);
		if (header) await resolveBlobRefsInEntries(fileEntries, this.#blobs);
		const headerCwd = header?.cwd ? path.resolve(header.cwd) : undefined;
		const changeCwd = headerCwd !== undefined && headerCwd !== path.resolve(this.#cwd);
		const enterable = changeCwd && (await directoryIsEnterable(headerCwd));

		await this.#drainAndCloseWriter();
		this.#persistUnpublishedRefusedRewrite();
		this.#clearDiskError();
		this.#draftOnlySessionCleanupArmed = false;
		SessionManager.#releaseClaimRef(this.#sessionClaim);
		this.#sessionClaim = undefined;
		this.#sessionFile = resolvedSessionFile;
		this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
		if (!header) {
			this.#resetToNewSession(options?.newSession, resolvedSessionFile);
			this.#expectedDiskSize = sourceSize;
			this.#forceFileCreation = true;
			await this.#rewriteAtomically();
			return;
		}
		if (headerCwd && enterable) {
			this.#cwd = headerCwd;
			this.#sessionDir = path.dirname(resolvedSessionFile);
			this.#fallbackRuntimeOnly = false;
			this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
		} else if (changeCwd) {
			// Header cwd not enterable: keep runtime cwd but mark fallback
			// so workspace changes stay runtime-only until the transcript
			// is relocated.
			this.#fallbackRuntimeOnly = true;
		} else {
			this.#fallbackRuntimeOnly = false;
		}

		this.#applyEntries(header, fileEntries.slice(1) as SessionEntry[]);
		this.#publishedIdentity = loaded.sourceIdentity && {
			...loaded.sourceIdentity,
			header: { ...header },
			entryCount: this.#entries.length,
			slot: titleSlot && serializeTitleSlot(titleSlot),
			verifyBeforeWrite: true,
		};
		this.#journalGeneration = this.#storage.sessionGeneration?.(this.#sessionId);
		this.#expectedDiskSize = sourceSize;
		this.#additionalDirectories = header.additionalDirectories ?? [];
		this.#titleUpdatedAt = titleSlot?.updatedAt ?? header.timestamp;
		this.#hasTitleSlot = titleSlot !== undefined;
		this.#fileIsCurrent = true;
		this.#rewriteRequired = migrated || loaded.malformedRecords > 0;
		this.#unpublishedRefusedRewrite = false;
		this.#loadedMalformedRecords = loaded.malformedRecords;
		this.#forceFileCreation = true;
		this.#artifactManager = null;

		if (this.sanitizeLoadedOpenAIResponsesReplayMetadata()) this.#rewriteRequired = true;
		this.#stowColdEntries();
	}

	/**
	 * Start a new session and persist its header before returning, except for a
	 * `drop` (/delete) successor.
	 *
	 * The durable empty boundary prevents a later process on another terminal
	 * from selecting the previous conversation as the most recent session. The
	 * drop path does not need it: the fresh terminal breadcrumb already pins
	 * this terminal to the successor, and if deleting the predecessor failed,
	 * that surviving non-empty transcript is the correct resume target.
	 * Materializing the successor there would only leave a zero-turn stub
	 * behind when the user quits, so it keeps the ordinary lazy gate and writes
	 * once it has content.
	 */
	async newSession(options?: NewSessionOptions): Promise<string | undefined> {
		using _writer = this.#moveWriter.enter();
		this.#persistUnpublishedRefusedRewrite();
		// An automatic fork that kept nothing went back to the start of the conversation it leaves.
		const origin =
			options?.parentSession !== undefined && isAutomaticForkTrigger(options.forkTrigger)
				? await this.resolveBranchOrigin(null)
				: undefined;
		await this.#drainAndCloseWriter();
		this.#persistUnpublishedRefusedRewrite();
		const sessionFile = this.#resetToNewSession(options, undefined, origin);
		if (options?.drop !== true) await this.ensureOnDisk();
		return sessionFile;
	}

	/**
	 * Delete a session file and its artifact directory. ENOENT is treated as success.
	 * The storage purges the session's rows from the process agent dir's history.db;
	 * with a recap journal of its own ({@link setRecapJournalPath}) the session's
	 * recaps are there instead, so the storage purges that journal too, as soon as
	 * the transcript is gone.
	 */
	async dropSession(sessionPath: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		await this.#drainAndCloseWriter(sessionPath);
		await this.#drainArtifactCopies();
		try {
			await this.#storage.deleteSessionWithArtifacts(sessionPath, { recapJournalPath: this.#recapJournalPath });
		} catch (err) {
			if (!isEnoent(err)) {
				if (sessionPath === this.#sessionFile && !this.#storage.existsSync(sessionPath))
					this.#retireDroppedJournal();
				throw err;
			}
		}
		if (sessionPath === this.#sessionFile) this.#retireDroppedJournal();
	}

	#retireDroppedJournal(): void {
		this.#diskEpoch++;
		this.#sessionFile = undefined;
		this.#artifactManager = null;
		this.#expectedDiskSize = null;
		this.#publishedIdentity = undefined;
		this.#forceFileCreation = false;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#unpublishedRefusedRewrite = false;
		this.#clearDiskError();
	}

	/**
	 * Where a rewind, edit or retry of this session keeping the conversation through `leafId` (null: nothing)
	 * branches off: the nearest session up this one's `branchOf` chain whose own turns, not the prefix it
	 * copied, hold `leafId`. Each step up reads that session's header from the session directory; one that
	 * cannot be read ends the walk at its id. Pass the result to {@link createBranchedSession} as `origin`.
	 */
	async resolveBranchOrigin(leafId: string | null): Promise<SessionBranchOrigin> {
		const target = this.#entryPosition(leafId);
		let id = this.#sessionId;
		let header: SessionHeader | undefined = this.#header;
		const seen = new Set<string>([id]);
		for (;;) {
			const up = header && this.#branchesPast(header, leafId, target);
			if (!up || seen.has(up)) break;
			id = up;
			seen.add(id);
			header = await this.#readSessionHeader(id);
		}
		return { forkedAt: leafId, branchOf: id };
	}

	/** Position of `leafId` in this session's entries (-1: none). */
	#entryPosition(leafId: string | null): number {
		return leafId === null ? -1 : this.#entries.findIndex(entry => entry.id === leafId);
	}

	/**
	 * The session `header` branches off when `leafId` (at `target` in this file) lies in the prefix `header`'s
	 * session copied, else undefined. A copied prefix is written first, so an entry at or before a session's
	 * `forkedAt` in file order is its parent's turn; a `forkedAt` this file lacks lies past its prefix.
	 */
	#branchesPast(header: SessionHeader, leafId: string | null, target: number): string | undefined {
		const { forkedAt, branchOf } = header;
		if (!isAutomaticForkTrigger(header.forkTrigger) || !branchOf || forkedAt === undefined) return undefined;
		const end = forkedAt === null ? -1 : this.#entryPosition(forkedAt);
		const copied = leafId === null || (forkedAt !== null && (end < 0 || target <= end));
		return copied ? branchOf : undefined;
	}

	/**
	 * The header of session `id` in this session's directory, read from its file's prefix; undefined if absent.
	 * A session file is named `<time>_<id>.jsonl`, except one a resume by path kept writing (`current.jsonl`):
	 * files with other names are read only when that name misses.
	 */
	async #readSessionHeader(id: string): Promise<SessionHeader | undefined> {
		if (!this.#persist) return undefined;
		const files = this.#storage.listFilesSync(this.#sessionDir, "*.jsonl");
		const named = files.filter(file => parseSessionFileName(file)?.id === id);
		const others = files.filter(file => !parseSessionFileName(file));
		for (const file of [...named, ...others]) {
			try {
				const [prefix] = await this.#storage.readTextSlices(file, SESSION_HEADER_PEEK_BYTES, 0);
				const header = sessionHeaderFromPrefix(Buffer.from(prefix))?.header;
				if (header?.id === id) return header;
			} catch {
				// An unreadable file is not the one.
			}
		}
		return undefined;
	}

	/**
	 * Fork the current session into a new file with the same entries. With `subagentTree`, the spend of the
	 * session's subagent tree, the fork records what the copy already holds as its {@link SessionHeader.forkBaseline}.
	 * @returns the old and new session file paths, or undefined when not persisting.
	 */
	async fork(
		subagentTree?: SubagentTreeSpend,
	): Promise<{ oldSessionFile: string; newSessionFile: string } | undefined> {
		using _writer = this.#moveWriter.enter();
		if (!this.#persist || !this.#sessionFile) return undefined;
		await this.#drainAndCloseWriter();
		if (this.#unpublishedRefusedRewrite) this.#persistUnpublishedRefusedRewrite();
		const oldSessionFile = this.#sessionFile;
		const parentSessionId = this.#sessionId;
		this.#clearDiskError();
		this.#reconcileSessionDirForFallback();
		// The source file holds every entry already: copy its lines rather than serialize the history.
		// Read synchronously so nothing appends to the source between the check and the switch below.
		this.#verbatimEntryLines = this.#currentFileEntryLines(oldSessionFile);

		const timestamp = nowIso();
		this.#sessionId = mintSessionId();
		this.#taskSiblingCandidate = undefined;
		this.#sessionFile = path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
		this.#expectedDiskSize = null;
		this.#header = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: this.#sessionId,
			title: this.#header.title ?? this.#sessionName,
			titleSource: this.#header.titleSource ?? this.#titleSource,
			timestamp,
			cwd: this.#cwd,
			origin: this.#origin,
			additionalDirectories: this.#additionalDirectories.length > 0 ? [...this.#additionalDirectories] : undefined,
			parentSession: parentSessionId,
			forkTrigger: "fork",
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
			taskPromptCacheKey: this.#header.taskPromptCacheKey,
			inheritedThroughEntryId: inheritedPrefixEnd(this.#header.inheritedThroughEntryId, this.#entries),
			forkBaseline: subagentTree && this.#forkBaseline(subagentTree),
		};
		this.#sessionName = this.#header.title;
		this.#titleSource = this.#header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#unpublishedRefusedRewrite = false;
		this.#forceFileCreation = true;
		this.#draftOnlySessionCleanupArmed = false;
		this.#artifactManager = null;
		this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);

		try {
			await this.#rewriteAtomically();
		} finally {
			this.#verbatimEntryLines = undefined;
		}
		return { oldSessionFile, newSessionFile: this.#sessionFile };
	}

	/**
	 * The entry lines of `sessionFile` when it mirrors the journal: current, needing no rewrite,
	 * at the current format version, and still the size this manager last wrote or loaded.
	 */
	#currentFileEntryLines(sessionFile: string): VerbatimEntryLines | undefined {
		const size = this.#expectedDiskSize;
		if (
			customSessionStorage(this.#storage) !== undefined ||
			!this.#fileIsCurrent ||
			this.#rewriteRequired ||
			this.#header.version !== CURRENT_SESSION_VERSION ||
			size === null
		) {
			return undefined;
		}
		const entries = this.#entries;
		const lastEntry = entries.at(-1);
		let copied: { data: Uint8Array; bytes: number } | undefined;
		try {
			const data = fs.readFileSync(sessionFile);
			copied = verbatimEntryBytes(data, size, this.#hasTitleSlot ? 2 : 1, entries.length, lastEntry);
		} catch {
			// Serialize the history instead.
			return undefined;
		}
		if (!copied) return undefined;
		return { ...copied, entries, entryCount: entries.length, lastEntry, revision: this.#bodyRevision };
	}

	#assertMoveSourceCurrent(file: string): void {
		const baseline = this.#publishedIdentity;
		if (!baseline || this.#expectedDiskSize === null) return;
		const current = this.#journalIdentity(file);
		if (!current) return;
		if (current.ino === baseline.ino && current.dev === baseline.dev && current.size === this.#expectedDiskSize) {
			if (!baseline.verifyBeforeWrite && current.mtimeNs === baseline.mtimeNs && !this.#claimRebound()) return;
			if (this.#matchesRetainedJournal(file)) {
				baseline.verifyBeforeWrite = true;
				baseline.mtimeNs = current.mtimeNs;
				this.#journalGeneration = this.#storage.sessionGeneration?.(this.#sessionId);
				return;
			}
		}
		throw new SessionMoveRefusedError(`Cannot move session "${file}": the journal changed. Nothing was moved.`);
	}

	/** Move the session to a new working directory. */
	async moveTo(newCwd: string, targetSessionDir?: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		const resolvedCwd = path.resolve(newCwd);
		const resolvedTargetDir = targetSessionDir ? path.resolve(targetSessionDir) : undefined;
		const managedRoot = resolveManagedSessionRoot(this.#sessionDir, this.#cwd);
		const nextSessionDir =
			resolvedTargetDir ??
			(managedRoot
				? computeDefaultSessionDir(resolvedCwd, this.#storage, managedRoot)
				: computeDefaultSessionDir(resolvedCwd, this.#storage));
		const expectedSessionFile = this.#sessionFile
			? path.join(nextSessionDir, path.basename(this.#sessionFile))
			: undefined;
		if (
			resolvedCwd === path.resolve(this.#cwd) &&
			!this.#fallbackRuntimeOnly &&
			(!resolvedTargetDir || resolvedTargetDir === path.resolve(this.#sessionDir)) &&
			(!expectedSessionFile || path.resolve(this.#sessionFile!) === path.resolve(expectedSessionFile))
		) {
			if (resolvedTargetDir) this.#rememberSessionStorageDir(resolvedTargetDir);
			return;
		}

		// A move writes both paths: it must neither move a session another live
		// omp process writes nor replace a destination one writes. Checked before
		// relocation starts (appends still go to the source) and before any
		// directory is created, so a refusal touches nothing.
		let destination: { id: string; release: () => void } | undefined;
		// Hold the lease of the session in the destination file until the move
		// settles, so its owner cannot start writing mid-move. Our own id must
		// only be reclaimed against the source, even if both files carry it.
		const claimDestination = async (file: string): Promise<void> => {
			const id = await readSessionHeaderId(file);
			if (id === undefined || id === this.#sessionId || id === destination?.id) return;
			const release = this.#storage.claimSession?.(id, file);
			if (release === null) {
				throw new SessionMoveRefusedError(
					`Cannot move session to "${file}": another live omp process writes the session there. Nothing was moved.`,
				);
			}
			destination?.release();
			destination = release ? { id, release } : undefined;
		};
		// The file at the source path must still be this session: if another
		// session replaced it, moving it would carry that session away from its
		// writer, whose lease our id never covered.
		const assertSourceIsOurs = async (file: string): Promise<void> => {
			const id = await readSessionHeaderId(file);
			if (id !== undefined && id !== this.#sessionId) {
				throw new SessionMoveRefusedError(
					`Cannot move session "${file}": the file now holds a different session. Nothing was moved.`,
				);
			}
		};
		const assertMoveOwnershipHeld = (oldSessionFile: string, newSessionFile: string): void => {
			if (!this.#storage.claimSession) return;
			if (this.#storage.hasSessionClaim?.(this.#sessionId, oldSessionFile) === false) {
				throw new SessionMoveRefusedError(
					`Cannot move session "${oldSessionFile}": ownership was lost. Nothing was moved.`,
				);
			}
			this.#assertMoveSourceCurrent(oldSessionFile);
			if (
				destination &&
				destination.id !== this.#sessionId &&
				this.#storage.hasSessionClaim?.(destination.id, newSessionFile) === false
			) {
				throw new SessionMoveRefusedError(
					`Cannot move session to "${newSessionFile}": ownership of the destination was lost. Nothing was moved.`,
				);
			}
		};
		if (this.#persist && this.#sessionFile && this.#storage.claimSession) {
			// Every persisted move rewrites the journal (at least its header cwd),
			// even when the path stays the same.
			await assertSourceIsOurs(this.#sessionFile);
			this.#claimSession();
			if (this.#sessionClaim?.release === undefined) {
				throw new SessionMoveRefusedError(
					`Cannot move session "${this.#sessionFile}": another live omp process writes it. Nothing was moved.`,
				);
			}
			if (this.#storage.isSessionClaimLost?.(this.#sessionId) || this.#claimRebound()) {
				this.#assertMoveSourceCurrent(this.#sessionFile);
			}
			if (expectedSessionFile && path.resolve(this.#sessionFile) !== path.resolve(expectedSessionFile)) {
				await claimDestination(expectedSessionFile);
			}
		}

		const priorOwnerInfo = this.#storage.localSessionOwnerInfo?.(this.#sessionId);
		try {
			this.#updateOwner(
				expectedSessionFile,
				resolvedCwd,
				this.#additionalDirectories.filter(dir => dir !== resolvedCwd),
			);
		} catch (error) {
			destination?.release();
			throw error;
		}

		let sessionFileExisted = false;
		// Track source+dest for concurrent completed appends during relocation
		// (see `#sessionFileRelocating`). Existence of either path decides the
		// live write target — not a `#diskEpoch` bump, which would cancel any
		// disk task already queued at the current epoch (e.g. a header-only
		// `ensureOnDisk()` materializing rewrite) before the drain below runs it.
		if (this.#persist && this.#sessionFile) {
			const source = this.#sessionFile;
			const dest = path.join(nextSessionDir, path.basename(source));
			let sourceIdentity: { ino: bigint; dev: bigint } | undefined;
			try {
				const stat = fs.statSync(source, { bigint: true });
				sourceIdentity = { ino: stat.ino, dev: stat.dev };
			} catch {
				// No journal yet (draft): existence decides, as before.
			}
			this.#sessionFileRelocating = { source, dest, sourceIdentity };
		}

		try {
			if (this.#persist && this.#sessionFile) {
				this.#storage.ensureDirSync(nextSessionDir);
				await this.#drainAndCloseWriter();
				await this.#drainArtifactCopies();
				this.#clearDiskError();

				const oldSessionFile = this.#sessionFile;
				const newSessionFile = path.join(nextSessionDir, path.basename(oldSessionFile));
				// Ownership is rechecked after the drain for every persisted move,
				// before artifacts or manager state mutate; the rename below
				// rechecks again immediately before it runs.
				assertMoveOwnershipHeld(oldSessionFile, newSessionFile);
				const oldArtifactsDir = artifactsDirectoryFor(oldSessionFile);
				const newArtifactsDir = artifactsDirectoryFor(newSessionFile);
				const sessionPathChanged = path.resolve(oldSessionFile) !== path.resolve(newSessionFile);
				const artifactPathChanged =
					oldArtifactsDir !== null &&
					newArtifactsDir !== null &&
					path.resolve(oldArtifactsDir) !== path.resolve(newArtifactsDir);
				sessionFileExisted = this.#storage.existsSync(oldSessionFile);
				let sessionMoved = false;
				let artifactsRenamed = false;

				try {
					if (sessionFileExisted && sessionPathChanged) {
						// The drain awaited: re-check that both paths still hold the
						// sessions we checked.
						await assertSourceIsOurs(oldSessionFile);
						await claimDestination(newSessionFile);
						assertMoveOwnershipHeld(oldSessionFile, newSessionFile);
						try {
							await fs.promises.rename(oldSessionFile, newSessionFile);
						} catch (error) {
							if (!isFsError(error) || error.code !== "EXDEV") throw error;
							assertMoveOwnershipHeld(oldSessionFile, newSessionFile);
							await moveFileAcrossDevices(
								oldSessionFile,
								newSessionFile,
								() => {
									if (this.#relocationOwnershipLost()) return false;
									this.#assertMoveSourceCurrent(oldSessionFile);
									if (!this.#matchesRetainedJournal(oldSessionFile))
										throw new SessionMoveRefusedError("The journal changed during the move");
									return true;
								},
								() => {
									if (this.#sessionFileRelocating) this.#sessionFileRelocating.moved = true;
								},
							);
						}
						sessionMoved = true;
					}
					if (sessionMoved && this.#sessionFileRelocating) this.#sessionFileRelocating.moved = true;

					if (artifactPathChanged) {
						let artifactStat: fs.Stats | null = null;
						try {
							artifactStat = await fs.promises.stat(oldArtifactsDir);
						} catch (err) {
							if (!isEnoent(err)) throw err;
						}
						if (artifactStat?.isDirectory()) {
							// Only a whole-directory rename can be undone by renaming back;
							// a merge leaves the rollback below to the session file alone.
							artifactsRenamed =
								(await relocateArtifactsDirectory(oldArtifactsDir, newArtifactsDir)) === "renamed";
						}
					}
				} catch (err) {
					if (artifactsRenamed && oldArtifactsDir && newArtifactsDir) {
						try {
							await fs.promises.rename(newArtifactsDir, oldArtifactsDir);
						} catch (rollbackErr) {
							throw new Error(
								`Failed to move artifacts and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
							);
						}
					}

					if (sessionMoved) {
						const canRestore = () =>
							!this.#relocationOwnershipLost() && this.#matchesRetainedJournal(newSessionFile);
						try {
							if (!canRestore()) throw new SessionMoveRefusedError("The moved journal changed before rollback");
							await moveFileAcrossDevices(newSessionFile, oldSessionFile, canRestore, () => {
								if (this.#sessionFileRelocating) this.#sessionFileRelocating.moved = false;
								this.#recordJournalBaseline(oldSessionFile);
							});
						} catch (rollbackErr) {
							if (canRestore()) {
								this.#sessionFile = newSessionFile;
								this.#sessionDir = nextSessionDir;
								this.#recordJournalBaseline(newSessionFile);
								this.#rememberBreadcrumb(this.#cwd, newSessionFile);
								this.#notifyLocationListeners();
							} else {
								this.#sessionFileRelocating = null;
								this.#rewriteSynchronously("replaced");
								if (this.#diskFailure) throw this.#diskFailure;
							}
							throw new Error(
								`Cannot restore the original journal: ${toError(rollbackErr).message}; the session file remains at ${this.#sessionFile}`,
								{ cause: err },
							);
						}
					}

					throw err;
				}

				if (sessionFileExisted && sessionPathChanged) {
					this.#header.previousSessionFiles = [
						...new Set([...(this.#header.previousSessionFiles ?? []), path.resolve(oldSessionFile)]),
					];
				}

				this.#sessionFile = newSessionFile;
				// The freshness expectation must describe the NEW path. A successful
				// rename carried this manager's tracked bytes to `newSessionFile`, so
				// #expectedDiskSize still applies; without a rename the destination
				// holds no bytes this manager wrote, so a recreate-from-memory must
				// publish against an absent file rather than a stale size.
				if (sessionPathChanged && !sessionMoved) this.#expectedDiskSize = null;
				if (sessionMoved) this.#recordJournalBaseline(newSessionFile);
				this.#artifactManager = null;
				// Path is repointed; hot-path appends may use `#sessionFile` again.
				this.#sessionFileRelocating = null;
			}

			this.#cwd = resolvedCwd;
			this.#sessionDir = nextSessionDir;
			this.#rememberSessionStorageDir(nextSessionDir);
			this.#header.cwd = resolvedCwd;
			// The stash is scoped to the conversation's pre-move state: a completed
			// move must not let a later opted-in request promote it. Refusals and
			// the internal rollback rethrow above, and the no-op early return never
			// relocates, so all three keep it; a caller undoing this completed move
			// through rollbackMove() re-derives it from the captureState() snapshot.
			this.clearTaskSiblingCandidate();
			// Clear only after the rename has landed. If the move threw,
			// keep the flag so the next relocation retries.
			this.#fallbackRuntimeOnly = false;
			if (this.#additionalDirectories.length === 0) {
				this.#header.additionalDirectories = undefined;
			} else {
				// Re-filter additional roots: the new cwd may have been an
				// additional root, or it may now contain one.
				this.#additionalDirectories = this.#additionalDirectories.filter(d => d !== resolvedCwd);
				this.#header.additionalDirectories =
					this.#additionalDirectories.length > 0 ? this.#additionalDirectories : undefined;
			}

			// Rewrite at the new location when the file already existed (update cwd) or
			// there is in-memory output worth materializing; otherwise stay lazy.
			const hasAssistant = this.#historyContainsAssistantMessage();
			if (this.#persist && this.#sessionFile && (sessionFileExisted || hasAssistant)) {
				this.#forceFileCreation = true;
				await this.#rewriteAtomically();
			}

			if (this.#sessionFile) this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		} catch (error) {
			try {
				this.#updateOwner(this.#sessionFile, this.#cwd, this.#additionalDirectories);
			} catch (restoreError) {
				// Proven ownership loss needs no broker restore (it would refuse
				// too), but local owner metadata must point back at the source so
				// the next append can recover it instead of forking forever.
				if (restoreError instanceof SessionMoveRefusedError) {
					if (priorOwnerInfo) this.#storage.restoreSessionOwnerInfo?.(priorOwnerInfo);
					else if (this.#sessionFile)
						this.#storage.restoreSessionOwnerInfo?.({ id: this.#sessionId, file: this.#sessionFile });
					throw error;
				}
				this.#moveWriter.failClosed();
				throw new AggregateError([error, restoreError], "Cannot restore the journal owner's location");
			}
			throw error;
		} finally {
			this.#sessionFileRelocating = null;
			// The destination is ours or untouched now.
			destination?.release();
		}
		this.#notifyLocationListeners();
	}

	/**
	 * Delete the session file on `close()` when it still holds only startup
	 * metadata. The close-time check re-reads the file under its lock, so a
	 * session that gained conversation or extension state stays.
	 */
	dropOnCloseIfEmpty(): void {
		if (this.#persist && this.#sessionFile) this.#draftOnlySessionCleanupArmed = true;
	}

	/**
	 * Force the session onto disk even with no assistant message yet (ACP
	 * session/new must create a discoverable file immediately).
	 */
	async ensureOnDisk(): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (!this.#persist || !this.#sessionFile) return;
		this.#forceFileCreation = true;
		if (this.#fileIsCurrent && !this.#rewriteRequired) return;
		await this.#rewriteAtomically();
	}

	/** Persist this session's transcript as a newly identified OMP session. */
	async persistCopy(
		options?: { sessionDir?: string; suppressBreadcrumb?: boolean },
		storage: SessionStorage = new FileSessionStorage(),
	): Promise<SessionManager> {
		using _writer = this.#moveWriter.enter();
		const sessionDir = options?.sessionDir ?? SessionManager.getDefaultSessionDir(this.#cwd, undefined, storage);
		const manager = new SessionManager(this.#cwd, sessionDir, true, storage, this.#sessionStorageDirs);
		manager.#rememberSessionStorageDir(manager.#sessionDir);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		manager.#resetToNewSession({ taskPromptCacheKey: this.#header.taskPromptCacheKey });
		manager.#sessionName = this.#sessionName;
		manager.#titleSource = this.#titleSource;
		manager.#titleUpdatedAt = this.#titleUpdatedAt;
		manager.#header.title = this.#sessionName;
		manager.#header.titleSource = this.#titleSource;
		manager.#additionalDirectories = [...this.#additionalDirectories];
		manager.#header.additionalDirectories =
			manager.#additionalDirectories.length > 0 ? [...manager.#additionalDirectories] : undefined;
		manager.#header.inheritedThroughEntryId = inheritedPrefixEnd(this.#header.inheritedThroughEntryId, this.#entries);
		manager.#entries = readColdTransiently(() => structuredClone(this.#entries));
		manager.#index.rebuild(manager.#entries);
		manager.#forceFileCreation = true;
		await manager.#rewriteAtomically();
		return manager;
	}

	/**
	 * Stage a synchronous group of entry appends and publish the resulting full
	 * journal with one atomic replace. A failed publish removes only the staged
	 * entries, preserves/reparents entries appended concurrently, restores the
	 * prior durable file view, and clears the failed writer latch for retry.
	 *
	 * The callback MUST be synchronous.
	 */
	appendEntriesAtomically<T>(append: () => T): Promise<T> {
		return this.#withAtomicPersistenceLock(() => this.#appendEntriesAtomicallyLocked(append));
	}

	/** Append a shake as one durable record; a failed write leaves the previous model context in effect. */
	appendShakeDelta(delta: ShakeDelta, assertCurrent?: () => void): Promise<string> {
		return this.#withAtomicPersistenceLock(() =>
			this.#appendEntriesAtomicallyLocked(() => this.appendCustomEntry(SHAKE_DELTA_TYPE, delta), {
				appendOnly: true,
				assertCurrent,
			}),
		);
	}

	async #appendEntriesAtomicallyLocked<T>(
		append: () => T,
		options?: { appendOnly: true; assertCurrent?: () => void },
	): Promise<T> {
		if (!this.#persist || !this.#sessionFile) {
			options?.assertCurrent?.();
			return append();
		}
		if (this.#atomicEntryBatch) throw new Error("Atomic persistence lock ownership was violated.");
		try {
			await this.ensureOnDisk();
			await this.flush();
		} catch (error) {
			const operationError = toError(error);
			await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			this.#notifyDurableEntries();
			throw error;
		}

		options?.assertCurrent?.();
		const file = this.#sessionFile;
		const appendStart = this.#expectedDiskSize;
		const batch: AtomicEntryBatch = {
			appendOnly: options?.appendOnly === true,
			collecting: true,
			entryIds: new Set(),
			deferredNotifications: [],
			preBatchLeafId: this.#index.leafId(),
			externalLeafChanged: false,
			externalLeafId: null,
		};
		this.#atomicEntryBatch = batch;
		let result!: T;
		try {
			try {
				result = append();
			} finally {
				batch.collecting = false;
			}
			if (batch.appendOnly) await this.flush();
			else await this.#rewriteAtomically();
			if (!this.#fileIsCurrent || this.#rewriteRequired) {
				throw new Error("Atomic session batch was superseded before commit.");
			}
			this.#atomicEntryBatch = undefined;
			this.#notifyDurableEntries(batch.deferredNotifications);
			return result;
		} catch (error) {
			batch.collecting = false;
			const operationError = toError(error);
			const uncertain = batch.appendOnly && file === this.#sessionFile && appendStart !== null;
			batch.appendOnly = false;
			const submitted = uncertain ? batch.deferredNotifications.slice() : undefined;
			this.#rollbackAtomicEntryBatch(batch);
			try {
				// An append can land before its acknowledgement fails. If the extra bytes belong
				// to this batch, repair this file rather than treating our own tail as a foreign edit.
				if (submitted && appendStart !== null && this.#storage.existsSync(file)) {
					const size = this.#storage.statSync(file).size;
					if (size > (this.#expectedDiskSize ?? appendStart)) {
						const attempted = submitted.map(entry => this.#lineFor(entry)).join("");
						const length = size - appendStart;
						if (length > 0 && length <= Buffer.byteLength(attempted)) {
							const [, tail] = await this.#storage.readTextSlices(file, 0, length);
							if (Buffer.byteLength(tail) === length && attempted.startsWith(tail))
								this.#expectedDiskSize = size;
						}
					}
				}
				await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			} catch (repairError) {
				const retainedNotifications = batch.deferredNotifications.filter(entry => !batch.entryIds.has(entry.id));
				this.#pendingDurabilityNotifications.push(...retainedNotifications);
				this.#atomicEntryBatch = undefined;
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				if (repairError instanceof SessionPersistenceIndeterminateError) throw repairError;
				throw this.#latchIndeterminate(operationError, [toError(repairError)]);
			}
			const retainedNotifications = batch.deferredNotifications.filter(entry => !batch.entryIds.has(entry.id));
			this.#atomicEntryBatch = undefined;
			this.#notifyDurableEntries(retainedNotifications);
			throw error;
		}
	}

	/**
	 * Replace an uncertain append tail with the authoritative in-memory journal.
	 * Callers must only use this for monotonic recovery where every retained
	 * entry remains intended (for example, an explicit terminal tombstone).
	 */
	recoverPersistenceFromCurrentState(): Promise<void> {
		return this.#withAtomicPersistenceLock(async () => {
			if (!this.#persist || !this.#sessionFile) return;
			if (this.#atomicEntryBatch) throw new Error("Atomic persistence lock ownership was violated.");
			const operationError =
				this.#diskFailure ?? new Error("Authoritative session persistence recovery was requested.");
			await this.#authoritativelyRewriteCurrentStateLocked(operationError);
			this.#notifyDurableEntries();
		});
	}

	/**
	 * Persist an ownership-refused rewrite synchronously, or throw the latched
	 * persistence error. Session switches and flush must not succeed while
	 * revised entries exist only in memory: the switch would discard them.
	 */
	#persistUnpublishedRefusedRewrite(): void {
		if (!this.#unpublishedRefusedRewrite || !this.#sessionFile) {
			if (this.#diskFailure && !this.#storage.defersSyncPublish) throw this.#diskFailure;
			return;
		}
		if (!this.#released) {
			this.#fileIsCurrent = false;
			this.#rewriteSynchronously();
			if (!this.#unpublishedRefusedRewrite) return;
		}
		throw this.#noteDiskFailure(new Error("Session rewrite was refused and revised entries were not saved."));
	}

	/** Flush pending writes. Call before switching sessions or on shutdown. */
	async flush(): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		this.#persistUnpublishedRefusedRewrite();
		try {
			await this.#scheduleDiskWork(async () => {
				if (this.#writer?.isOpen()) await this.#writer.flush();
			});
		} finally {
			await this.#scheduleDiskWork(() => this.#storage.drain(), { ignorePriorError: true });
		}
		do {
			this.#persistUnpublishedRefusedRewrite();
			await this.#drainArtifactCopies();
		} while (this.#unpublishedRefusedRewrite || this.#pendingArtifactCopy);
		if (this.#diskFailure) throw this.#diskFailure;
	}

	/**
	 * Synchronously makes the current append-only session durable. Avoid rewriting
	 * an already-current file: large restored sessions can contain GiB of compacted
	 * history, and Ctrl+C must not rebuild the whole JSONL string just to flush.
	 *
	 * On a store that defers its publishes (`defersSyncPublish`) nothing is
	 * durable when this returns: its writer has no `flushSync`, and a rewrite only
	 * queues. There it reports the failures known so far. Queued appends, and
	 * entries that wait for a fenced rewrite to land (`#appendToCurrentSessionFile`),
	 * reach the store while the process runs on; {@link flush} and {@link close}
	 * wait for them.
	 */
	flushSync(): void {
		this.#moveWriter.assertWritable();
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#atomicEntryBatch) throw new Error("Cannot synchronously flush during an atomic session batch.");
		if (this.#diskFailure) throw this.#diskFailure;
		if (this.#fileIsCurrent && !this.#rewriteRequired) {
			this.#writer?.flushSync?.();
			const writerError = this.#writer?.getError();
			if (writerError) throw writerError;
		} else if (this.#rewriteRequired || this.#expectedDiskSize !== null || this.#forceFileCreation) {
			this.#rewriteSynchronously();
		}
		this.#drainArtifactCopiesSync();
		if (this.#diskFailure) throw this.#diskFailure;
	}

	#canCollectDraft(sessionFile: string): boolean {
		const id = this.#sessionId;
		const held = this.#storage.hasSessionClaim?.(id, sessionFile);
		if (held === false && this.#storage.isSessionClaimLost?.(id)) return false;
		if (held && (!this.#sessionClaim?.release || this.#storage.isSessionClaimShared?.(id))) return false;
		if (this.#released) return !this.#storage.isSessionOwnedElsewhere?.(sessionFile);
		return !this.#rewriteContinuationReason();
	}

	/**
	 * Drop only session files that this manager saw materialized for a draft and
	 * that still contain no durable conversation or extension state, or that
	 * dropOnCloseIfEmpty() marked (ACP session/close). Other explicit
	 * ensureOnDisk() records (an ACP session/new until its session/close,
	 * handoff) stay resumable.
	 */
	async #dropIfEmptyAndNoDraft(): Promise<void> {
		if (!this.#draftOnlySessionCleanupArmed) return;
		const sessionFile = this.#sessionFile;
		if (!sessionFile || !this.#storage.existsSync(sessionFile)) {
			this.#draftOnlySessionCleanupArmed = false;
			return;
		}
		const draftPath = this.#draftPath();
		if (draftPath && this.#storage.existsSync(draftPath)) return;
		if (!this.#entries.every(isDraftOnlyMetadataEntry)) {
			await this.#clearDraftOnlySessionMarker();
			this.#draftOnlySessionCleanupArmed = false;
			return;
		}
		// Another process can consume the draft and append a real conversation
		// while this manager still has a draft-only in-memory view. Backends that
		// cannot make the final content check and deletion one atomic operation
		// must skip this opportunistic cleanup rather than risk data loss.
		if (!this.#storage.deleteSessionWithArtifactsIf) return;
		try {
			const artifactsDir = this.getArtifactsDir();
			const deleted = await this.#storage.deleteSessionWithArtifactsIf(sessionFile, content => {
				if (!this.#canCollectDraft(sessionFile)) return false;
				if (draftPath && this.#storage.existsSync(draftPath)) return false;
				// An `/annotate` draft is work in progress the session must keep.
				if (artifactsDir && hasAnnotationDraftsSync(artifactsDir, this.#header.id)) return false;
				const onDisk = parseSessionContent(content);
				const header = onDisk.entries[0];
				return (
					header?.type === "session" &&
					header.id === this.#header.id &&
					!onDisk.invalidHeader &&
					onDisk.malformedRecords === 0 &&
					(onDisk.entries.slice(1) as SessionEntry[]).every(isDraftOnlyMetadataEntry)
				);
			});
			this.#draftOnlySessionCleanupArmed = false;
			if (!deleted) return;
			this.#fileIsCurrent = false;
			this.#forceFileCreation = false;
			this.#hasTitleSlot = false;
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to drop empty session on close", { sessionFile, error: String(err) });
			}
		}
	}

	/** Flush, then close the append writer. */
	async close(): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (!this.#persist) return;
		try {
			// A prior `flushSync` can self-conflict with this manager's own
			// unconfirmed deferred publish; drain despite the latch so that
			// publish can still confirm before we give up on the transcript.
			await this.#scheduleDiskWork(
				async () => {
					const hadWriter = this.#writer !== undefined;
					await this.#closeWriterHandle();
					if (hadWriter || (this.#sessionFile && this.#storage.existsSync(this.#sessionFile)))
						this.#fileIsCurrent = true;
				},
				{ ignorePriorError: true },
			);
			// An ownership-refused rewrite left revised entries only in memory:
			// persist them (as a lease-lost continuation) before close succeeds.
			if (this.#unpublishedRefusedRewrite && this.#sessionFile) {
				if (this.#released) {
					// Sealed: the ordinary synchronous rewrite is a no-op, so surface
					// the loss through the disk-failure latch instead of resolving
					// close with the revised entries only in memory.
					this.#noteDiskFailure(new Error("Session rewrite was refused and revised entries were not saved."));
				} else {
					this.#fileIsCurrent = false;
					this.#rewriteSynchronously();
					if (this.#unpublishedRefusedRewrite && this.#rewriteRequired) {
						this.#noteDiskFailure(new Error("Session rewrite was refused and revised entries were not saved."));
					}
				}
			}
			await this.#drainArtifactCopies();
			await this.#dropIfEmptyAndNoDraft();
			// Wait for any queued backing writes (IndexedSessionStorage per-path
			// tail) to become durable so a graceful shutdown does not exit while
			// a fire-and-forget publish is still on the wire.
			await this.#scheduleDiskWork(
				async () => {
					await this.#storage.drain();
				},
				{ ignorePriorError: true },
			);
			if (
				(this.#diskFailure || this.#sealSupersededWaitingEntries) &&
				this.#sessionFile &&
				this.#storage.defersSyncPublish &&
				!this.#entriesReleased &&
				this.#shouldHaveSessionFile()
			) {
				// Deferred-publish only: a synchronous backend's drain() is a
				// no-op, so any failure there is a genuine external conflict or a
				// permanent write failure, not a self-race this retry can catch
				// up on. seal() disabled the ordinary mid-life repair path, so
				// close() issues the terminal write directly instead, also for
				// entries that waited on a rewrite the seal superseded.
				const operationError =
					this.#diskFailure ?? new Error("Session entries recorded during a superseded rewrite were not saved.");
				this.#sealSupersededWaitingEntries = false;
				const sessionFile = this.#sessionFile;
				await this.#scheduleDiskWork(
					async () => {
						await this.#publishAuthoritativeBody(sessionFile, operationError);
						this.#clearDiskError();
					},
					{ ignorePriorError: true },
				).catch(() => undefined);
			}
			let tail: Promise<void>;
			do {
				tail = this.#diskTail;
				await tail;
				this.#persistUnpublishedRefusedRewrite();
				await this.#drainArtifactCopies();
			} while (tail !== this.#diskTail || this.#unpublishedRefusedRewrite || this.#pendingArtifactCopy);
			if (this.#diskFailure) throw this.#diskFailure;
		} finally {
			// Ownership is released only after queued work has drained: releasing
			// first would let a queued title write reclaim the session lease
			// during shutdown and leak it past close. A later write reclaims it.
			SessionManager.#giveUpClaim(this.#sessionClaim);
			this.#sessionClaim = undefined;
			this.#journalGeneration = undefined;
			for (const claim of this.#switchClaims.values()) SessionManager.#giveUpClaim(claim);
			this.#switchClaims.clear();
		}
	}

	/**
	 * Raise the terminal write barrier ahead of the final {@link close}. Once
	 * sealed:
	 * - every later append, title change, and rewrite is a dropped no-op —
	 *   including work an event handler tries to enqueue while dispose is
	 *   awaiting `close()` on the disk tail;
	 * - the disk epoch is bumped, so queued-but-unexecuted tail work is
	 *   superseded and an ALREADY-RUNNING fenced/repair rewrite (awaiting the
	 *   tail, drain, writer close, or the atomic stage) fails its commit guard
	 *   at the rename fence instead of publishing over a revived file.
	 * The final `close()` itself is scheduled after the bump and still runs;
	 * pre-seal hot-path appends are already in the page cache. Idempotent;
	 * terminal.
	 */
	seal(): void {
		if (this.#released) return;
		this.#released = true;
		this.#diskEpoch++;
	}

	/**
	 * Terminal release: drop the in-memory transcript and complete the
	 * {@link seal}. The entry journal and its index mirror the agent's message
	 * array (tool results, file contents, base64 frame images); on a disposed
	 * session — e.g. a parked subagent still referenced by the lifecycle
	 * adoption record — they would otherwise stay pinned for the process
	 * lifetime.
	 *
	 * Closes the append writer; with the seal up, nothing can reopen it. A
	 * revival may reopen the same JSONL through a NEW manager the moment
	 * dispose returns; a late event handler resuming on THIS manager must
	 * never race that writer — and a post-release rewrite would persist the
	 * now-empty entry list, truncating the transcript. Reads after this point
	 * reopen from disk (revival, `history://`). Only call from session
	 * dispose, after the final `close()`; idempotent.
	 */
	releaseRetainedEntries(): void {
		this.seal();
		this.#entries = [];
		this.#index.clear();
		this.#cold = undefined;
		this.#unsavedWaitingEntry = undefined;
		this.#landedRewrite = undefined;
		this.#closeWriterEventually();
		this.#entriesReleased = true;
	}

	getCwd(): string {
		return this.#cwd;
	}

	/** Recorded cwd from the session header (original project), may differ from runtime {@link getCwd} when fallback retained launch cwd. */
	getRecordedCwd(): string | undefined {
		return this.#header?.cwd;
	}

	setCwdWithoutRelocation(newCwd: string): void {
		this.#moveWriter.assertWritable();
		const resolvedCwd = path.resolve(newCwd);
		if (resolvedCwd === path.resolve(this.#cwd)) {
			this.#fallbackRuntimeOnly = true;
			return;
		}
		this.#updateOwner(this.#sessionFile, resolvedCwd, this.#additionalDirectories);
		this.#cwd = resolvedCwd;
		this.#fallbackRuntimeOnly = true;
		if (this.#sessionFile) {
			this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		}
		this.#notifyLocationListeners();
	}
	adoptRecordedCwd(): void {
		this.#moveWriter.assertWritable();
		const recordedCwd = this.#header.cwd;
		if (!recordedCwd) return;
		this.#updateOwner(this.#sessionFile, path.resolve(recordedCwd), this.#additionalDirectories);
		this.#cwd = path.resolve(recordedCwd);
		if (this.#sessionFile) this.#sessionDir = path.dirname(this.#sessionFile);
		this.#fallbackRuntimeOnly = false;
		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
		this.#notifyLocationListeners();
	}

	/**
	 * Re-anchor the session bucket to the runtime cwd after a fallback.
	 * The fallback flag keeps the transcript at its recorded path (stale
	 * bucket) while runtime cwd is the launch dir; only a true relocation
	 * should recompute sessionDir. Workspace-dir mutations must not clear
	 * it early.
	 */
	#reconcileSessionDirForFallback(): void {
		if (this.#fallbackRuntimeOnly) {
			this.#sessionDir = computeDefaultSessionDir(this.#cwd, this.#storage);
			this.#fallbackRuntimeOnly = false;
		}
	}

	/** Additional workspace directories beyond cwd (multi-root), absolute and normalized. */
	getAdditionalDirectories(): string[] {
		return [...this.#additionalDirectories];
	}

	/**
	 * Persist a workspace-directory change to the session header. Respects the
	 * lazy-persistence gate: a session with no durable output yet keeps the
	 * change in memory (the header lands with the first real write), so seeding
	 * roots at launch never materializes an empty resumable session file.
	 */
	async #persistWorkspaceDirectoriesChange(): Promise<void> {
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
	}

	/**
	 * Add a workspace directory. Normalizes (relative to cwd), dedupes, rejects
	 * the cwd itself, persists to the session header, and triggers an atomic
	 * rewrite so the change survives a crash. Returns the resolved absolute
	 * path or `null` when the directory was already present (no-op).
	 */
	async addWorkspaceDirectory(directory: string): Promise<string | null> {
		using _writer = this.#moveWriter.enter();
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		if (resolved === path.resolve(this.#cwd)) {
			throw new Error("The current working directory is already the primary workspace root.");
		}
		if (this.#additionalDirectories.includes(resolved)) return null;
		const next = [...this.#additionalDirectories, resolved];
		this.#updateOwner(this.#sessionFile, this.#cwd, next);
		this.#additionalDirectories = next;
		// In fallback the transcript is still in the stale bucket; keep
		// workspace edits runtime-only until relocation.
		if (this.#fallbackRuntimeOnly) {
			return resolved;
		}
		this.#header.additionalDirectories = this.#additionalDirectories;
		await this.#persistWorkspaceDirectoriesChange();
		return resolved;
	}

	/**
	 * Remove a workspace directory by absolute or cwd-relative path. Persists
	 * the trimmed header. Returns the resolved path that was removed, or
	 * `null` when the directory was not an additional root (no-op).
	 */
	async removeWorkspaceDirectory(directory: string): Promise<string | null> {
		using _writer = this.#moveWriter.enter();
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		const idx = this.#additionalDirectories.findIndex(p => path.resolve(p) === resolved);
		if (idx === -1) return null;
		const next = this.#additionalDirectories.filter((_, i) => i !== idx);
		this.#updateOwner(this.#sessionFile, this.#cwd, next);
		this.#additionalDirectories = next;
		// In fallback keep edits runtime-only until relocation.
		if (this.#fallbackRuntimeOnly) {
			return resolved;
		}
		if (this.#additionalDirectories.length === 0) {
			this.#header.additionalDirectories = undefined;
		} else {
			this.#header.additionalDirectories = this.#additionalDirectories;
		}
		await this.#persistWorkspaceDirectoriesChange();
		return resolved;
	}

	/** Seed additional directories from settings or a passed list. Also called on resumed sessions with --add-dir; persists the updated header when the session file is already durable. No-op when the normalized list is unchanged (avoids rewriting large session files on every startup). */
	async setAdditionalDirectories(directories: string[]): Promise<void> {
		using _writer = this.#moveWriter.enter();
		const workspace = normalizeSessionWorkspace({ cwd: this.#cwd, directories });
		const next = additionalWorkspaceDirectories(workspace);
		if (
			next.length === this.#additionalDirectories.length &&
			next.every((d, i) => d === this.#additionalDirectories[i])
		) {
			return;
		}
		this.#updateOwner(this.#sessionFile, this.#cwd, next);
		this.#additionalDirectories = next;
		if (this.#fallbackRuntimeOnly) return;
		if (this.#additionalDirectories.length > 0) {
			this.#header.additionalDirectories = this.#additionalDirectories;
		} else {
			this.#header.additionalDirectories = undefined;
		}
		await this.#persistWorkspaceDirectoriesChange();
	}

	getUsageStatistics(): UsageStatistics {
		return this.#index.usageSnapshot();
	}

	/** Prompt-cache counters for this session's own assistant turns since the latest compaction or reset. */
	getAssistantCacheStatistics(): AssistantCacheStatistics {
		return this.#index.assistantCacheUsage();
	}

	/** Spend this session held when it was forked; its counters start from zero above it. */
	getForkBaseline(): SessionSpend | undefined {
		return this.#header.forkBaseline;
	}

	/**
	 * What the indexed entries and `subagentTree` spent: a fork's starting point. Undefined when they spent nothing,
	 * so a fork of a free session keeps the cost segment hidden.
	 */
	#forkBaseline(subagentTree: SubagentTreeSpend): SessionSpend | undefined {
		const usage = this.#index.usageSnapshot();
		const aiu = sessionAiu({ nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls }, subagentTree.aiu);
		const spend = sessionSpend(usage.cost, usage.subagentCost, subagentTree.cost, aiu);
		return spend.own || spend.subagents || spend.aiu?.nano || spend.aiu?.unknownCalls ? spend : undefined;
	}

	/**
	 * Open a new per-turn budget window: snapshot the cumulative output baseline,
	 * reset the eval-subagent counter, and set the (optional) ceiling.
	 */
	beginTurnBudget(total: number | null, hard: boolean): void {
		this.#turnBudgetTotal = total;
		this.#turnBudgetHard = hard;
		this.#turnOutputBaseline = this.#index.usageSnapshot().output;
		this.#turnEvalOutput = 0;
	}

	recordEvalSubagentOutput(output: number): void {
		if (Number.isFinite(output) && output > 0) this.#turnEvalOutput += output;
	}

	getTurnBudget(): { total: number | null; spent: number; hard: boolean } {
		const mainOutput = Math.max(0, this.#index.usageSnapshot().output - this.#turnOutputBaseline);
		return { total: this.#turnBudgetTotal, spent: mainOutput + this.#turnEvalOutput, hard: this.#turnBudgetHard };
	}

	getSessionDir(): string {
		return this.#sessionDir;
	}

	/** Backend used to read and write this session's transcript and its child transcripts. */
	getStorage(): SessionStorage {
		return this.#storage;
	}

	/** Designated session storage roots, excluding the incidental parent of an opened file. */
	getSessionStorageDirs(): readonly string[] {
		return this.#sessionStorageDirs;
	}

	#rememberSessionStorageDir(dir: string): void {
		if (this.#persist && !this.#sessionStorageDirs.includes(dir)) {
			this.#sessionStorageDirs = [...this.#sessionStorageDirs, dir];
		}
	}

	getSessionId(): string {
		return this.#sessionId;
	}

	/**
	 * Check a caller-chosen id for a session this manager would start: in `sessionDir`, else its own
	 * directory, listed through its storage. Session-starting entry points run it before taking a caller's id.
	 */
	async assertSessionIdAvailable(sessionId: string, sessionDir?: string): Promise<void> {
		await resolveExplicitSessionId(
			sessionId,
			{ sessionDir: this.#persist ? (sessionDir ?? this.#sessionDir) : undefined, resume: "never" },
			this.#storage,
		);
	}

	getSessionFile(): string | undefined {
		return this.#sessionFile;
	}

	/**
	 * Whether the current session has actually been materialized to durable
	 * storage (the JSONL exists on disk / in the active storage backend).
	 *
	 * Session persistence is lazy: the file is only written once the history
	 * contains an assistant message (or an explicit {@link ensureOnDisk}
	 * caller forces it). Until then {@link getSessionFile} returns an allocated
	 * path that leads nowhere, so a `--resume <id>` hint built from it would
	 * always fail. Consumers that advertise a resume command must gate on this
	 * (issue #8860).
	 */
	isSessionOnDisk(): boolean {
		return !!this.#sessionFile && this.#storage.existsSync(this.#sessionFile);
	}

	/**
	 * {@link isSessionOnDisk}, counting only what the backing store has
	 * confirmed. Remote storage publishes asynchronously, so a hint printed
	 * just before the process exits must not count a write still in flight:
	 * the exit aborts it and `--resume <id>` would find nothing. A deferring
	 * store without `existsConfirmedSync` cannot vouch for its writes, so it
	 * reports false.
	 */
	isSessionConfirmedOnDisk(): boolean {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return false;
		const storage = this.#storage;
		if (storage.existsConfirmedSync) return storage.existsConfirmedSync(sessionFile);
		return !storage.defersSyncPublish && storage.existsSync(sessionFile);
	}

	/**
	 * `AgentSession` checks this before writing an exit record. Probe the live
	 * journal without claiming it: another local manager's lost lease does not
	 * tell us whether a remote writer now owns it.
	 */
	isOwnedElsewhere(): boolean {
		if (!this.#sessionFile || this.#released || this.#sessionFileRelocating) return false;
		// A former writer still has its own exit state to save; inspecting it
		// must not reclaim ownership. Only a manager that never acquired the
		// session counts as a read-only opener here.
		const writer = this.#sessionClaim?.sessionId === this.#sessionId && this.#sessionClaim.release !== undefined;
		if (writer) return false;
		if (this.#storage.isSessionOwnedElsewhere) return this.#storage.isSessionOwnedElsewhere(this.#sessionFile);
		return this.#continuationReason() === "open-elsewhere";
	}

	getArtifactsDir(): string | null {
		if (this.#adoptedArtifactManager) return this.#adoptedArtifactManager.sessionDir;
		return artifactsDirectoryFor(this.#sessionFile);
	}

	adoptArtifactManager(manager: ArtifactManagerApi): void {
		this.#adoptedArtifactManager = manager;
	}

	getArtifactManager(): ArtifactManagerApi {
		return this.#artifactManagerForSession();
	}

	/** Claim a spill id and file (`local://<id>.log`) without writing it. */
	async allocateArtifactPath(): Promise<Partial<SpillAllocation>> {
		using _writer = this.#moveWriter.enter();
		if (this.#released) return {};
		return await this.#artifactManagerForSession().allocatePath();
	}

	/** Save `content` as a spill read back at `spillUrl(id)`; undefined once released. */
	async saveArtifact(content: string): Promise<string | undefined> {
		using _writer = this.#moveWriter.enter();
		if (this.#released) return undefined;
		return await this.#artifactManagerForSession().save(content);
	}

	async getArtifactPath(id: string): Promise<string | null> {
		return this.#artifactManagerForSession().getPath(id);
	}

	async saveDraft(text: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (!this.#persist) return;

		const artifacts = this.#artifactManagerForSession();
		const adopted = artifacts === this.#adoptedArtifactManager;
		if (text.length === 0) {
			await artifacts.waitForReady?.();
			const root = artifacts.sessionDir;
			if (!root) return;
			const file = path.join(root, "draft.txt");
			const storage = this.#storage;
			try {
				if (storage instanceof FileSessionStorage && storage.unlink === FileSessionStorage.prototype.unlink) {
					if (storage.existsSync(file))
						storage.withSessionFileLockSync(`${root}.jsonl`, () => fs.unlinkSync(file));
				} else await storage.unlink(file);
			} catch (err) {
				if (!isEnoent(err)) throw err;
			}
			return;
		}

		const sessionFile = this.#sessionFile;
		const draftWillMaterializeMetadataOnlyFile =
			sessionFile !== undefined &&
			!this.#storage.existsSync(sessionFile) &&
			this.#entries.every(isDraftOnlyMetadataEntry);
		// Force the header onto disk so resume can find the file this draft attaches to.
		await this.ensureOnDisk();
		const marker = draftWillMaterializeMetadataOnlyFile ? this.#draftOnlySessionMarkerPath() : null;
		await artifacts.waitForReady?.();
		const root = artifacts.sessionDir;
		if (!root) return;
		if (marker) {
			await this.#storage.writeText(marker, "");
			if (marker === this.#draftOnlySessionMarkerPath()) this.#draftOnlySessionCleanupArmed = true;
		}
		const draftPath = path.join(root, "draft.txt");
		const journal = `${root}.jsonl`;
		if (!this.#storage.withSessionFileLockSync) {
			await this.#storage.writeText(draftPath, text);
			return;
		}
		this.#storage.withSessionFileLockSync(journal, () => {
			if (!adopted && !this.#storage.existsSync(journal)) throw new SessionFileMissingError(journal);
			this.#storage.writeTextSync(draftPath, text);
		});
	}

	async #takeDraft(root: string): Promise<string | null> {
		const storage = this.#storage;
		const file = path.join(root, "draft.txt");
		try {
			if (
				storage instanceof FileSessionStorage &&
				storage.unlink === FileSessionStorage.prototype.unlink &&
				storage.readTextSync === FileSessionStorage.prototype.readTextSync
			) {
				if (!storage.existsSync(file)) return null;
				return storage.withSessionFileLockSync(`${root}.jsonl`, () => {
					const text = storage.readTextSync(file);
					fs.unlinkSync(file);
					return text;
				});
			}
			const text = await storage.readText(file);
			await storage.unlink(file);
			return text;
		} catch (error) {
			if (isEnoent(error)) return null;
			throw error;
		}
	}

	async consumeDraft(): Promise<string | null> {
		using _writer = this.#moveWriter.enter();
		const artifacts = this.#artifactManagerForSession();
		await artifacts.waitForReady?.();
		const root = artifacts.sessionDir;
		if (!root) return null;
		const draft = await this.#takeDraft(root);
		if (
			draft !== null &&
			path.join(root, "draft.txt") === this.#draftPath() &&
			this.#entries.every(isDraftOnlyMetadataEntry) &&
			this.#hasDraftOnlySessionMarker()
		)
			this.#draftOnlySessionCleanupArmed = true;

		return draft;
	}

	/** The source that set the session name: "user" (manual/RPC) or "auto" (generated title). */
	get titleSource(): SessionTitleSource | undefined {
		return this.#titleSource;
	}

	/** Bumped when entries are rewritten in place (`rewriteEntries`, replay sanitizing); appends do not bump it. */
	get bodyRevision(): number {
		return this.#bodyRevision;
	}

	/** Tracks user rename requests; background title updates do not invalidate them. */
	get titleRevision(): number {
		return this.#titleRevision;
	}

	/** Malformed JSONL records skipped when this session file was loaded (0 for new sessions). */
	get loadedMalformedRecords(): number {
		return this.#loadedMalformedRecords;
	}

	/** Invalidate older generated renames before starting a new request. */
	reserveTitleRevision(): number {
		return ++this.#titleRevision;
	}

	getSessionName(): string | undefined {
		return this.#sessionName;
	}

	onSessionNameChanged(cb: () => void): () => void {
		this.#sessionNameChangedCallbacks.add(cb);
		return () => {
			this.#sessionNameChangedCallbacks.delete(cb);
		};
	}

	/** Subscribe to changes of the runtime cwd or session file location (`/move`, cwd fallback and its rollback). */
	onLocationChanged(cb: () => void): () => void {
		this.#locationChangedCallbacks.add(cb);
		return () => {
			this.#locationChangedCallbacks.delete(cb);
		};
	}

	/**
	 * Subscribe to persistence failures so hosts can surface lost-durability state.
	 *
	 * A failure latched before this call — a store that failed on its first write,
	 * before the host wired its observer — is replayed to the new subscriber.
	 * Without the replay the host sees only a dispose rejection it cannot
	 * attribute to persistence (issue #11493).
	 */
	onPersistenceError(cb: (error: Error) => void): () => void {
		this.#persistenceErrorCallbacks.add(cb);
		const latched = this.#diskFailure;
		if (latched) this.#invokePersistenceObserver(cb, latched);
		return () => {
			this.#persistenceErrorCallbacks.delete(cb);
		};
	}

	/**
	 * Subscribe to {@link SessionPersistenceNotice}s: this session moved to a new
	 * file and keeps saving there, which the user should hear about but which is
	 * not a failure. Every notice raised before this call is replayed to the new
	 * subscriber, as {@link onPersistenceError} replays a latched failure, so each
	 * subscriber sees each notice once however late it subscribed.
	 */
	onPersistenceNotice(cb: (notice: SessionPersistenceNotice) => void): () => void {
		for (const notice of this.#persistenceNotices) this.#invokePersistenceObserver(cb, notice);
		this.#persistenceNoticeCallbacks.add(cb);
		return () => {
			this.#persistenceNoticeCallbacks.delete(cb);
		};
	}

	/**
	 * Set the session display name.
	 * @param source "user" for explicit renames; "auto" for generated titles.
	 *   Auto titles are ignored once the user has set a name.
	 */
	async setSessionName(name: string, source: SessionTitleSource = "auto", trigger?: string): Promise<boolean> {
		using _writer = this.#moveWriter.enter();
		if (this.#released) return false;
		if (this.#titleSource === "user" && source === "auto") return false;

		const title = SessionManager.#cleanTitle(name);
		if (!title) return false;

		const previousTitle = this.#sessionName;
		const timestamp = nowIso();
		this.#sessionName = title;
		this.#titleSource = source;
		if (source === "user") this.#titleRevision++;
		this.#titleUpdatedAt = timestamp;
		this.#header.title = title;
		this.#header.titleSource = source;

		const entry: TitleChangeEntry = {
			type: TITLE_CHANGE_ENTRY_TYPE,
			...this.#freshEntryFields(),
			timestamp,
			title,
			source,
		};
		if (previousTitle) entry.previousTitle = previousTitle;
		if (trigger) entry.trigger = trigger;
		this.#entries.push(entry);
		this.#index.insert(entry);
		this.#notifyEntryAppended(entry);
		await this.#persistTitleChangeEntry(entry, { title, source, updatedAt: timestamp });
		if (this.#index.get(entry.id) !== entry) return false;
		if (this.#released && (this.#diskFailure || this.#sealSupersededWaitingEntries)) return false;
		// Keep the recent-sessions title index current so welcome-screen lookups
		// never have to content-scan this session's file. Another client's session
		// stays out: the picker lists indexed titles without reading the header.
		if (this.#persist && this.#storage instanceof FileSessionStorage && !this.#header.origin) {
			recordSessionTitle(this.#sessionId, title);
		}

		this.#notifySessionNameListeners();
		return true;
	}

	/**
	 * Rename a session file that is not loaded in this process, e.g. from the
	 * resume picker. Returns the title as stored (the session canonicalizes
	 * it), or null when the rename did not happen.
	 *
	 * The cross-process ownership lease is claimed before the transcript is
	 * loaded and held until the write is done. Claiming first is what makes
	 * the rename safe: another process appending between our load and our
	 * write would leave us parenting the title entry to a stale leaf, so the
	 * reopened session followed the older branch and hid the other process's
	 * turn. Holding the lease from before the load keeps the loaded leaf
	 * stable until the title is written.
	 */
	static async renameSessionTitle(
		sessionPath: string,
		title: string,
		options?: { cwd?: string },
	): Promise<string | null> {
		const storage = new FileSessionStorage();
		// The header id is what the lease is keyed on; a null claim means
		// another live process owns the session, so leave it alone.
		const sessionId = await readSessionHeaderId(sessionPath);
		if (!sessionId) return null;
		const probe = storage.claimSession(sessionId, sessionPath);
		if (!probe) return null;
		let manager: SessionManager | undefined;
		try {
			manager = await SessionManager.open(sessionPath, undefined, storage, {
				initialCwd: options?.cwd,
				suppressBreadcrumb: true,
				throwIfMissing: true,
			});
			if (manager.getSessionFile() !== sessionPath) return null;
			if (!(await manager.setSessionName(title, "user"))) return null;
			return manager.getSessionName() ?? null;
		} finally {
			try {
				await manager?.close();
			} finally {
				probe();
			}
		}
	}

	/**
	 * Journal an idle recap for this session in its recap journal
	 * ({@link getRecapJournalPath}). Recaps never enter the session file or
	 * LLM context; in-memory sessions are not journaled. Every other store
	 * journals them, a `SqlSessionStorage` or `RedisSessionStorage` as files
	 * do: the archive's recap views and a resumed session's recap line read
	 * only this journal, so a store left out would show no recap at all.
	 */
	recordRecap(recap: string): void {
		if (this.#persist && !(this.#storage instanceof MemorySessionStorage)) {
			recordSessionRecap(this.#sessionId, this.#cwd, recap, this.#recapJournalPath);
		}
	}

	/**
	 * Keep this session's idle recaps in the history.db at `dbPath` instead of
	 * the process agent dir's; `undefined` goes back to the process agent dir's.
	 * `createAgentSession` sets it for a session rooted in an agent dir of its
	 * own, so that session's recaps stay out of the default journal and archive.
	 */
	setRecapJournalPath(dbPath: string | undefined): void {
		this.#recapJournalPath = dbPath;
	}

	/** history.db holding this session's recap journal; undefined: the process agent dir's. */
	getRecapJournalPath(): string | undefined {
		return this.#recapJournalPath;
	}

	/**
	 * Journal alternatives offered for the turn at `leafId`, returning the history IDs in rank order.
	 * In-memory sessions leave no prediction history.
	 */
	recordPredictionOffers(leafId: string, choices: readonly string[]): readonly number[] | undefined {
		if (!this.#persist || !this.#sessionFile || this.#storage instanceof MemorySessionStorage) return undefined;
		const turnId = this.#index.predictionTurnId(leafId);
		return turnId === undefined
			? undefined
			: recordPredictionOffers(this.#sessionFile, this.#sessionId, turnId, choices);
	}

	/** Record that the user inserted the composer prediction identified by `offerId`. */
	recordPredictionAcceptance(offerId: number): void {
		recordPredictionAcceptance(offerId);
	}

	/**
	 * Append a foreign (host-authored) entry verbatim, preserving its
	 * `id`/`parentId`. Used by collab guests to mirror the host session.
	 */
	ingestReplicatedEntry(entry: SessionEntry): void {
		this.#recordEntry(entry);
	}

	/**
	 * The live header and entries, for collab replication. Nothing is copied:
	 * the host mutates entries in place on rewrite paths, so callers must not
	 * mutate what this returns and must serialize it synchronously, before any
	 * such rewrite can run.
	 */
	snapshotForReplication(): { header: SessionHeader; entries: readonly SessionEntry[] } {
		return { header: this.#header, entries: this.#entries };
	}

	/**
	 * Append a message as a child of the current leaf, then advance the leaf.
	 * CompactionSummaryMessage / BranchSummaryMessage are rejected here — they are
	 * top-level entries via appendCompaction()/branchWithSummary().
	 */
	appendMessage(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
	): string {
		const entry: SessionMessageEntry = { type: "message", ...this.#freshEntryFields(), message };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Append to a non-active branch without changing the current leaf.
	 * Used by work that retains ownership of a branch across tree navigation.
	 *
	 * The entry records the active leaf it interrupted (`activeLeafId`) so a
	 * reload replays the same leaf instead of adopting this off-branch tail.
	 * Pass `preserveActiveLeaf: false` when the caller selects the new entry as
	 * the leaf instead (a re-answered `ask`).
	 */
	appendMessageToBranch(
		message:
			| Message
			| CustomMessage
			| HookMessage
			| BashExecutionMessage
			| PythonExecutionMessage
			| FileMentionMessage,
		parentId: string | null,
		options?: { preserveActiveLeaf?: boolean },
	): string {
		if (parentId !== null && !this.#index.has(parentId)) throw new Error(`Entry ${parentId} not found`);
		const activeLeafId = this.#index.leafId();
		const entry: SessionMessageEntry = {
			type: "message",
			id: generateId(this.#index),
			parentId,
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
			message,
			...(options?.preserveActiveLeaf === false ? {} : { activeLeafId }),
		};
		// The entry never joins the active branch; keep it out of any branch view
		// already handed out. Recording `activeLeafId` leaves the index's leaf on
		// the active branch, as the in-memory contract requires.
		this.#index.detachBranchView();
		this.#recordEntry(entry);
		return entry.id;
	}

	/** Record usage on its initiating branch without moving a successor branch or session. */
	appendModelUsage(
		usage: ModelUsageRecord,
		owner: { sessionId: string; parentId: string | null },
	): string | undefined {
		if (this.#sessionId !== owner.sessionId || (owner.parentId !== null && !this.#index.has(owner.parentId))) {
			return undefined;
		}
		const activeLeafId = this.#index.leafId();
		const entry: ModelUsageEntry = {
			type: "model_usage",
			id: generateId(this.#index),
			parentId: owner.parentId,
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
			...usage,
			...(activeLeafId !== owner.parentId ? { activeLeafId } : {}),
		};
		this.#recordEntry(entry);
		// Through #setLeaf so an in-flight atomic batch restores this leaf, not the usage entry, on rollback.
		if (activeLeafId !== owner.parentId) this.#setLeaf(activeLeafId);
		return entry.id;
	}

	/** Append a thinking level change as child of current leaf, then advance leaf. Returns entry id. */
	appendThinkingLevelChange(thinkingLevel?: string, configured?: string): string {
		const entry: ThinkingLevelChangeEntry = {
			type: "thinking_level_change",
			...this.#freshEntryFields(),
			thinkingLevel: thinkingLevel ?? null,
			configured: configured ?? null,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	appendServiceTierChange(serviceTier: ServiceTierByFamily | null): string {
		const entry: ServiceTierChangeEntry = { type: "service_tier_change", ...this.#freshEntryFields(), serviceTier };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Append the session's model preset (`null`: it left its preset) as a child of the current leaf,
	 * then advance the leaf.
	 */
	appendModelPreset(preset: SessionModelPreset | null): void {
		this.#recordEntry({ type: "model_preset", ...this.#freshEntryFields(), ...(preset ?? { preset: null }) });
	}

	/**
	 * The model preset the active branch last recorded: `null` when it left its preset, undefined
	 * when it never recorded one. A session file can hold anything: malformed entries are skipped,
	 * malformed role selectors and thinking levels dropped.
	 */
	getModelPreset(): SessionModelPreset | null | undefined {
		const entry = this.getBranch().findLast(
			candidate =>
				candidate.type === "model_preset" && (candidate.preset === null || typeof candidate.preset === "string"),
		);
		if (entry?.type !== "model_preset") return undefined;
		if (entry.preset === null) return null;
		const preset: SessionModelPreset = { preset: entry.preset };
		if (isRecord(entry.roles)) {
			const roles: Record<string, string | null> = {};
			for (const [role, value] of Object.entries(entry.roles)) {
				if (value === null || (typeof value === "string" && value.trim() !== "")) roles[role] = value;
			}
			preset.roles = roles;
		}
		if (cfgDefaultThinkingLevel.accepts(entry.defaultThinkingLevel)) {
			preset.defaultThinkingLevel = entry.defaultThinkingLevel;
		}
		return preset;
	}

	/** Read the latest sampling snapshot, even after moving to another conversation branch. */
	getSamplingOverrides(): SamplingOverrides | undefined {
		return this.#latestSamplingChange()?.sampling;
	}

	#latestSamplingChange(): SamplingChangeEntry | undefined {
		return this.#entries.findLast(entry => entry.type === "sampling_change");
	}

	/** Journal session sampling overrides without changing the active conversation branch. */
	appendSamplingChange(sampling: SamplingOverrides): void {
		const fields = this.#freshEntryFields();
		this.#recordEntry({ type: "sampling_change", ...fields, sampling, activeLeafId: fields.parentId });
	}

	appendModeChange(mode: string, data?: Record<string, unknown>): string {
		const entry: ModeChangeEntry = { type: "mode_change", ...this.#freshEntryFields(), mode, data };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Append a model change as a child of the current leaf, then advance the leaf.
	 * @param model Model in "provider/modelId" format
	 * @param role Optional role (default: "default")
	 * @param options.fallback Why a retry fallback selected this model; it marks the entry `resolvedModelIsFallback`
	 */
	appendModelChange(model: string, role?: string, options?: { fallback?: ModelFallbackCause }): string {
		const entry: ModelChangeEntry = {
			type: "model_change",
			...this.#freshEntryFields(),
			model,
			role,
			resolvedModelIsFallback: options?.fallback !== undefined,
			fallback: options?.fallback,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	appendSessionInit(init: PersistedSessionInit): string {
		const entry: SessionInitEntry = { type: "session_init", ...this.#freshEntryFields(), ...init };
		this.#recordEntry(entry);
		return entry.id;
	}

	appendCompaction<T = unknown>(
		summary: string,
		shortSummary: string | undefined,
		firstKeptEntryId: string,
		tokensBefore: number,
		options: {
			details?: T;
			fromExtension?: boolean;
			preserveData?: Record<string, unknown>;
			method?: CompactionMethod;
			idle?: CompactionEntry["idle"];
			providerReplayThroughEntryId?: string;
			tokensAfter?: number;
		} = {},
	): string {
		const entry: CompactionEntry<T> = {
			type: "compaction",
			...this.#freshEntryFields(),
			summary,
			shortSummary,
			firstKeptEntryId,
			tokensBefore,
			tokensAfter: options.tokensAfter,
			method: options.method,
			idle: options.idle,
			providerReplayThroughEntryId: options.providerReplayThroughEntryId,
			details: options.details,
			fromExtension: options.fromExtension,
			preserveData: options.preserveData,
		};
		this.#recordEntry(entry);
		this.#stowColdEntries();
		return entry.id;
	}

	/**
	 * Append the durable conversation boundary recorded by `/clear`. The
	 * collapsed live transcript and the model-context rebuild start after the
	 * latest one, while the full history stays on disk (the plain
	 * `transcript:true` export walks it unchanged).
	 */
	appendResetBoundary(): string {
		const entry: ResetBoundaryEntry = { type: "reset_boundary", ...this.#freshEntryFields() };
		this.#recordEntry(entry);
		return entry.id;
	}

	appendCustomEntry(customType: string, data?: unknown): string {
		const entry: CustomEntry = { type: "custom", customType, data, ...this.#freshEntryFields() };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Rewrite the session file after in-place entry updates (e.g. pruning old tool
	 * outputs). Use sparingly.
	 */
	async rewriteEntries(): Promise<void> {
		using _writer = this.#moveWriter.enter();
		this.#bodyRevision++;
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#storage.isSessionClaimLost?.(this.#sessionId) || this.#claimRebound()) this.#rewriteRequired = true;
		await this.#rewriteAtomically();
		// Readers that edited the journal in place may have loaded stowed fields.
		this.#stowColdEntries();
	}

	/**
	 * Stow the bulky fields of messages outside the model's context (before the kept point of the active
	 * branch's latest compaction, or off the branch) in {@link ColdStore} spill space next to the session
	 * file. Compaction shrinks the context, never the journal: without this a long session's memory grows
	 * with its whole history. Reading a stowed field loads it back. File-backed sessions only.
	 */
	#stowColdEntries(): void {
		const sessionFile = this.#sessionFile;
		if (this.#released || !this.#persist || !sessionFile || !(this.#storage instanceof FileSessionStorage)) return;
		if (this.#cold === null) return;
		const branch = this.#index.branchView();
		const compactionAt = branch.findLastIndex(entry => entry.type === "compaction");
		let contextStart = 0;
		if (compactionAt >= 0) {
			const compaction = branch[compactionAt] as CompactionEntry;
			const keptAt = branch.findIndex(entry => entry.id === compaction.firstKeptEntryId);
			// A kept point off the branch: leave the branch whole rather than guess the context.
			contextStart = keptAt === -1 ? 0 : Math.min(keptAt, compactionAt);
		}
		const context = new Set<string>();
		for (let index = contextStart; index < branch.length; index++) context.add(branch[index].id);
		for (const entry of this.#entries) {
			if (entry.type !== "message" || context.has(entry.id)) continue;
			this.#cold ??= ColdStore.open(path.dirname(sessionFile)) ?? null;
			if (!this.#cold) return;
			const message = entry.message;
			let stowed = false;
			switch (message.role) {
				case "assistant":
					stowed = this.#cold.stow(message, "content");
					stowed = this.#cold.stow(message, "providerPayload") || stowed;
					break;
				case "toolResult":
					stowed = this.#cold.stow(message, "content");
					// Task results stay: the usage index reads their details on every rebuild.
					if (message.toolName !== "task") stowed = this.#cold.stow(message, "details") || stowed;
					break;
				case "user":
					stowed = this.#cold.stow(message, "content");
					break;
			}
			// The journal keeps the message alive as a cache key, and its cached model conversion still
			// references the payload just moved to disk.
			if (stowed) invalidateMessageCache(message);
		}
	}

	/**
	 * Append a custom message entry (for extensions) that participates in LLM context unless `excludeFromContext`.
	 * @param customType Hook identifier for filtering on reload
	 * @param content Message content (string or TextContent/ImageContent array)
	 * @param display Whether to show in TUI (true = styled display, false = hidden)
	 * @param details Optional extension-specific metadata (not sent to LLM)
	 * @param attribution Who initiated this message for billing/attribution semantics
	 * @param timestamp The message's own timestamp; defaults to now
	 * @param excludeFromContext Render and save the message but never send it to the model
	 */
	appendCustomMessageEntry<T = unknown>(
		customType: string | undefined,
		content: string | (TextContent | ImageContent)[] | undefined,
		display: boolean | undefined,
		details?: T,
		attribution: MessageAttribution | undefined = "agent",
		timestamp?: number,
		excludeFromContext?: boolean,
		promptPrelude?: boolean,
	): string {
		const normalized = normalizeCustomMessagePayload<T>({
			customType,
			content,
			display,
			details,
			attribution,
			excludeFromContext,
		});
		const fresh = this.#freshEntryFields();
		const entry: CustomMessageEntry<T> = {
			type: "custom_message",
			customType: normalized.customType,
			content: normalized.content,
			display: normalized.display,
			// Drop AgentSession-internal transient fields before disk persistence.
			details: stripInternalDetailsFields(normalized.details),
			attribution: normalized.attribution,
			excludeFromContext: normalized.excludeFromContext,
			promptPrelude,
			...fresh,
			// Prefer the initiating message's own timestamp: without it the entry
			// records the emission time, which on rebuild excludes provider
			// preparation / hook time from the prompt→yield anchor.
			timestamp: timestamp !== undefined ? new Date(timestamp).toISOString() : fresh.timestamp,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/** Append a TTSR injection entry recording which rules were injected. */
	appendTtsrInjection(ruleNames: string[]): string {
		const entry: TtsrInjectionEntry = {
			type: "ttsr_injection",
			...this.#freshEntryFields(),
			injectedRules: [...ruleNames],
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/** All unique TTSR rule names injected on the current branch (root → leaf). */
	getInjectedTtsrRules(): string[] {
		const names = new Set<string>();
		for (const entry of this.getBranch()) {
			if (entry.type !== "ttsr_injection") continue;
			for (const name of entry.injectedRules) names.add(name);
		}
		return [...names];
	}

	/** Append a credential pin recording which OAuth account served `provider`. */
	appendCredentialPin(provider: string, hash: string): string {
		const entry: CredentialPinEntry = {
			type: "credential_pin",
			...this.#freshEntryFields(),
			provider,
			hash,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Latest credential pin per provider on the current branch (root → leaf),
	 * with the effective last-use time of the pinned account.
	 *
	 * Pins are appended only when the serving account *changes*, so a long
	 * session on one account carries a single old pin entry. Any assistant turn
	 * for the same provider after that pin was necessarily served by the pinned
	 * account, so its timestamp advances `lastUsedAt` — a resume seconds after
	 * the last turn seeds a warm sticky instead of a stale one.
	 */
	getCredentialPins(): Map<string, { hash: string; lastUsedAt: number }> {
		const pins = new Map<string, { hash: string; lastUsedAt: number }>();
		for (const entry of this.getBranch()) {
			if (entry.type === "credential_pin") {
				pins.set(entry.provider, { hash: entry.hash, lastUsedAt: new Date(entry.timestamp).getTime() });
			} else if (entry.type === "message" && entry.message.role === "assistant") {
				const pin = pins.get(entry.message.provider);
				if (pin) pin.lastUsedAt = Math.max(pin.lastUsedAt, entry.message.timestamp);
			}
		}
		return pins;
	}

	/** Explicit branch selections, independent of ordinary journal appends. */
	get branchNavigationRevision(): number {
		return this.#branchNavigationRevision;
	}

	getLeafId(): string | null {
		return this.#index.leafId();
	}

	getLeafEntry(): SessionEntry | undefined {
		return this.#index.leafEntry();
	}

	/**
	 * The most recent model role on the current branch, or undefined when no
	 * model change has been recorded. `skipEphemeral` passes over temporary
	 * switches (retry fallback hops, prewalk, context promotion), returning the
	 * role the session was last assigned.
	 */
	getLastModelChangeRole(options?: { skipEphemeral?: boolean }): string | undefined {
		return lastModelChangeRole(this.#index.branchView(), options);
	}

	/**
	 * The newest model change on the current branch when it selected a model for
	 * this session only (`temporary`, or a prewalk handoff); undefined when the
	 * newest change assigned a role, was a retry fallback hop, or none was recorded.
	 */
	getSessionLocalModelChange(): ModelChangeEntry | undefined {
		const branch = this.getBranch();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type !== "model_change") continue;
			return entry.role === TEMPORARY_MODEL_CHANGE_ROLE || entry.role === PREWALK_MODEL_CHANGE_ROLE
				? entry
				: undefined;
		}
		return undefined;
	}

	getEntry(id: string): SessionEntry | undefined {
		return this.#index.get(id);
	}

	/** The active leaf's place in the session tree ({@link SessionEntryIndex.treePosition}). */
	getTreePosition(): SessionTreePosition | undefined {
		return this.#index.treePosition();
	}

	/** How many times the active branch's context was compacted (the status line's `1M ×2`). */
	getCompactionCount(): number {
		return this.#index.compactionCount();
	}

	/** All direct children of an entry. */
	getChildren(parentId: string): SessionEntry[] {
		return this.#index.childrenOf(parentId);
	}

	getLabel(id: string): string | undefined {
		return this.#index.labelFor(id);
	}

	/**
	 * Set or clear a label on an entry. Pass undefined/empty to clear.
	 */
	appendLabelChange(targetId: string, label: string | undefined): string {
		if (!this.#index.has(targetId)) throw new Error(`Entry ${targetId} not found`);

		const entry: LabelEntry = { type: "label", ...this.#freshEntryFields(), targetId, label };
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Walk from an entry to root, returning entries in path order. Includes all
	 * entry types; use buildSessionContext() for the resolved LLM messages.
	 */
	getBranch(fromId?: string): SessionEntry[] {
		return this.#index.pathTo(fromId ?? this.#index.leafId());
	}

	/**
	 * All session entries (excludes header) without the defensive copy. The
	 * array is live and owned by the manager: never mutate it, and use
	 * `getEntries()` when you need a snapshot that survives appends.
	 */
	getEntriesView(): readonly SessionEntry[] {
		return this.#entries;
	}

	/**
	 * The active-leaf branch (same entries as `getBranch()`) without the
	 * defensive copy. The array is the manager's memo: never mutate it. It is
	 * live — an entry appended to the current leaf is pushed onto it — so use
	 * `getBranch()` when you need a snapshot that survives appends.
	 */
	getBranchView(): readonly SessionEntry[] {
		return this.#index.branchView();
	}
	/** Snapshot of the branch as the model reads it; history inspectors use {@link getBranch} instead. */
	getModelBranch(): SessionEntry[] {
		return this.getModelBranchView().slice();
	}

	/** Read-only model branch for synchronous accounting and context assembly. */
	getModelBranchView(): readonly SessionEntry[] {
		return this.#index.modelBranchView(this.#bodyRevision);
	}

	/**
	 * Build the session context (LLM messages), or — with `{ transcript: true }` —
	 * the full-history display transcript, from the current leaf path.
	 */
	buildSessionContext(options?: BuildSessionContextOptions): SessionContext {
		return buildBranchContext(options?.transcript ? this.getBranchView() : this.getModelBranchView(), {
			resolveFrameData: data => this.resolveFrameData(data),
			...options,
			diagnosticTranscript:
				options?.diagnosticTranscript || (options?.transcript && isToolArchive(this.#sessionFile)),
		});
	}

	/** Prompt blocks for a snapcompact archive, budgeted and resolved as {@link buildSessionContext} attaches them. */
	snapcompactHistoryBlocks(archive: snapcompact.Archive): (TextContent | ImageContent)[] {
		const resolveFrameData = (data: string) => this.resolveFrameData(data);
		return snapcompact.historyBlocks(archive, snapcompactHistoryBlockOptions(archive, { resolveFrameData }));
	}

	/** A snapcompact frame's payload, read from the blob store when persistence externalized it. */
	resolveFrameData(data: string): snapcompact.LazyFrameData | undefined {
		return lazyImageDataSync(this.#blobs, data);
	}

	/** Strip stale OpenAI Responses replay metadata from loaded assistant entries. */
	sanitizeLoadedOpenAIResponsesReplayMetadata(): boolean {
		let changed = false;
		for (const entry of this.#entries) {
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const sanitized = sanitizeRehydratedOpenAIResponsesAssistantMessage(entry.message);
			if (sanitized === entry.message) continue;

			entry.message = sanitized;
			changed = true;
		}
		if (changed) this.#bodyRevision++;
		return changed;
	}

	getHeader(): SessionHeader | null {
		return this.#header;
	}

	static getInheritedProviderPromptCacheKey(header: SessionHeader | undefined): string | undefined {
		return header?.taskPromptCacheKey !== undefined ? undefined : (header?.providerPromptCacheKey ?? header?.id);
	}

	/** Seed automatic affinity without turning a legacy fork identity into an explicit override. */
	async setTaskPromptCacheKey(key: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (this.#header.taskPromptCacheKey === key && this.#header.providerPromptCacheKey === undefined) return;
		this.#header.taskPromptCacheKey = key;
		this.#header.providerPromptCacheKey = undefined;
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
	}

	/** Forget an inherited `providerPromptCacheKey` the live session stopped sending; a different key is kept. */
	async dropProviderPromptCacheKey(key: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		if (this.#header.providerPromptCacheKey !== key) return;
		this.#header.providerPromptCacheKey = undefined;
		if (!this.#persist || !this.#sessionFile || !this.#shouldHaveSessionFile()) return;
		this.#rewriteRequired = true;
		await this.#rewriteAtomically();
	}

	/**
	 * Stash the parent-derived sibling family candidate without touching the
	 * header. Unlike {@link setTaskPromptCacheKey} this is neither persisted nor
	 * carried into forks, moves, or new-session resets, so a fresh identity
	 * starts without it while the per-request policy gate still decides whether
	 * this session's requests consume it.
	 */
	setTaskSiblingCandidate(key: string): void {
		this.#taskSiblingCandidate = key;
	}

	/** Stashed sibling family candidate; consumed only when the request model opts in. */
	getTaskSiblingCandidate(): string | undefined {
		return this.#taskSiblingCandidate;
	}

	/** Drop the stash: a committed switch to a different session adopts that session's identity. */
	clearTaskSiblingCandidate(): void {
		this.#taskSiblingCandidate = undefined;
	}

	/** All session entries (excludes header). Returns a shallow copy. */
	getEntries(): SessionEntry[] {
		return [...this.#entries];
	}

	/** {@link conversationTip} of the session at its active leaf. */
	getConversationTip(): SessionEntry | undefined {
		return conversationTip(this.#entries, this.#index.branchView());
	}

	/**
	 * The session as a tree. A well-formed session has exactly one root; orphaned
	 * entries (broken parent chain) are returned as roots too.
	 */
	getTree(): SessionTreeNode[] {
		return this.#index.tree(this.#entries);
	}

	/**
	 * Move the leaf to an earlier entry so the next append forms a new branch.
	 * Existing entries are never modified or deleted.
	 */
	branch(branchFromId: string): void {
		if (!this.#index.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);
		this.#branchNavigationRevision++;
		this.#setLeaf(branchFromId);
	}

	/** Reset the leaf to null so the next append creates a new root entry. */
	resetLeaf(): void {
		this.#branchNavigationRevision++;
		this.#setLeaf(null);
	}

	/**
	 * Durably move the active branch past a discarded entry.
	 *
	 * The loader reconstructs the active branch from the last physical journal
	 * entry, so changing the in-memory leaf alone is lost on reload. Known
	 * metadata children are chained onto the discarded entry's parent before the
	 * entry is removed. If any child may carry content, the subtree is preserved
	 * off-branch instead. Both paths append a metadata-only branch marker and
	 * rewrite the journal, making the selected path durable.
	 *
	 * A removed assistant turn was still billed, so its usage is re-journaled as
	 * an off-branch `model_usage` entry; session totals and `omp stats` keep
	 * counting it. A subtree preserved off-branch keeps its own usage.
	 */
	async discardEntryDurably(entryId: string): Promise<void> {
		using _writer = this.#moveWriter.enter();
		const entry = this.#index.get(entryId);
		if (!entry) return;
		const children = this.#index.childrenOf(entryId);
		const canReparentChildren = children.every(
			child =>
				child.type === "service_tier_change" || child.type === "model_preset" || child.type === "sampling_change",
		);
		let leafId = entry.parentId;
		if (canReparentChildren) {
			for (const child of children) {
				child.parentId = leafId;
				if (child.type === "sampling_change") child.activeLeafId = leafId;
				else leafId = child.id;
			}
			this.#entries = this.#entries.filter(candidate => candidate.id !== entryId);
			this.#index.rebuild(this.#entries);
			if (entry.type === "message" && entry.message.role === "assistant") {
				const { api, provider, model, usage, stopReason, errorMessage } = entry.message;
				// Off-branch like late usage: totals count every entry, and the kept
				// chain stays made of entries collab guests replicate.
				this.#recordEntry({
					type: "model_usage",
					id: generateId(this.#index),
					parentId: leafId,
					timestamp: entry.timestamp,
					runtime: currentRuntimeIdentity(),
					activeLeafId: leafId,
					purpose: DISCARDED_TURN_USAGE_PURPOSE,
					api,
					provider,
					model,
					usage,
					stopReason,
					...(errorMessage === undefined ? {} : { errorMessage }),
				});
			}
		}
		this.branchWithSummary(leafId, "", {
			kind: DISCARDED_ENTRY_BRANCH_MARKER,
			discardedEntryId: entryId,
		});
		await this.rewriteEntries();
	}

	/** Like branch(), but also records a branch_summary of the abandoned path. */
	branchWithSummary(branchFromId: string | null, summary: string, details?: unknown, fromExtension?: boolean): string {
		if (branchFromId === null) this.resetLeaf();
		else this.branch(branchFromId);
		const entry: BranchSummaryEntry = {
			type: "branch_summary",
			id: generateId(this.#index),
			parentId: branchFromId,
			timestamp: nowIso(),
			runtime: currentRuntimeIdentity(),
			fromId: branchFromId ?? "root",
			summary,
			details,
			fromExtension,
		};
		this.#recordEntry(entry);
		return entry.id;
	}

	/**
	 * Create a new session file containing only the path from root to `leafId`.
	 * With `copyArtifacts`, the source artifact directory is copied in the background;
	 * the new spill manager waits for it before allocating ids or resolving
	 * spills, so kept references stay valid and new ids cannot collide.
	 * `trigger` records what made the branch ({@link SessionHeader.forkTrigger}); without it the
	 * branch records none, as branches did before triggers were recorded.
	 * Returns the new file path, or undefined when not persisting.
	 */
	createBranchedSession(
		leafId: string,
		options?: {
			trigger?: SessionForkTrigger;
			origin?: SessionBranchOrigin;
			copyArtifacts?: boolean;
			subagentTree?: SubagentTreeSpend;
		},
	): string | undefined {
		this.#moveWriter.assertWritable();
		this.#persistUnpublishedRefusedRewrite();
		const trigger = options?.trigger;
		const sourceSessionFile = this.#sessionFile;
		const branchPath = this.getBranch(leafId);
		const samplingChange = this.#latestSamplingChange();
		if (branchPath.length === 0) throw new Error(`Entry ${leafId} not found`);

		// Drop label entries from the path; recreate them fresh from the resolved map.
		// Every kept entry lies on the forked path, so a late-usage or off-branch leaf
		// marker no longer applies.
		const entriesToKeep: SessionEntry[] = [];
		for (const entry of branchPath) {
			if (entry.type === "label") continue;
			entriesToKeep.push(entry.activeLeafId === undefined ? entry : { ...entry, activeLeafId: undefined });
		}
		const keptIds = new Set(entriesToKeep.map(entry => entry.id));
		const labelsToCarry: Array<{ targetId: string; label: string }> = [];
		for (const [targetId, label] of this.#index.labelsInEffect()) {
			if (keptIds.has(targetId)) labelsToCarry.push({ targetId, label });
		}

		const timestamp = nowIso();
		const newSessionId = mintSessionId();
		this.#reconcileSessionDirForFallback();
		const newSessionFile = path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${newSessionId}.jsonl`);
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: this.#cwd,
			origin: this.#origin,
			title: this.#sessionName,
			titleSource: this.#titleSource,
			parentSession: this.#persist ? sourceSessionFile : undefined,
			...(this.#persist && trigger ? { forkTrigger: trigger } : {}),
			// Without a resolved origin, branch off this session or the one it copied `leafId` from, reading no files.
			...(this.#persist && isAutomaticForkTrigger(trigger)
				? (options?.origin ?? {
						forkedAt: leafId,
						branchOf: this.#branchesPast(this.#header, leafId, this.#entryPosition(leafId)) ?? this.#sessionId,
					})
				: {}),
			// Keep the source's cache affinity, as full forks do; a Task sibling candidate is
			// discarded on partial sessions (see the catalog rules README).
			providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(this.#header),
			additionalDirectories: this.#additionalDirectories.length > 0 ? [...this.#additionalDirectories] : undefined,
			inheritedThroughEntryId: inheritedMarkerWithin(
				entriesToKeep,
				this.#entries,
				inheritedPrefixEnd(this.#header.inheritedThroughEntryId, this.#entries),
			),
		};

		const labels: LabelEntry[] = [];
		let parentId = entriesToKeep[entriesToKeep.length - 1]?.id ?? null;
		for (const carried of labelsToCarry) {
			const labelEntry: LabelEntry = {
				type: "label",
				id: generateId(new Set([...keptIds, ...labels.map(entry => entry.id)])),
				parentId,
				timestamp: nowIso(),
				runtime: currentRuntimeIdentity(),
				targetId: carried.targetId,
				label: carried.label,
			};
			labels.push(labelEntry);
			parentId = labelEntry.id;
		}

		this.#header = header;
		this.#entries = [...entriesToKeep, ...labels];
		if (samplingChange && !keptIds.has(samplingChange.id)) {
			this.#entries.push({ ...samplingChange, parentId, activeLeafId: parentId });
		}
		this.#sessionId = newSessionId;
		this.#taskSiblingCandidate = undefined;
		this.#sessionName = header.title;
		this.#titleSource = header.titleSource;
		this.#titleUpdatedAt = timestamp;
		this.#hasTitleSlot = true;
		this.#index.rebuild(this.#entries);
		if (options?.subagentTree) header.forkBaseline = this.#forkBaseline(options.subagentTree);
		this.#artifactManager = null;
		this.#forceFileCreation = this.#persist;

		if (!this.#persist) {
			this.#sessionFile = undefined;
			this.#fileIsCurrent = false;
			this.#rewriteRequired = false;
			return undefined;
		}

		this.#sessionFile = newSessionFile;
		if (options?.copyArtifacts && sourceSessionFile) void this.#queueArtifactCopy(sourceSessionFile, newSessionFile);
		this.#expectedDiskSize = null;
		this.#rewriteSynchronously();
		this.#rememberBreadcrumb(this.#cwd, newSessionFile);
		return newSessionFile;
	}

	/** Resolve the canonical default session directory for a cwd. */
	static getDefaultSessionDir(
		cwd: string,
		agentDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
	): string {
		return computeDefaultSessionDir(cwd, storage, getSessionsDir(agentDir));
	}

	/** Resolve and migrate the default directory without blocking on directory enumeration. */
	static getDefaultSessionDirAsync(
		cwd: string,
		agentDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
	): Promise<string> {
		return computeDefaultSessionDirAsync(cwd, storage, getSessionsDir(agentDir));
	}

	/**
	 * Create a new session.
	 * @param cwd Working directory (stored in the session header)
	 * @param sessionDir Optional session directory; defaults to the cwd-derived dir.
	 * @param options.sessionId Id in place of a minted one (see {@link NewSessionOptions.sessionId}).
	 */
	static create(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options?: Pick<NewSessionOptions, "sessionId">,
	): SessionManager {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const manager = new SessionManager(cwd, dir, true, storage);
		manager.#resetToNewSession(options);
		return manager;
	}

	/**
	 * Create a fresh empty session file in the default session directory for
	 * `cwd`, writing only the session header. The returned path can be passed to
	 * `setSessionFile` / `AgentSession.switchSession` when a caller explicitly
	 * needs a brand-new persisted session at a cwd-derived path.
	 */
	static createEmptySessionFile(cwd: string, storage: SessionStorage = new FileSessionStorage()): string {
		const sessionDir = SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const id = mintSessionId();
		const timestamp = nowIso();
		const header: SessionHeader = {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id,
			timestamp,
			cwd: path.resolve(cwd),
		};
		const file = path.join(sessionDir, `${fileSafeTimestamp(timestamp)}_${id}.jsonl`);
		storage.writeTextSync(file, `${serializeTitleSlot({ updatedAt: timestamp })}${JSON.stringify(header)}\n`);
		return file;
	}

	/**
	 * Fork a session into the current project directory: copy history from another
	 * session file while creating a fresh session file in this sessionDir.
	 *
	 * `options.sessionFile` pins the new session's file path (default: an
	 * auto-named `<timestamp>_<id>.jsonl` in `sessionDir`). Artifacts are copied
	 * recursively by default; nested agents that deliberately share their parent's
	 * artifact root may disable this with `copyArtifacts: false`.
	 */
	static async forkFrom(
		sourcePath: string,
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options?: {
			/** What made the copy (see {@link SessionHeader.forkTrigger}); default `fork`. */
			trigger?: SessionForkTrigger;
			copyArtifacts?: boolean;
			suppressBreadcrumb?: boolean;
			sessionFile?: string;
			resetInheritedCost?: boolean;
			repairInterruptedTail?: boolean;
			/** Id of the fork in place of a minted one (see {@link NewSessionOptions.sessionId}). */
			sessionId?: string;
		},
	): Promise<SessionManager> {
		const dir = sessionDir ?? SessionManager.getDefaultSessionDir(cwd, undefined, storage);
		const manager = new SessionManager(cwd, dir, true, storage);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;

		// A missing source must fail instead of forking an empty parentless session:
		// the loader swallows ENOENT by default for fresh-session opens, so fork opts out.
		let loaded: SessionLoadResult;
		try {
			loaded = await loadSessionFile(sourcePath, storage, { throwIfMissing: true });
		} catch (err) {
			if (isEnoent(err) || isEnotdir(err)) throw new ForkSourceNotFoundError(sourcePath);
			throw err;
		}
		const sourceEntries = loaded.entries;
		const migrated = migrateToCurrentVersion(sourceEntries);
		await resolveBlobRefsInEntries(sourceEntries, manager.#blobs);

		const sourceHeader = sourceEntries.find(entry => entry.type === "session") as SessionHeader | undefined;
		const history = sourceEntries.filter(entry => entry.type !== "session") as SessionEntry[];
		const repairedUsage = normalizeLoadedUsage(history);
		if (options?.resetInheritedCost) SessionManager.#resetInheritedUsageCost(history);
		// The copy loads as the source does when nothing here changed what the source's lines hold:
		// publish those lines instead of serializing the history again. A transfer re-persists its
		// staged entries so their blobs land in this store.
		let verbatimBody: { data: Uint8Array; bytes: number } | undefined;
		const sourceSize = loaded.sourceSize;
		if (
			customSessionStorage(storage) === undefined &&
			sourceHeader &&
			typeof sourceSize === "number" &&
			!migrated &&
			loaded.malformedRecords === 0 &&
			repairedUsage === 0 &&
			!options?.resetInheritedCost &&
			options?.trigger !== "transfer"
		) {
			try {
				const data = await fs.promises.readFile(sourcePath);
				const prefixLines = loaded.titleSlot ? 2 : 1;
				verbatimBody = verbatimEntryBytes(data, sourceSize, prefixLines, history.length, history.at(-1));
			} catch {
				verbatimBody = undefined;
			}
		}
		manager.#resetToNewSession(
			{
				parentSession: sourceHeader?.id,
				forkTrigger: options?.trigger ?? "fork",
				providerPromptCacheKey: SessionManager.getInheritedProviderPromptCacheKey(sourceHeader),
				taskPromptCacheKey: sourceHeader?.taskPromptCacheKey,
				sessionId: options?.sessionId,
			},
			options?.sessionFile,
		);
		manager.#header.title = sourceHeader?.title;
		manager.#header.titleSource = sourceHeader?.titleSource;
		// A reset makes everything copied the parent's; a plain copy keeps the source's own inherited prefix.
		manager.#header.inheritedThroughEntryId = options?.resetInheritedCost
			? history.at(-1)?.id
			: inheritedPrefixEnd(sourceHeader?.inheritedThroughEntryId, history);
		manager.#additionalDirectories = (sourceHeader?.additionalDirectories ?? []).filter(d => d !== path.resolve(cwd));
		manager.#header.additionalDirectories =
			manager.#additionalDirectories.length > 0 ? manager.#additionalDirectories : undefined;
		manager.#sessionName = manager.#header.title;
		manager.#titleSource = manager.#header.titleSource;
		manager.#titleUpdatedAt = nowIso();
		manager.#hasTitleSlot = true;
		manager.#entries = history;
		manager.#index.rebuild(history);
		// Sanitizing bumps the revision, which voids the copy; the repaired tail serializes after it.
		if (verbatimBody) {
			manager.#verbatimEntryLines = {
				...verbatimBody,
				entries: history,
				entryCount: history.length,
				lastEntry: history.at(-1),
				revision: manager.#bodyRevision,
			};
		}
		manager.sanitizeLoadedOpenAIResponsesReplayMetadata();
		if (options?.repairInterruptedTail) {
			SessionManager.#repairForkedInterruptedTail(history, manager.#index.pathTo());
			manager.#index.rebuild(history);
		}
		manager.#forceFileCreation = true;
		try {
			await manager.#rewriteAtomically();
		} finally {
			manager.#verbatimEntryLines = undefined;
		}
		if (options?.copyArtifacts !== false) {
			await copySessionArtifacts(sourcePath, manager.#sessionFile!);
		}
		return manager;
	}

	/**
	 * Zero the monetary attribution (cost, credits, premium requests) on the
	 * forked history's assistant turns and completed `task` results, in place.
	 *
	 * A tan fork is a fresh agent that inherits the parent's transcript purely
	 * for context; its spend must reflect only its own work. Session cost is
	 * derived by summing `usage.cost` over the transcript, so without this the
	 * clone's Agent Hub row would open at the parent's entire accumulated cost.
	 * Token counts are left intact — compaction anchors and context math depend
	 * on them — since only billing attribution is inherited, not context size.
	 */
	static #resetInheritedUsageCost(history: SessionEntry[]): void {
		for (const entry of history) {
			resetUsageCost(entryUsage(entry));
			if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "task") {
				resetTaskResultBilling(entry.message.details);
			}
		}
	}

	/**
	 * Pair unresolved calls on the fork's active branch with diagnostic results.
	 *
	 * Forks can be taken while the source parent is still running. A result that
	 * arrives later is only present in that parent's history, so the child must
	 * preserve an unknown outcome instead of asserting the tool never ran.
	 *
	 * A source whose process exit follows its last message is no longer running;
	 * it keeps the resume recovery instead: startup warns about the pending
	 * calls, then pairs them with process-exit results and the interrupted-turn
	 * abort record.
	 *
	 * Sibling branches are excluded: only the root-to-active-leaf path is copied.
	 */
	static #repairForkedInterruptedTail(history: SessionEntry[], branch: readonly SessionEntry[]): void {
		const leaf = branch.at(-1);
		if (!leaf || sessionExitFollowsLastMessage(branch)) return;
		const results = createInterruptedToolResults(branch, "fork");
		if (results.length === 0) return;
		const usedIds = new Set(history.map(entry => entry.id));
		let parentId = leaf.id;
		for (const result of results) {
			const id = generateId(usedIds);
			usedIds.add(id);
			const entry: SessionMessageEntry = {
				type: "message",
				id,
				parentId,
				timestamp: nowIso(),
				runtime: currentRuntimeIdentity(),
				message: result,
			};
			history.push(entry);
			parentId = id;
		}
	}

	/**
	 * Open a specific session file.
	 * @param sessionDir Optional dir for /new or /branch; defaults to the file's parent.
	 * @param options.initialCwd Cwd to use when the file is empty or missing.
	 * @param options.throwIfMissing Propagate ENOENT instead of creating a new session at a missing path.
	 * @param options.parentSession Parent session file recorded when the file is empty or missing.
	 */
	static async open(
		filePath: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options?: {
			initialCwd?: string;
			parentSession?: string;
			/** What created a new session at a missing path from `parentSession`. */
			forkTrigger?: SessionForkTrigger;
			suppressBreadcrumb?: boolean;
			throwIfMissing?: boolean;
		},
	): Promise<SessionManager> {
		const probed = await loadSessionFile(filePath, storage, { throwIfMissing: options?.throwIfMissing });
		const header = probed.entries.find(entry => entry.type === "session") as SessionHeader | undefined;
		// Resume into the session's recorded cwd only when it is verifiably
		// accessible. A deleted or permission-blocked (macOS TCC denial) project
		// dir would make the constructor's #cwd — and the `setProjectDir` chdir
		// interactive mode runs next — fail, so fall back to the launch cwd and
		// anchor /new and /branch there too, keeping the resumed session where
		// the user already is.
		const recordedCwd = header?.cwd;
		const recordedCwdUsable = !!recordedCwd && (await directoryIsEnterable(recordedCwd));
		const cwd = recordedCwdUsable ? recordedCwd : (options?.initialCwd ?? getProjectDir());
		const dir =
			sessionDir ??
			(recordedCwd && !recordedCwdUsable
				? await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage)
				: path.dirname(path.resolve(filePath)));
		const manager = new SessionManager(cwd, dir, true, storage, sessionDir === undefined ? [] : undefined);
		manager.#suppressBreadcrumb = options?.suppressBreadcrumb === true;
		// Freshness gate for fail-closed callers (revive): the cwd probe above
		// yields, so re-read after it and adopt only the fresh snapshot. A
		// transcript deleted, truncated, or replaced mid-probe then fails
		// closed here (ENOENT / holds-no-entries, without minting) instead of
		// reviving stale history. Other callers keep the single probe read.
		const loaded = options?.throwIfMissing
			? await loadSessionFile(filePath, storage, { throwIfMissing: true })
			: probed;
		await manager.#setSessionFile(filePath, loaded, {
			throwIfMissing: options?.throwIfMissing,
			newSession: { parentSession: options?.parentSession, forkTrigger: options?.forkTrigger },
		});
		return manager;
	}

	/**
	 * Whether `session` is filed under `cwd` (its cwd-derived session directory,
	 * or a worktree sibling's) while the directory it recorded no longer exists:
	 * a `/wt` worktree removed since, or the project folder moved or renamed.
	 * Such a session belongs to `cwd`; resume it through {@link openRelocated},
	 * its own directory cannot be entered. A custom `--session-dir` is shared
	 * across projects, so filing there proves nothing.
	 * @param sessionDir `cwd`'s session directory; defaults to the cwd-derived one.
	 */
	static async isStrandedIn(
		session: Pick<SessionInfo, "path" | "cwd">,
		cwd: string,
		sessionDir?: string,
		settings?: Settings,
	): Promise<boolean> {
		if (!session.cwd || !(await directoryIsMissing(session.cwd))) return false;
		const dir = path.resolve(sessionDir ?? SessionManager.getDefaultSessionDir(cwd));
		const home = path.resolve(path.dirname(session.path));
		if (home === dir) return resolveManagedSessionRoot(dir, cwd) !== undefined;
		return (await worktreeSessionDirs(cwd, dir, { settings, stranded: true })).some(
			sibling => path.resolve(sibling) === home,
		);
	}

	/**
	 * Open a session whose recorded directory `recordedCwd` is gone and move it,
	 * artifacts included, into `cwd` so it resumes from there.
	 * @param sessionDir Target session directory; defaults to `cwd`'s.
	 * @throws {SessionMoveRefusedError} when another live omp process writes the session.
	 */
	static async openRelocated(
		sessionPath: string,
		recordedCwd: string,
		cwd: string,
		sessionDir?: string,
	): Promise<SessionManager> {
		// Anchor at the missing recorded cwd: `open` otherwise falls back to the
		// launch cwd, which would make the `moveTo` below a no-op whenever the move
		// target equals it. moveTo never chdirs, so the stale cwd is only the
		// relocation source, not a directory we enter.
		const manager = await SessionManager.open(sessionPath, sessionDir, undefined, { initialCwd: recordedCwd });
		try {
			await manager.moveTo(cwd, sessionDir);
		} catch (error) {
			await manager.close();
			throw error;
		}
		return manager;
	}

	/**
	 * Lock-free peek for cold subagent revival: returns the recorded working
	 * directory (session header) and the latest `session_init` contract (system
	 * prompt / tools / output schema) WITHOUT taking the single-writer lock that
	 * {@link open} acquires — the caller re-opens for the actual revive. Returns
	 * null when the file can't be read; `init` is null for files written before
	 * `session_init` was recorded (no faithful contract to rebuild from).
	 */
	static async peekSessionInit(
		filePath: string,
		storage: SessionStorage = new FileSessionStorage(),
	): Promise<{
		cwd: string;
		init: PersistedSessionInit | null;
	} | null> {
		let header: SessionHeader | undefined;
		const initEntries: FileEntry[] = [];
		const visit = (entry: FileEntry): void => {
			if (entry.type === "session") {
				header ??= entry;
				return;
			}
			if (entry.type === "session_init") initEntries.push(entry);
		};

		try {
			await visitEntriesFromFile(filePath, visit, storage);
		} catch {
			return null;
		}
		// A missing, empty, or invalid file has no usable session.
		if (!header) return null;
		return {
			cwd: header.cwd ?? getProjectDir(),
			init: extractSessionInit(initEntries),
		};
	}
	/**
	 * Continue the most recent session, or create a new one if none exists.
	 * A session another live omp process writes
	 * ({@link SessionStorage.isSessionOwnedElsewhere}) is passed over for the
	 * newest one in the directory nobody else writes; resuming it would
	 * duplicate the running conversation into a sibling on the first write.
	 *
	 * When the chosen session's conversation went on in another file (it moved
	 * off its file; see `findSessionContinuation`), this opens the copy to
	 * resume instead and reports it to `onSessionContinuation`. The session the
	 * terminal's record of its last session names was chosen, as a file named
	 * to `--resume` is, so it is kept when it has turns its continuation lacks
	 * ({@link findSessionContinuation}). Without that record the pick goes by
	 * file time, and a process writes its exit record or an idle cache refresh
	 * long after its last turn, so the pick can be any copy
	 * ({@link findRecentSessionContinuation}).
	 */
	static async continueRecent(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		options: { onSessionContinuation?: (continuation: SessionContinuation) => void } = {},
	): Promise<SessionManager> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const resolvedCwd = path.resolve(cwd);
		const breadcrumb = await readTerminalBreadcrumbEntry();
		let chosenSession: string | null | undefined;

		if (breadcrumb?.fresh && !breadcrumb.exists) {
			// A lazy fresh-session boundary whose JSONL was never materialized
			// (for example, initial creation followed by exit before any assistant
			// output). In its own cwd, honor the boundary rather than falling back to
			// findMostRecentNonEmptySession(), which would resurrect an older
			// transcript. From another cwd it names no transcript to resume or
			// relocate, so this cwd's newest session wins.
			// Explicit newSession() boundaries are materialized before it returns so
			// this remains correct even when the relaunch has a different terminal id.
			if (
				path.resolve(breadcrumb.cwd) === resolvedCwd &&
				(!sessionDir || pathIsWithin(dir, path.dirname(breadcrumb.sessionFile)))
			) {
				const manager = new SessionManager(cwd, dir, true, storage);
				manager.#resetToNewSession();
				return manager;
			}
		} else if (breadcrumb) {
			// Recover stale crumbs: a subagent open (pre-fix) may have pointed this
			// terminal's breadcrumb at an artifact child; resume the parent instead.
			breadcrumb.sessionFile = resolveBreadcrumbToInteractiveRoot(breadcrumb.sessionFile);
			const breadcrumbCwd = path.resolve(breadcrumb.cwd);
			if (breadcrumbCwd === resolvedCwd) {
				if (!sessionDir || pathIsWithin(dir, breadcrumb.sessionFile)) {
					chosenSession = breadcrumb.sessionFile;
				}
			} else {
				// The terminal's last session started in a different cwd. Re-root only
				// when that cwd is gone *and* this location is the same directory
				// inode (a worktree move/rename). A missing path alone is not a move.
				// When an explicit sessionDir is reused across the move, the stale
				// breadcrumb file may be the newest entry there; prefer a genuine
				// current-cwd session.
				let newestInTargetDir = await findMostRecentNonEmptySession(dir, storage);
				const breadcrumbFile = path.resolve(breadcrumb.sessionFile);
				const breadcrumbCwdMissing = !fs.existsSync(breadcrumbCwd);
				const newestIsBreadcrumb = newestInTargetDir ? path.resolve(newestInTargetDir) === breadcrumbFile : false;
				let currentProjectAlreadyHasSession = false;

				if (breadcrumbCwdMissing && newestIsBreadcrumb) {
					const localSession = (await SessionManager.list(cwd, dir, storage)).find(
						session =>
							path.resolve(session.path) !== breadcrumbFile &&
							session.cwd &&
							path.resolve(session.cwd) === resolvedCwd &&
							!isEmptySession(session),
					);
					if (localSession) {
						newestInTargetDir = localSession.path;
						currentProjectAlreadyHasSession = true;
					}
				}

				const candidateForMove =
					breadcrumbCwdMissing &&
					(newestInTargetDir === null || (newestIsBreadcrumb && !currentProjectAlreadyHasSession));
				// Absence of the recorded cwd is not a move: deleted, unmounted, and
				// offline paths also fail existsSync. Only re-root when the continue
				// cwd is the same directory inode the breadcrumb recorded — a rename.
				// Cross-filesystem `mv` (new inode) is intentionally not a re-root.
				const looksLikeMovedProject =
					candidateForMove && hasPositiveMovedProjectEvidence(breadcrumb.cwdIdentity, resolvedCwd);
				if (looksLikeMovedProject) {
					logger.warn("Re-rooting moved session", { from: breadcrumbCwd, to: resolvedCwd });
					// Anchor at the gone breadcrumb cwd so the moveTo below relocates the
					// session: open() now falls back to the launch cwd for a missing
					// recorded cwd, which would no-op moveTo when it equals `cwd`.
					// The breadcrumb names this session, as a file named to `--resume` is named.
					const continuation = await findSessionContinuation(breadcrumb.sessionFile, storage);
					const manager = await SessionManager.open(
						continuation?.session.path ?? breadcrumb.sessionFile,
						undefined,
						storage,
						{ initialCwd: breadcrumbCwd },
					);
					try {
						await manager.moveTo(cwd, sessionDir);
						if (continuation) options.onSessionContinuation?.(continuation);
						return manager;
					} catch (err) {
						if (!(err instanceof SessionMoveRefusedError)) throw err;
						// Another live omp process still writes the session (the
						// project was renamed under it): leave it there and continue
						// as if no move were possible.
						logger.warn("Not re-rooting moved session: it is open in another omp process", {
							from: breadcrumbCwd,
							to: resolvedCwd,
						});
						await manager.close();
					}
				} else if (candidateForMove) {
					logger.warn(
						"Not relocating session: project directory is unavailable and there is no evidence it moved here",
						{ from: breadcrumbCwd, to: resolvedCwd },
					);
				}

				chosenSession = newestInTargetDir;
			}
		}

		/** The copy of `picked` to resume, or undefined while another omp process writes it. */
		const resumableCopy = async (picked: string): Promise<string | undefined> => {
			const fromBreadcrumb = !!breadcrumb && path.resolve(picked) === path.resolve(breadcrumb.sessionFile);
			const continuation = fromBreadcrumb
				? await findSessionContinuation(picked, storage)
				: await findRecentSessionContinuation(picked, storage);
			const resumable = continuation?.session.path ?? picked;
			if (storage.isSessionOwnedElsewhere?.(resumable)) {
				logger.debug("Not continuing a session another omp process writes", { sessionFile: resumable });
				return undefined;
			}
			if (continuation) options.onSessionContinuation?.(continuation);
			return resumable;
		};

		let resumed = chosenSession ? await resumableCopy(chosenSession) : undefined;
		// Nothing picked yet, or another process writes the pick: the newest
		// session nobody else writes. `null` means the directory holds none.
		if (resumed === undefined && chosenSession !== null) {
			const skipped = chosenSession ? path.resolve(chosenSession) : undefined;
			for (const session of await listSessions(dir, storage)) {
				if (isEmptySession(session) || path.resolve(session.path) === skipped) continue;
				resumed = await resumableCopy(session.path);
				if (resumed !== undefined) break;
			}
		}

		const manager = new SessionManager(cwd, dir, true, storage);
		if (resumed) await manager.setSessionFile(resumed);
		else manager.#resetToNewSession();
		return manager;
	}

	/**
	 * Create an in-memory session (no file persistence).
	 * @param options.sessionId Id in place of a minted one (see {@link NewSessionOptions.sessionId}).
	 */
	static inMemory(
		cwd: string = getProjectDir(),
		storage: SessionStorage = new MemorySessionStorage(),
		options?: Pick<NewSessionOptions, "sessionId">,
	): SessionManager {
		const manager = new SessionManager(cwd, "", false, storage);
		manager.#resetToNewSession(options);
		return manager;
	}

	/**
	 * List sessions for a project directory.
	 * @param sessionDir Optional dir; defaults to the cwd-derived dir.
	 */
	static async list(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
	): Promise<SessionInfo[]> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const sessions = await listSessions(dir, storage);
		return sortPinnedFirst(sessions, await loadPinnedSessionIds());
	}

	/** List all sessions across all project directories, pinned sessions first. */
	static async listAll(storage: SessionStorage = new FileSessionStorage()): Promise<SessionInfo[]> {
		const sessions = await listAllSessions(storage);
		return sortPinnedFirst(sessions, await loadPinnedSessionIds());
	}

	/**
	 * Picker-facing project listing in recency order (the picker floats pins),
	 * untitled empties dropped. Titled empties stay — a title is user intent worth resuming.
	 * Arrives in two passes: cached, title-indexed, or freshly scanned recent
	 * rows first, the full listing in `complete` (see {@link listSessionsForPicker}).
	 * By default includes the same folder in the repository's Git and ovnfs worktrees,
	 * so a session `/wt` moved stays reachable from the checkout it left.
	 * The directory scope limits the picker to its own session bucket.
	 */
	static async listForPicker(
		cwd: string,
		sessionDir?: string,
		storage: SessionStorage = new FileSessionStorage(),
		worktreeScope: "directory" | "repo" = "repo",
		settings?: Settings,
	): Promise<PickerListing> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const [pinned, siblingDirs] = await Promise.all([
			loadPinnedSessionIds(),
			worktreeScope === "repo" ? worktreeSessionDirs(cwd, dir, { settings }) : [],
		]);
		return listSessionsForPicker(dir, storage, pinned, siblingDirs);
	}

	/** Picker-facing cross-project listing, same rules and passes as {@link listForPicker}. */
	static async listAllForPicker(storage: SessionStorage = new FileSessionStorage()): Promise<PickerListing> {
		return listAllSessionsForPicker(storage, await loadPinnedSessionIds());
	}
}

/** True when already-loaded entries carry at least one real user/assistant message. */
export function hasConversationalHistory(entries: readonly FileEntry[]): boolean {
	return entries.some(e => e.type === "message" && (e.message.role === "user" || e.message.role === "assistant"));
}

/**
 * Latest persisted `session_init` contract among already-loaded entries, or
 * null when the transcript carries none.
 */
export function extractSessionInit(entries: readonly FileEntry[]): PersistedSessionInit | null {
	let init: PersistedSessionInit | null = null;
	for (const entry of entries) {
		if (entry.type !== "session_init") continue;
		init = {
			systemPrompt: typeof entry.systemPrompt === "string" ? [entry.systemPrompt] : entry.systemPrompt,
			task: entry.task,
			tools: entry.tools,
			mountedTools: entry.mountedTools,
			agent: entry.agent,
			modelRole: entry.modelRole,
			resolvedModel: entry.resolvedModel,
			...(entry.perCallModel ? { perCallModel: true } : undefined),
			perCallModelIdentity: entry.perCallModelIdentity,
			perCallThinkingLevel: entry.perCallThinkingLevel,
			...(entry.taskEffortCeiling ? { taskEffortCeiling: true } : undefined),
			retryFallback: entry.retryFallback,
			readOnly: entry.readOnly,
			outputSchema: entry.outputSchema,
			outputSchemaMode: entry.outputSchemaMode,
			restrictToolNames: entry.restrictToolNames,
			mcpServers: entry.mcpServers,
			readSummarize: entry.readSummarize,
			memory: entry.memory,
			skills: entry.skills,
			hiddenSkills: entry.hiddenSkills,
			spawns: entry.spawns,
			advisor: entry.advisor,
			isolated: entry.isolated,
			...(entry.compactionThreshold !== undefined ? { compactionThreshold: entry.compactionThreshold } : undefined),
			...(entry.cacheRetention !== undefined ? { cacheRetention: entry.cacheRetention } : undefined),
			...(entry.workPoolYieldItems !== undefined ? { workPoolYieldItems: entry.workPoolYieldItems } : undefined),
			...(entry.parentToolCallId !== undefined ? { parentToolCallId: entry.parentToolCallId } : undefined),
			...(entry.context !== undefined ? { context: entry.context } : undefined),
		};
	}
	return init;
}

/**
 * If the current session was created by `/move` and contains no real
 * user/assistant messages, delete it so empty move sessions don't accumulate.
 */
export async function cleanupEmptyMoveSession(
	sessionManager: SessionManager,
	movedFromEmptySessionFile: string | undefined,
): Promise<void> {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !movedFromEmptySessionFile) return;
	if (path.resolve(sessionFile) !== path.resolve(movedFromEmptySessionFile)) return;
	if (hasConversationalHistory(sessionManager.getEntries())) return;
	try {
		await sessionManager.dropSession(sessionFile);
	} catch (err) {
		logger.warn("Failed to clean up empty move session", { sessionFile, error: String(err) });
	}
}
