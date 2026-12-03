import type { Settings } from "../config/settings";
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
	logger,
	pathIsWithin,
	spillIdOfFileName,
	stringifyJson,
	toError,
	withLoopPhase,
} from "@oh-my-pi/pi-utils";
import { isTaskToolDetails } from "../task/task-details";
import { isUserRequestEntry } from "./transcript/transcript-entry";
import { type AiuCall, callAiu, sessionAiu } from "./aiu-billing";
import type { SessionTreePosition } from "../modes/view-model/status-line/host";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { moveFileAcrossDevices } from "../utils/atomic-file";
import { hasAnnotationDraftsSync } from "../extensibility/custom-commands/bundled/annotate/draft-store";
import { resolveLocalRoot } from "../internal-urls/local-root";
import { ArtifactManager, type ArtifactManagerApi } from "./artifacts";
import { type BlobPutOptions, type BlobPutResult, BlobStore, lazyImageDataSync } from "./blob-store";
import type { CompactionMethod } from "./compaction-methods";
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
	buildSessionContext,
	type SessionContext,
	snapcompactHistoryBlockOptions,
} from "./session-context";
import {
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
	type PickerListing,
	resolveExplicitSessionId,
	type SessionContinuation,
	type SessionInfo,
} from "./session-listing";
import {
	loadEntriesFromFile,
	loadSessionFile,
	normalizeAssistantUsage,
	parseSessionContent,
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
import { forgetExternalizedImages, prepareEntryForPersistence } from "./session-persistence";
import { loadPinnedSessionIds, sortPinnedFirst } from "./session-pins";
import {
	defaultSessionStorage,
	FileSessionStorage,
	MemorySessionStorage,
	type SessionStorage,
	type SessionStorageWriter,
	SessionWriteConflictError,
} from "./session-storage";
import { type SessionTitleUpdate, serializeTitleSlot } from "./session-title-slot";
import {
	copyTranscriptTree,
	moveTranscriptTree,
	restoreTranscripts,
	type TranscriptPlacement,
} from "./session-transcript-tree";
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

/** A fresh session id. */
export function mintSessionId(): string {
	return Bun.randomUUIDv7();
}

/**
 * `moveTo` refused and left the session where it was: another live omp
 * process writes the session, or the session file at the destination, or
 * another client of a shared store wrote a destination key during the move.
 */
export class SessionMoveRefusedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionMoveRefusedError";
	}
}

/**
 * A refusing rename's `EEXIST` as the refusal it is: a destination key the
 * move would replace is taken, by a row another client of the shared store
 * wrote or one that was there before. Called once the move rolled back, so
 * nothing moved.
 */
function refusedByTakenKey(err: unknown): unknown {
	if (!isEexist(err)) return err;
	return new SessionMoveRefusedError(
		`Cannot move session: "${err.path}" is already taken, so moving there would replace it. Nothing was moved.`,
	);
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

/**
 * Copy a session's artifact directory to another session, matching interactive
 * `/fork`. Never overwrites: a destination file written while the copy runs
 * (a session that already moved and kept working) wins over the source's copy.
 * The directory on disk holds tool artifacts; the subagent transcripts nested
 * in it are copied through `storage`, which holds them as rows under
 * `session.storage: sql` (under file storage the directory copy already
 * placed them, and the storage pass finds nothing left to do). Failures are
 * logged, never thrown.
 */
export async function copySessionArtifacts(
	sourceSessionFile: string,
	destinationSessionFile: string,
	storage: SessionStorage = defaultSessionStorage(),
): Promise<void> {
	// Tool artifacts sit beside the journal's real name: a session reached
	// through a symlink keeps them next to the link's target, not next to the
	// link.
	let realSource = sourceSessionFile;
	try {
		realSource = await fs.promises.realpath(sourceSessionFile);
	} catch {}
	const sourceArtifactsDir = artifactsDirectoryFor(realSource);
	// A key-indexed storage keys a transcript by the path the session was
	// opened under, and the local filesystem's opinion of that path is not its
	// key: resolving a same-named local symlink would look the children up
	// under a path the store has never heard of and copy none of them. Only
	// file storage, whose transcripts really are files beside the real name,
	// follows the link.
	const storedSourceArtifactsDir =
		storage instanceof FileSessionStorage ? sourceArtifactsDir : artifactsDirectoryFor(sourceSessionFile);
	const destinationArtifactsDir = artifactsDirectoryFor(destinationSessionFile);
	if (!sourceArtifactsDir || !storedSourceArtifactsDir || !destinationArtifactsDir) return;
	if (path.resolve(storedSourceArtifactsDir) === path.resolve(destinationArtifactsDir)) return;
	if (path.resolve(sourceArtifactsDir) !== path.resolve(destinationArtifactsDir)) {
		try {
			if ((await fs.promises.stat(sourceArtifactsDir)).isDirectory()) {
				// Create the destination first and merge into it: Bun's `cp` fails with
				// EEXIST when another writer (the moved session's artifact manager,
				// `local://`) creates the directory while the copy is starting.
				await fs.promises.mkdir(destinationArtifactsDir, { recursive: true });
				await fs.promises.cp(sourceArtifactsDir, destinationArtifactsDir, {
					recursive: true,
					force: false,
					errorOnExist: false,
				});
			}
		} catch (error) {
			if (!isEnoent(error)) {
				logger.warn("Failed to copy session artifacts", {
					sourceArtifactsDir,
					destinationArtifactsDir,
					error: toError(error).message,
				});
			}
		}
	}
	try {
		// A key-indexed storage keeps the session's draft as a row beside the
		// transcripts; under file storage the directory copy above carried it.
		await copyTranscriptTree(
			storage,
			storedSourceArtifactsDir,
			destinationArtifactsDir,
			storage instanceof FileSessionStorage ? "*.jsonl" : "*",
			// The stranding policy is the storage family's default: a fork
			// whose source tree holds a directory this process cannot read
			// still carries every child it can reach.
		);
	} catch (error) {
		logger.warn("Failed to copy subagent transcripts", {
			sourceArtifactsDir: storedSourceArtifactsDir,
			destinationArtifactsDir,
			error: toError(error).message,
		});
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
export function resolveBreadcrumbToInteractiveRoot(sessionFile: string, storage: SessionStorage): string {
	let current = path.resolve(sessionFile);
	// Walk up while the containing dir is itself a session's artifacts dir
	// (`<dir>.jsonl` is held by the storage). Capped to defend against
	// pathological layouts.
	for (let depth = 0; depth < 8; depth++) {
		const parentSessionFile = `${path.dirname(current)}.jsonl`;
		if (!storage.existsSync(parentSessionFile)) return current;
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
function normalizeLoadedUsage(entries: SessionEntry[]): number {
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
	#branchCache: { leaf: string | null | undefined; generation: number; branch: SessionEntry[] } | undefined;
	/**
	 * Ids of the entries whose subtree holds a user turn ({@link isUserRequestEntry}): the
	 * branches a fork counts. Recovery paths that drop a failed reply branch the
	 * session too, but leave no user turn behind, so they never read as forks.
	 */
	#withUserTurn = new Set<string>();
	#treePositionMemo: { generation: number; position: SessionTreePosition | undefined } | undefined;
	/** Compactions counted over `branch` (a branch memo) up to `scanned`: an append to the leaf scans one entry. */
	#compactionMemo: { branch: readonly SessionEntry[]; scanned: number; count: number } | undefined;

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

interface SessionManagerStateSnapshot {
	cwd: string;
	sessionDir: string;
	sessionStorageDirs: readonly string[];
	sessionId: string;
	sessionName: string | undefined;
	titleSource: SessionTitleSource | undefined;
	sessionFile: string | undefined;
	expectedDiskSize: number | null;
	titleUpdatedAt: string;
	hasTitleSlot: boolean;
	onDisk: boolean;
	needsRewrite: boolean;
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

/** What a write-conflict recovery read back: the stored journal, and the ids of the entries it adopted from it. */
interface ReadBack {
	content: string;
	adopted: ReadonlySet<string>;
}

interface AtomicEntryBatch {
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
	revision: number;
	/** Serialized title slot and header lines. */
	prefix: string;
}

/**
 * A full rewrite whose body is not the journal as it stands: `serialize` builds it from the journal on each publish
 * pass, and `landed` applies it to memory in the same step as the store confirms that body (or a read-back shows it
 * landed). A rewrite that does not land leaves memory as it was.
 */
interface StagedRewrite {
	serialize(): SessionFileBody;
	landed(): void;
}

/** How `SessionManager.#runFencedAtomicRewrite` runs; each field is off when left out. */
interface FencedRewriteOptions {
	/** A queued write's conflict recovery: the rewrite's own conflicts recover the same way. */
	queuedRecovery?: boolean;
	/**
	 * The rewrite stands in for a write that failed and latched its error (a queued write's recovery, a title change's
	 * fallback): once its body lands, that error is over and is cleared while the fence still holds.
	 */
	clearsDiskError?: boolean;
	/** A body other than the journal as it stands (see {@link StagedRewrite}). */
	staged?: StagedRewrite;
}

/** The ids and stamp a discard's new entries take, fixed once so every publish pass writes the same entries. */
interface DiscardIds {
	usageId: string;
	markerId: string;
	timestamp: string;
	runtime: RuntimeIdentity;
}

/**
 * A discard's journal (see `SessionManager.discardEntryDurably`): its entries in order, the ones it adds, its branch
 * marker, and the entry it removes (none when the subtree stays off-branch).
 */
interface DiscardPlan {
	entries: SessionEntry[];
	added: SessionEntry[];
	markerId: string;
	removedId: string | undefined;
}

/**
 * What a discard knows from its call: the entry, the leaf then, and the entries this manager records while it is in
 * flight, which follow its marker (see `SessionManager.discardEntryDurably`).
 */
interface DiscardScope {
	entryId: string;
	leafAtCall: string | null;
	/** The entries this manager recorded since this discard was called; filled while it is in flight. */
	recorded: Set<string>;
}

/**
 * One full-file serialization: title slot, header, and entry lines in file
 * order plus their total UTF-8 byte length. Kept as lines so the file backend
 * streams them instead of materializing one string the size of the session.
 */
interface SessionFileBody {
	lines: string[];
	bytes: number;
	stamp: SessionBodyStamp;
}

/** Whether `text` is exactly the concatenation of `lines`, compared without building it. */
function textMatchesLines(text: string, lines: readonly string[]): boolean {
	let offset = 0;
	for (const line of lines) {
		if (!text.startsWith(line, offset)) return false;
		offset += line.length;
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
		super(
			[operationError, ...recoveryErrors],
			`Session persistence is indeterminate after "${operationError.message}" and authoritative repair failed.`,
		);
		this.name = "SessionPersistenceIndeterminateError";
		this.operationError = operationError;
		this.recoveryErrors = [...recoveryErrors];
	}
}

/**
 * This session moved to a new file and keeps saving there. Not a failure:
 * nothing is latched. Delivered through {@link SessionManager.onPersistenceNotice}.
 */
export interface SessionPersistenceNotice {
	/**
	 * `"open-elsewhere"`: another live omp process wrote `from` first and still
	 * has it open, so this process saves its entries elsewhere instead of mixing
	 * them into that file. `"replaced"`: `from` changed on disk and no longer
	 * reads as this session's journal, so it is left untouched. `"contested"`:
	 * a writer without the ownership lease kept changing `from` through every
	 * read-back-and-retry pass, so this session stops racing it.
	 */
	reason: "open-elsewhere" | "replaced" | "contested";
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
	#sessionFile: string | undefined;
	#header!: SessionHeader;
	#titleUpdatedAt = "";
	#hasTitleSlot = true;
	#entries: SessionEntry[] = [];
	#index = new SessionEntryIndex();

	/** File reflects all current entries; appends can go incrementally. */
	#fileIsCurrent = false;
	/** In-memory entries diverged from disk (load-migration/sanitize) → next persist must full-rewrite. */
	#rewriteRequired = false;
	/** Malformed records the loader skipped for the current session file; reported by `/dump anon`. */
	#loadedMalformedRecords = 0;
	/** Byte length this manager last loaded or durably wrote; `null` means the path was absent. */
	#expectedDiskSize: number | null = null;
	/**
	 * Generation of the latest deferred publish queued on a `defersSyncPublish`
	 * backend. A deferred-rewrite confirmation older than the latest queued
	 * publish is stale (the backend no longer holds its body) and must record
	 * nothing (rvEW).
	 */
	#deferredPublishGen = 0;
	/**
	 * Path of the latest deferred publish while the backend has neither
	 * confirmed nor rejected it. A synchronous rewrite of that path queues
	 * nothing meanwhile: it could only carry the last confirmed size, which
	 * the store's queue-time check rejects against this manager's own
	 * queued body. The publish's confirmation re-issues the transcript
	 * instead, carrying the size the backend confirmed; an atomic rewrite
	 * waits for that confirmation before taking its size.
	 */
	#unconfirmedPublishPath: string | undefined;
	/**
	 * A deferred publish's confirmation arrived after {@link seal} and found
	 * the transcript had outgrown the body it confirmed. The seal refuses the
	 * re-issue that confirmation owes, so {@link close} publishes the
	 * transcript once its drain settles.
	 */
	#closeOwesPublish = false;
	/** The latest recovery of a write conflict a deferred-publish store reported for a queued write (see {@link #recoverQueuedConflict}). */
	#queuedConflictRecovery: Promise<void> | undefined;
	/**
	 * Set from the moment a queued write's conflict is taken over until that recovery's own work ends: while it is set,
	 * another conflict joins it and no full write starts (the recovery publishes every entry memory holds).
	 */
	#queuedConflictPending = false;
	/**
	 * Publishes refused because another writer changed the file, since the last publish that landed; at the bound the
	 * session moves off as contested.
	 */
	#queuedConflictRecoveries = 0;
	/** The files this manager moved off, so a conflict a write to one reports retries at the sibling it went on in. */
	readonly #movedOffFrom = new Set<string>();
	/** Write conflicts a recovery took over: the store's drain reports them again, and they are no failure. */
	readonly #takenOverConflicts = new WeakSet<Error>();
	/** Lazy gate crossed (ensureOnDisk / loaded file): every entry must persist from now on. */
	#forceFileCreation = false;
	/**
	 * Armed only when this manager observed a draft sidecar lifecycle that
	 * materialized an otherwise metadata-only session file. Explicit
	 * ensureOnDisk() callers (ACP session/new, handoff) must survive close().
	 */
	#draftOnlySessionCleanupArmed = false;
	/**
	 * The discards in flight, each with the entries recorded since it was called (see {@link discardEntryDurably}).
	 * Each call adds its own scope and removes only that one, so an overlapping discard keeps recording.
	 */
	#discardsInFlight = new Set<DiscardScope>();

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
	/** Sealed by {@link releaseRetainedEntries}: every later append/title/rewrite is a dropped no-op. */
	#released = false;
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
	 * The last body a fenced rewrite landed: the session file, how many entries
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
	#sessionFileRelocating: { source: string; dest: string; copying?: boolean } | null = null;
	/** Atomic entry batch currently staged for a full-file commit. */
	#atomicEntryBatch: AtomicEntryBatch | undefined;

	#artifactManager: ArtifactManager | null = null;
	#artifactManagerLocalRoot: string | null = null;
	#adoptedArtifactManager: ArtifactManagerApi | null = null;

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
	#sessionClaim: { sessionId: string; release: (() => void) | undefined } | undefined;
	/**
	 * The background artifact copy a move or branch to `sessionFile` started (see
	 * {@link #moveOffSessionFile}, {@link createBranchedSession}). Never rejects.
	 */
	#pendingArtifactCopy: { sessionFile: string; done: Promise<void> } | undefined;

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

		if (persist && sessionDir) this.#storage.ensureDirSync(this.#sessionDir);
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
		// A queued write's conflict a recovery took over is no failure (see #recoverQueuedConflict).
		if (errorLike instanceof Error && this.#takenOverConflicts.has(errorLike)) return errorLike;
		const error = toError(errorLike);
		if (!this.#diskFailure) this.#diskFailure = error;
		// A line that failed to land leaves its blob refs unreferenced on disk,
		// so the next persist must re-check those blobs instead of trusting the memo.
		forgetExternalizedImages(this.#blobs);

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
	#claimSession(options?: { draftCwd?: string; draftDirectories?: readonly string[] }): void {
		const sessionId = this.#sessionId;
		const sessionFile = this.#sessionFile;
		if (!this.#persist || !sessionFile || !this.#storage.claimSession) return;
		const current = this.#sessionClaim;
		if (current?.sessionId === sessionId && current.release) return;
		if (current && current.sessionId !== sessionId) current.release?.();
		// The storage also checks that the path still holds this session: if
		// another session was moved onto it, the claim fails and the next write
		// moves this session to a sibling instead of appending into that journal.
		this.#sessionClaim = {
			sessionId,
			release: this.#storage.claimSession(sessionId, sessionFile, options) ?? undefined,
		};
	}

	/**
	 * Whether another live omp process owns this session, claiming it first
	 * when it is free. A non-owner never writes the session's file: its next
	 * write moves this session to a sibling with a new id instead, so two
	 * processes never mix their entries in one journal and the owner's full
	 * rewrites never race the other process's appends.
	 */
	#sessionOwnedElsewhere(): boolean {
		if (this.#released || this.#sessionFileRelocating) return false;
		this.#claimSession();
		const claim = this.#sessionClaim;
		return claim !== undefined && claim.sessionId === this.#sessionId && claim.release === undefined;
	}

	/**
	 * `#sessionFile` when `error` reports that it changed since this manager
	 * last wrote it, which the caller can recover from; `undefined` reports the
	 * conflict as before. A fresh file that already exists is never recovered,
	 * so a colliding sibling cannot move again. Backends that defer sync
	 * publishes also report as before: there a conflict can be this manager
	 * racing its own unconfirmed publish, not another writer, and a rewrite
	 * computed from a stale view rejects so its caller retries from a fresh
	 * load. The one exception is a write this manager queued (`queued`) on a
	 * store that recovers queued conflicts (see {@link #recoversQueuedConflicts}),
	 * also after {@link seal}: the close's owed publish is such a write.
	 */
	#conflictedSessionFile(error: unknown, queued = false): string | undefined {
		const sessionFile = this.#sessionFile;
		const recoversQueued = queued && this.#recoversQueuedConflicts();
		if (
			!(error instanceof SessionWriteConflictError) ||
			error.expectedSize === null ||
			!sessionFile ||
			path.resolve(error.path) !== path.resolve(sessionFile) ||
			!this.#persist ||
			(this.#released && !recoversQueued) ||
			this.#sessionFileRelocating ||
			(this.#storage.defersSyncPublish && !recoversQueued)
		) {
			return undefined;
		}
		return sessionFile;
	}

	/**
	 * Whether a write conflict the store reports for a write this manager
	 * queued is recovered (see {@link #recoverQueuedConflict}) rather than
	 * reported: on every store that defers sync publishes (SQL, Redis), where
	 * such a conflict left unrecovered fails every later write.
	 */
	#recoversQueuedConflicts(): boolean {
		return this.#storage.defersSyncPublish === true;
	}

	/** The entries `content` holds that this manager does not, or `undefined` when it is not this session's journal. */
	#foreignEntriesIn(content: string): SessionEntry[] | undefined {
		const { entries, invalidHeader } = parseSessionContent(content);
		const header = entries[0];
		if (invalidHeader || header?.type !== "session" || header.id !== this.#sessionId) return undefined;
		const foreign: SessionEntry[] = [];
		for (let i = 1; i < entries.length; i++) {
			const entry = entries[i] as SessionEntry;
			if (!this.#index.has(entry.id)) foreign.push(entry);
		}
		return foreign;
	}

	/**
	 * Keep the entries another writer added to `#sessionFile`, whose bytes now
	 * measure `diskSize`. They join this session's tree as a side branch (their
	 * parents are entries both writers loaded), the active leaf stays this
	 * session's, and the retried rewrite republishes them with the rest.
	 */
	#adoptForeignEntries(foreign: readonly SessionEntry[], diskSize: number): void {
		const leaf = this.#index.leafId();
		let adopted = 0;
		for (const entry of foreign) {
			// A recovery that raced this one may already have kept it.
			if (this.#index.has(entry.id)) continue;
			this.#entries.push(entry);
			this.#index.insert(entry);
			adopted++;
		}
		this.#index.setLeaf(leaf);
		this.#expectedDiskSize = diskSize;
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
		let content: string;
		try {
			content = this.#storage.readTextSync(contested);
		} catch (readError) {
			if (!isEnoent(readError)) return this.#moveOffSessionFile("replaced");
			this.#expectedDiskSize = null;
			return contested;
		}
		const foreign = this.#foreignEntriesIn(content);
		if (!foreign) return this.#moveOffSessionFile("replaced");
		resolveBlobRefsInEntriesSync(foreign, this.#blobs);
		this.#adoptForeignEntries(foreign, Buffer.byteLength(content, "utf8"));
		return contested;
	}

	/**
	 * Asynchronous {@link #recoverFromWriteConflictSync}. For a write this
	 * manager queued (`queued`, see {@link #recoverQueuedConflict}) on a
	 * backend that defers publishes it reads the file back as the store holds
	 * it (see {@link #readBack}); a read that fails there is no evidence the
	 * file holds another session, so it is thrown for the caller to report,
	 * and the file and the id stay. A conflict on a file this manager already
	 * moved off retries at the sibling it went on in. `onReadBack` receives
	 * the journal read back and the ids of the entries it adopted from it.
	 */
	async #recoverFromWriteConflict(
		error: unknown,
		recoveries: number,
		queued = false,
		onReadBack?: (back: ReadBack) => void,
	): Promise<string | undefined> {
		if (
			queued &&
			error instanceof SessionWriteConflictError &&
			this.#sessionFile &&
			this.#movedOffFrom.has(path.resolve(error.path))
		) {
			return this.#sessionFile;
		}
		const contested = this.#conflictedSessionFile(error, queued);
		if (!contested) return undefined;
		// Every path from here retries or moves off: the conflict is this recovery's, not a failure.
		if (error instanceof Error) this.#takenOverConflicts.add(error);
		if (recoveries >= MAX_WRITE_CONFLICT_RECOVERIES) return this.#moveOffSessionFile("contested");
		const epoch = this.#diskEpoch;
		let content: string;
		if (this.#storage.defersSyncPublish) {
			const stored = await this.#readBack(contested);
			if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
			if (stored === null) {
				this.#expectedDiskSize = null;
				return contested;
			}
			content = stored;
		} else {
			try {
				content = await this.#storage.readText(contested);
			} catch (readError) {
				// A synchronous rewrite during the read already recovered; retry against its result.
				if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
				if (!isEnoent(readError)) return this.#moveOffSessionFile("replaced");
				this.#expectedDiskSize = null;
				return contested;
			}
		}
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		const foreign = this.#foreignEntriesIn(content);
		if (!foreign) return this.#moveOffSessionFile("replaced");
		await resolveBlobRefsInEntries(foreign, this.#blobs);
		if (this.#diskEpoch !== epoch || this.#sessionFile !== contested) return this.#sessionFile;
		this.#adoptForeignEntries(foreign, Buffer.byteLength(content, "utf8"));
		onReadBack?.({ content, adopted: new Set(foreign.map(entry => entry.id)) });
		return contested;
	}

	/**
	 * `sessionFile` as a store that defers publishes holds it, read after the
	 * store's index is reloaded, so the content and the size a retry is
	 * checked against are the store's. The read waits for this manager's own
	 * queued writes to the file (none starts while a recovery is pending, see
	 * {@link #rewriteSynchronously}); a write conflict it reports is one of
	 * them, refused while the read waited: read again, up to
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} times. `null` when the file is
	 * gone; any other read error is thrown.
	 */
	async #readBack(sessionFile: string): Promise<string | null> {
		for (let attempt = 1; ; attempt++) {
			await this.#storage.refresh?.();
			try {
				return await this.#storage.readText(sessionFile);
			} catch (readError) {
				if (isEnoent(readError)) return null;
				if (!(readError instanceof SessionWriteConflictError) || attempt >= MAX_WRITE_CONFLICT_RECOVERIES) {
					throw readError;
				}
				this.#takenOverConflicts.add(readError);
			}
		}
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
	 *
	 * The artifact copy runs in the background so a move never blocks the turn
	 * loop on a large artifacts directory; the sibling's artifact manager waits
	 * for it before scanning ids or resolving spills, and flush/close
	 * await it. Returns the sibling.
	 */
	#moveOffSessionFile(reason: SessionPersistenceNotice["reason"]): string {
		const from = this.#sessionFile as string;
		const previousSessionId = this.#sessionId;
		const timestamp = nowIso();
		this.#sessionId = mintSessionId();
		this.#taskSiblingCandidate = undefined;
		const to = path.join(path.dirname(from), `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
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
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#pendingArtifactCopy = { sessionFile: to, done: copySessionArtifacts(from, to, this.#storage) };
		this.#movedOffFrom.add(path.resolve(from));
		this.#rememberBreadcrumb(this.#cwd, to);
		this.#claimSession();
		this.#notifyPersistenceNotice({ reason, from, to });
		return to;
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
			// The same error the store's drain reports again, for a conflict a recovery took over.
			if (err instanceof Error && this.#takenOverConflicts.has(err)) return;
			throw this.#noteDiskFailure(err);
		});
		this.#diskTail = reported.catch(() => undefined);
		return reported;
	}

	async #withAtomicPersistenceLock<T>(operation: () => Promise<T>): Promise<T> {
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

	async #drainAndCloseWriter(): Promise<void> {
		try {
			await this.#scheduleDiskWork(
				async () => {
					await this.#closeWriterHandle();
				},
				{ ignorePriorError: true, ignoreEpoch: true },
			);
		} finally {
			this.#writer = undefined;
			this.#diskTail = Promise.resolve();
		}
	}

	#closeWriterEventually(): void {
		const writer = this.#writer;
		this.#writer = undefined;
		if (writer) void writer.close().catch(() => undefined);
	}

	async #closeWriterHandle(): Promise<void> {
		const writer = this.#writer;
		if (!writer) return;
		this.#writer = undefined;
		try {
			await writer.close();
		} catch (err) {
			// A queued append's conflict a recovery took over: the writer reports it again on close.
			if (err instanceof Error && this.#takenOverConflicts.has(err)) return;
			throw err;
		}
	}

	#latchIndeterminate(operationError: Error, recoveryErrors: readonly Error[]): SessionPersistenceIndeterminateError {
		const error = new SessionPersistenceIndeterminateError(operationError, recoveryErrors);
		this.#diskFailure = error;
		forgetExternalizedImages(this.#blobs);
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
	 * `#expectedDiskSize` bookkeeping via {@link #recordFullRewrite}. The body
	 * is this manager's own transcript, so a conflict with another writer's
	 * change recovers as a queued publish's does, also on a store that defers
	 * publishes and after {@link seal} (the close's owed publish).
	 */
	async #publishAuthoritativeBody(
		sessionFile: string,
		operationError: Error,
		commitGuard?: () => boolean,
		recoveries = 0,
	): Promise<void> {
		const target =
			sessionFile === this.#sessionFile && this.#sessionOwnedElsewhere()
				? this.#moveOffSessionFile("open-elsewhere")
				: sessionFile;
		const body = this.#serializeBody();
		const options = { expectedSize: this.#expectedDiskSize, commitGuard };
		try {
			await (this.#storage.writeLinesAtomic
				? this.#storage.writeLinesAtomic(target, body.lines, options)
				: this.#storage.writeTextAtomic(target, body.lines.join(""), options));
		} catch (error) {
			const retryPath = await this.#recoverFromWriteConflict(error, recoveries, this.#recoversQueuedConflicts());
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
		this.#recordFullRewrite(body.bytes);
	}

	#appendWriter(): SessionStorageWriter {
		if (!this.#sessionFile) throw new Error("Cannot open a session writer before a session file exists");

		if (this.#writer?.isOpen()) return this.#writer;

		const writerFile = this.#sessionFile;
		this.#writer = this.#storage.openWriter(writerFile, {
			flags: "a",
			// Another writer changed the file under a queued append: recover as a write-time conflict does.
			onError: err => {
				if (!this.#recoverQueuedConflict(err, writerFile)) this.#noteDiskFailure(err);
			},
		});
		return this.#writer;
	}

	#lineFor(entry: FileEntry): string {
		return `${stringifyJson(prepareEntryForPersistence(entry, this.#blobs)) ?? "null"}\n`;
	}
	#recordDurableAppend(line: string): void {
		this.#expectedDiskSize = (this.#expectedDiskSize ?? 0) + Buffer.byteLength(line, "utf8");
	}

	#recordFullRewrite(bytes: number): void {
		this.#expectedDiskSize = bytes;
	}

	/**
	 * A write a deferred-publish store (SQL, Redis) queued for `sessionFile`
	 * was refused with a write conflict, at confirmation or by the size check
	 * when it was queued: another writer (a second omp process on the session)
	 * changed the file, or it now holds another session. Take the error over
	 * (`true`) and recover on the disk queue, one recovery at a time: a
	 * conflict reported while one is pending joins it, and no full write
	 * starts meanwhile (see {@link #rewriteSynchronously}), so the recovery's
	 * publish carries every entry recorded until it runs. Without this the
	 * failure latched and every later write failed with it.
	 */
	#recoverQueuedConflict(error: unknown, sessionFile: string): boolean {
		if (!this.#recoversQueuedConflicts() || !(error instanceof SessionWriteConflictError)) return false;
		if (sessionFile !== this.#sessionFile || !this.#conflictedSessionFile(error, true)) return false;
		this.#takenOverConflicts.add(error);
		this.#fileIsCurrent = false;
		this.#rewriteRequired = true;
		if (this.#queuedConflictPending) return true;
		this.#queuedConflictPending = true;
		const recovery: Promise<void> = this.#scheduleDiskWork(() => this.#runQueuedConflictRecovery(error), {
			ignorePriorError: true,
			ignoreEpoch: true,
		})
			// The disk queue reported any failure; a flush or close that waits for the recovery reads the latch.
			.catch(() => undefined)
			.finally(() => {
				if (this.#queuedConflictRecovery === recovery) this.#queuedConflictRecovery = undefined;
			});
		this.#queuedConflictRecovery = recovery;
		return true;
	}

	/**
	 * The recovery {@link #recoverQueuedConflict} queues. It reads the file
	 * back as the store holds it (see {@link #readBack}), keeps the other
	 * writer's new entries and publishes what the store lacks (see
	 * {@link #publishRecovered}), or moves to a sibling: `replaced` when the
	 * file holds another session, `contested` once
	 * {@link MAX_WRITE_CONFLICT_RECOVERIES} publishes since the last one that
	 * landed met another writer's change. A read that fails is reported, does
	 * not count, and leaves the file and the id: the next entry's write starts
	 * the next recovery.
	 */
	async #runQueuedConflictRecovery(error: SessionWriteConflictError): Promise<void> {
		try {
			if (this.#entriesReleased) return;
			const recoveries = this.#queuedConflictRecoveries++;
			let back: ReadBack | undefined;
			let retryPath: string | undefined;
			try {
				retryPath = await this.#recoverFromWriteConflict(error, recoveries, true, read => {
					back = read;
				});
			} catch (readError) {
				this.#queuedConflictRecoveries = recoveries;
				this.#noteDiskFailure(readError);
				return;
			}
			if (this.#entriesReleased) return;
			if (!retryPath) {
				this.#takenOverConflicts.delete(error);
				this.#noteDiskFailure(error);
				return;
			}
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			if (this.#released) {
				this.#closeOwesPublish = true;
				return;
			}
			if (await this.#publishRecovered(back)) this.#queuedConflictRecoveries = 0;
		} finally {
			this.#queuedConflictPending = false;
		}
	}

	/**
	 * Publish what memory holds once a recovery read the file back (`back`;
	 * none when the file was gone or the session moved to a sibling): append
	 * the entries the store lacks when its journal allows it (see
	 * {@link #appendMissingEntries}), else the whole transcript against the
	 * size read back. True once it landed or its appends are queued.
	 */
	async #publishRecovered(back: ReadBack | undefined): Promise<boolean> {
		const sessionFile = this.#sessionFile;
		if (!sessionFile) return false;
		if (back && (await this.#appendMissingEntries(sessionFile, back))) return true;
		return this.#runFencedAtomicRewrite(this.#diskEpoch, { queuedRecovery: true, clearsDiskError: true });
	}

	/**
	 * After a recovery read the stored journal back (`back`), append the
	 * entries memory holds and the store lacks, when the journal is clean: its
	 * title slot and header as memory writes them (or the header alone, as an
	 * older omp or another tool writes a session), every line whole and
	 * parsed, and each entry it shares with memory stored as memory writes it.
	 * The store then holds every entry of both writers, as a full publish of
	 * the transcript would leave it, and the appends carry no size, so another
	 * writer appending meanwhile cannot refuse them, as it can refuse a full
	 * publish. False, with nothing written, when a full publish is needed: a
	 * record the loader skips, a torn last line, an entry changed in place, a
	 * title or header the store does not hold.
	 */
	async #appendMissingEntries(sessionFile: string, back: ReadBack): Promise<boolean> {
		// The refused write's writer keeps its error; the appends go through a fresh one.
		try {
			await this.#closeWriterHandle();
		} catch {
			// Reported when the write failed; the entries it held are appended below.
		}
		if (this.#sessionFile !== sessionFile || this.#released || this.#atomicEntryBatch) return false;
		if (!back.content.endsWith("\n")) return false;
		const stored = back.content.split("\n");
		stored.pop();
		const body = this.#serializeBody();
		const [titleLine, headerLine] = body.lines;
		let first: number;
		if (`${stored[0]}\n` === headerLine) first = 1;
		else if (`${stored[0]}\n` === titleLine && `${stored[1]}\n` === headerLine) first = 2;
		else return false;
		const lineOf = new Map<string, string>();
		for (let i = 0; i < this.#entries.length; i++) lineOf.set(this.#entries[i]!.id, body.lines[i + 2]!);
		const storedIds = new Set<string>();
		for (let i = first; i < stored.length; i++) {
			let value: unknown;
			try {
				value = JSON.parse(stored[i]!);
			} catch {
				return false;
			}
			const id = value && typeof value === "object" && "id" in value ? value.id : undefined;
			if (typeof id !== "string") return false;
			storedIds.add(id);
			if (!back.adopted.has(id) && lineOf.get(id) !== `${stored[i]}\n`) return false;
		}
		this.#fileIsCurrent = true;
		this.#rewriteRequired = false;
		// A title change rewrites a journal without the slot rather than update a slot it lacks.
		this.#hasTitleSlot = first === 2;
		this.#clearDiskError();
		for (const entry of this.#entries) {
			if (!storedIds.has(entry.id)) this.#appendToCurrentSessionFile(entry);
		}
		return true;
	}

	/**
	 * Confirm a publish the backend only queued. The manager's durability state
	 * (durable size, current-marking) advances only here, never at queue time:
	 * until the store confirms, the record still describes the last confirmed
	 * publish. A rejected publish is realigned with the size the store actually
	 * holds and latched, so the next append retries the transcript instead of
	 * reusing an `expectedSize` the backend never reached.
	 *
	 * `onConfirm` runs only once the backend confirms the queued publish, and
	 * only while it is the latest (`generation`): a newer deferred publish owns
	 * the durability record then, and this body is no longer on the backend
	 * (rvEW). A deferred rewrite must neither record the replacement nor mark
	 * the manager current before then (hV-oB): an append racing the
	 * unconfirmed publish would otherwise take the hot path and land a bare
	 * append on a body the backend may still reject, inflating the CAS token
	 * past anything durable. A rewrite racing it queues nothing (see
	 * {@link #unconfirmedPublishPath}); `onConfirm` re-issues the transcript.
	 */
	#confirmDeferredPublish(sessionFile: string, generation: number, onConfirm: () => void): void {
		const confirmed = this.#storage.confirmWrites?.(sessionFile);
		this.#unconfirmedPublishPath = confirmed ? sessionFile : undefined;
		if (!confirmed) return;
		void confirmed
			.then(() => {
				if (generation !== this.#deferredPublishGen) return;
				this.#unconfirmedPublishPath = undefined;
				this.#queuedConflictRecoveries = 0;
				onConfirm();
			})
			.catch(err => {
				if (generation === this.#deferredPublishGen) this.#unconfirmedPublishPath = undefined;
				// Another writer changed the file: recover as a write-time conflict does.
				if (generation === this.#deferredPublishGen && this.#recoverQueuedConflict(err, sessionFile)) return;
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
	 * Serialize the whole file — title slot, header, `entries` (the journal by
	 * default) — as lines, stamped with the state they came from.
	 * Runs as the `session.rewrite` loop phase: a long transcript takes hundreds of milliseconds to stringify.
	 */
	#serializeBody(entries: SessionEntry[] = this.#entries): SessionFileBody {
		const titleLine = this.#titleSlotLine();
		const headerLine = this.#lineFor(this.#header);
		const lines = [titleLine, headerLine];
		let bytes = Buffer.byteLength(titleLine, "utf8") + Buffer.byteLength(headerLine, "utf8");
		withLoopPhase("session.rewrite", () => {
			for (const entry of entries) {
				const line = this.#lineFor(entry);
				bytes += Buffer.byteLength(line, "utf8");
				lines.push(line);
			}
		});
		const stamp: SessionBodyStamp = {
			entries,
			entryCount: entries.length,
			lastEntry: entries.at(-1),
			revision: this.#bodyRevision,
			prefix: titleLine + headerLine,
		};
		return { lines, bytes, stamp };
	}

	#historyContainsAssistantMessage(): boolean {
		return this.#entries.some(isAssistantEntry);
	}

	#shouldHaveSessionFile(): boolean {
		return this.#forceFileCreation || this.#fileIsCurrent || this.#historyContainsAssistantMessage();
	}

	/**
	 * Live path for concurrent completed appends during {@link moveTo}.
	 * Prefers destination once rename has landed (source gone); otherwise
	 * source. Never invents a path that does not already exist.
	 */
	#liveRelocationWritePath(): string | null {
		const relocating = this.#sessionFileRelocating;
		if (!relocating) return null;
		if (relocating.copying && this.#storage.existsSync(relocating.source)) return relocating.source;
		if (this.#storage.existsSync(relocating.dest)) return relocating.dest;
		if (this.#storage.existsSync(relocating.source)) return relocating.source;
		// Rename in flight with neither path visible (rare cross-device edge):
		// fall back to destination so we do not recreate a vacated source.
		return relocating.dest;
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
	#rewriteSynchronously(): void {
		if (this.#released) return;
		if (!this.#persist || !this.#shouldHaveSessionFile()) return;
		let targetPath = this.#liveRelocationWritePath() ?? this.#sessionFile;
		if (!targetPath) return;
		// This manager's own publish of the path is still unconfirmed: its
		// confirmation re-issues the transcript (see #unconfirmedPublishPath).
		if (targetPath === this.#unconfirmedPublishPath) return;
		// A queued write's conflict is being recovered: its publish carries
		// every entry recorded until it runs (see #recoverQueuedConflict).
		if (this.#queuedConflictPending) return;

		try {
			if (this.#sessionOwnedElsewhere()) targetPath = this.#moveOffSessionFile("open-elsewhere");
			let body = this.#serializeBody();
			this.#diskEpoch++;
			this.#diskTail = Promise.resolve();
			this.#closeWriterEventually();
			for (let recoveries = 0; ; recoveries++) {
				try {
					const options = { expectedSize: this.#expectedDiskSize };
					if (this.#storage.writeLinesSync) this.#storage.writeLinesSync(targetPath, body.lines, options);
					else this.#storage.writeTextSync(targetPath, body.lines.join(""), options);
					break;
				} catch (err) {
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
				// until the backend confirms (hV-oB). A racing rewrite of this
				// path queues nothing until then, and a racing append retries the
				// transcript on that cold path instead of landing a bare append
				// on a body the backend may still reject. The success handler
				// below is the single place the replacement becomes durable state.
				// A manager current on the previous body (a branch from a flushed
				// session) must stop being current too, or racing appends take
				// the hot path onto the queued body.
				this.#fileIsCurrent = false;
				const generation = ++this.#deferredPublishGen;
				const { bytes, stamp } = body;
				this.#confirmDeferredPublish(targetPath, generation, () => {
					this.#recordFullRewrite(bytes);
					const bodyIsCurrent = this.#entriesRecordedSince(stamp)?.length === 0;
					if (!bodyIsCurrent) {
						// Entries raced the unconfirmed publish: the confirmed
						// body predates them. Stay non-current and re-issue the
						// full transcript instead of declaring it durable
						// (rvEW); the re-issued publish carries the
						// just-confirmed size token, so its queue-time check
						// passes. A sealed manager leaves that write to close().
						this.#fileIsCurrent = false;
						this.#rewriteRequired = true;
						if (this.#released) this.#closeOwesPublish = true;
						else this.#rewriteSynchronously();
						return;
					}
					if (!this.#sessionFileRelocating || targetPath === this.#sessionFile) {
						this.#fileIsCurrent = true;
						this.#materializeBreadcrumb();
						this.#rewriteRequired = false;
						this.#hasTitleSlot = true;
					}
				});
				return;
			}
			this.#recordFullRewrite(body.bytes);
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
			// A size check that refused the publish as it was queued: recovered as
			// a refusal at confirmation is, instead of failing every later write.
			if (!this.#recoverQueuedConflict(err, targetPath)) this.#noteDiskFailure(err);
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
	 * before it ran. A rewrite that meets a file another writer changed on a
	 * store that defers publishes rejects with `SessionWriteConflictError` and
	 * changes no entry, the file or the id; nothing latches, and the session's
	 * next entry reads the file back and publishes (see
	 * {@link #recoverQueuedConflict}). `staged` publishes a body other than the
	 * journal's and changes memory only once it landed (see
	 * {@link StagedRewrite}).
	 */
	async #rewriteAtomically(staged?: StagedRewrite): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#released) return;

		const startEpoch = this.#diskEpoch;
		const outcome: { refused?: SessionWriteConflictError } = {};
		await this.#scheduleDiskWork(
			async () => {
				try {
					await this.#runFencedAtomicRewrite(startEpoch, { staged });
				} catch (error) {
					if (!(error instanceof SessionWriteConflictError) || !this.#recoversQueuedConflicts()) throw error;
					this.#fileIsCurrent = false;
					this.#rewriteRequired = true;
					outcome.refused = error;
				}
			},
			{ epoch: startEpoch },
		);
		if (outcome.refused) throw outcome.refused;
	}

	/**
	 * Shared fenced atomic-rewrite loop used by `#rewriteAtomically`, the
	 * `#persistTitleChangeEntry` fallback and a queued write's conflict
	 * recovery (`queuedRecovery`, see {@link #publishRecovered}), whose own
	 * conflicts recover the same way. Holds `#atomicRewriteActive` across
	 * the writer close and the full-file replace, and loops on
	 * `#atomicRewriteDirty` so any fenced append that lands during the rewrite
	 * is captured before the task resolves. Once the last body landed it marks
	 * the file current, and for `clearsDiskError` clears the latched disk
	 * error, while the fence still holds, so an entry recorded after the fence
	 * ends takes the append path and a failure it latches stands. Done by the
	 * caller after its await, each fell in a gap: an entry the marking missed
	 * was never stored while a queued recovery held its write back (see
	 * {@link #rewriteSynchronously}), and a failure the clear erased let
	 * `flush()` resolve without the entry. On a store that defers its
	 * publishes, entries recorded while the body published follow it as one
	 * append when they are all the body lacks, instead of another full
	 * rewrite. Returns `false` when the disk epoch moved, with the file not
	 * marked; a body that landed before that change still advances the
	 * durable byte record after readback.
	 */
	async #runFencedAtomicRewrite(epoch: number, options: FencedRewriteOptions = {}): Promise<boolean> {
		const { queuedRecovery = false, clearsDiskError = false, staged } = options;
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
				// This manager's own publish of the file is still unconfirmed:
				// its confirmation settles #expectedDiskSize (or re-issues, which
				// moves the epoch and supersedes this rewrite below).
				const unconfirmed = this.#unconfirmedPublishPath;
				if (unconfirmed !== undefined && unconfirmed === this.#sessionFile) {
					await this.#storage.confirmWrites?.(unconfirmed).catch(() => undefined);
				}
				if (this.#sessionOwnedElsewhere()) this.#moveOffSessionFile("open-elsewhere");
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return false;
				if (this.#diskEpoch !== epoch) return false;
				// An entry that waited until here is in this body; one that waits from
				// here on is not, and replaces the one read here.
				const waitingInBody: SessionEntry | undefined = this.#unsavedWaitingEntry;
				const body = staged ? staged.serialize() : this.#serializeBody();
				const options = {
					expectedSize: this.#expectedDiskSize,
					commitGuard: () => !this.#released && this.#diskEpoch === epoch,
				};
				try {
					await (this.#storage.writeLinesAtomic
						? this.#storage.writeLinesAtomic(sessionFile, body.lines, options)
						: this.#storage.writeTextAtomic(sessionFile, body.lines.join(""), options));
				} catch (error) {
					if (await this.#recoverFromWriteConflict(error, recoveries, queuedRecovery)) {
						recoveries++;
						// Publish the whole transcript against what the recovery found on the next pass.
						this.#atomicRewriteDirty = true;
						continue;
					}
					try {
						if (textMatchesLines(await this.#storage.readText(sessionFile), body.lines)) {
							this.#recordFullRewrite(body.bytes);
							staged?.landed();
						}
					} catch {
						// Preserve the publish error when durable state cannot be read back.
					}
					throw error;
				}
				if (this.#diskEpoch !== epoch) {
					try {
						if (textMatchesLines(await this.#storage.readText(sessionFile), body.lines)) {
							this.#recordFullRewrite(body.bytes);
							staged?.landed();
						}
					} catch {
						// A superseding rewrite owns the durability record when its body cannot be read back.
					}
					return false;
				}
				this.#recordFullRewrite(body.bytes);
				this.#landedRewrite = { sessionFile, entryCount: body.stamp.entryCount, lastEntry: body.stamp.lastEntry };
				if (this.#unsavedWaitingEntry === waitingInBody) this.#unsavedWaitingEntry = undefined;
				if (this.#atomicRewriteDirty && this.#appendEntriesRecordedSince(sessionFile, body.stamp)) {
					this.#atomicRewriteDirty = false;
					this.#unsavedWaitingEntry = undefined;
				}
			} while (this.#atomicRewriteDirty);
			this.#fileIsCurrent = true;
			this.#materializeBreadcrumb();
			this.#rewriteRequired = false;
			this.#hasTitleSlot = true;
			// The rewrite stands in for the write that failed: the error it latched is over.
			if (clearsDiskError) this.#clearDiskError();
			staged?.landed();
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
			stamp.prefix !== this.#titleSlotLine() + this.#lineFor(this.#header)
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
		if (recorded.length > 0) this.#appendEntriesToWriter(recorded);
		return this.#fileIsCurrent;
	}

	#appendToSessionFile(entry: SessionEntry): void {
		if (this.#released || !this.#persist || !this.#sessionFile) return;
		if (this.#atomicEntryBatch) {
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
		if (
			this.#storage.withSessionFileLockSync &&
			this.#draftOnlySessionCleanupArmed &&
			!isDraftOnlyMetadataEntry(entry) &&
			this.#entries.every(candidate => candidate === entry || isDraftOnlyMetadataEntry(candidate))
		) {
			try {
				this.#storage.withSessionFileLockSync(this.#sessionFile, () => this.#appendToCurrentSessionFile(entry));
			} catch (err) {
				this.#fileIsCurrent = false;
				this.#rewriteRequired = true;
				this.#noteDiskFailure(err);
			}
			return;
		}
		this.#appendToCurrentSessionFile(entry);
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
		if (!this.#fileIsCurrent || this.#rewriteRequired || this.#sessionOwnedElsewhere()) {
			this.#rewriteSynchronously();
			return;
		}

		// Hot path: write the entry directly on the writer, outside the async disk
		// chain. A mid-close writer leaves `#writer` undefined, so `#appendWriter`
		// simply opens a fresh append handle and the entry still lands.
		this.#appendEntriesToWriter([entry]);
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
		try {
			const writer = this.#appendWriter();
			let text = "";
			for (const entry of entries) text += this.#lineFor(entry);
			if (writer.appendSync && !this.#storage.defersSyncPublish) {
				writer.appendSync(text);
				this.#recordDurableAppend(text);
			} else {
				// A backend that only queues the publish (indexed) has no synchronous
				// durability, so the durable size may advance only once it confirms
				// the text: a lost publish must not leave the record describing bytes
				// the store never accepted, or the next recovery rewrite hands the
				// backend CAS an impossible `expectedSize`.
				if (writer.appendSync) writer.appendSync(text);
				const appendedTo = this.#sessionFile ?? "";
				const confirmed = writer.appendSync ? writer.flush() : writer.append(text);
				void confirmed
					.then(() => this.#recordDurableAppend(text))
					.catch(err => {
						this.#fileIsCurrent = false;
						this.#rewriteRequired = true;
						// Another writer changed the file under the append: recover as a write-time conflict does.
						if (this.#recoverQueuedConflict(err, appendedTo)) return;
						this.#noteDiskFailure(err);
					});
			}
		} catch (err) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
			this.#noteDiskFailure(err);
		}
	}

	/**
	 * Whether the last body a fenced rewrite landed on `sessionFile` holds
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
			!this.#storage.existsSync(this.#sessionFile) ||
			this.#sessionOwnedElsewhere()
		) {
			await this.#rewriteAtomically();
			return;
		}

		const epoch = this.#diskEpoch;
		const line = this.#lineFor(entry);
		await this.#scheduleDiskWork(
			async () => {
				if (this.#released) return;
				const sessionFile = this.#sessionFile;
				if (!sessionFile) return;
				try {
					// A fenced rewrite ahead of this task can already have published
					// the entry: its loop writes the whole transcript again when the
					// title changed while its body published.
					if (!this.#landedRewriteHolds(sessionFile, entry)) {
						await this.#appendWriter().append(line);
						this.#recordDurableAppend(line);
					}
					await this.#storage.updateSessionTitle(sessionFile, update);
					if (this.#diskEpoch === epoch) this.#fileIsCurrent = true;
				} catch {
					// The rewrite marks the file current and clears the error the failed append latched inside its
					// fence (see #runFencedAtomicRewrite): cleared after the await, it erased a later entry's failure.
					await this.#runFencedAtomicRewrite(epoch, { clearsDiskError: true });
				}
			},
			{ epoch },
		);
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

	#resetToNewSession(options?: NewSessionOptions, forcedSessionFile?: string): string | undefined {
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();
		this.#expectedDiskSize = null;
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
		this.#fileIsCurrent = false;
		this.#rewriteRequired = false;
		this.#loadedMalformedRecords = 0;
		this.#forceFileCreation = false;
		this.#draftOnlySessionCleanupArmed = false;
		this.#turnBudgetTotal = null;
		this.#turnBudgetHard = false;
		this.#turnOutputBaseline = 0;
		this.#turnEvalOutput = 0;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#adoptedArtifactManager = null;

		if (this.#persist) {
			this.#sessionFile =
				forcedSessionFile ??
				path.join(this.#sessionDir, `${fileSafeTimestamp(timestamp)}_${this.#sessionId}.jsonl`);
			this.#claimSession({ draftCwd: this.#cwd, draftDirectories: this.#additionalDirectories });
			this.#rememberBreadcrumb(this.#cwd, this.#sessionFile, true);
		} else {
			this.#sessionFile = undefined;
		}

		return this.#sessionFile;
	}

	#applyEntries(header: SessionHeader, entries: SessionEntry[]): void {
		this.#header = header;
		this.#entries = entries;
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
		if (this.#released) {
			logger.warn("Dropped session entry appended after terminal release", { type: entry.type });
			return;
		}
		if (entry.type === "message" && entry.message.role === "assistant" && normalizeAssistantUsage(entry.message)) {
			logger.warn("Assistant message recorded with incomplete usage", { id: entry.id });
		}
		this.#entries.push(entry);
		this.#index.insert(entry);
		for (const discard of this.#discardsInFlight) discard.recorded.add(entry.id);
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
		const artifactsDir = this.getArtifactsDir();
		return artifactsDir ? path.join(artifactsDir, DRAFT_ONLY_SESSION_MARKER) : null;
	}

	#hasDraftOnlySessionMarker(): boolean {
		const markerPath = this.#draftOnlySessionMarkerPath();
		return markerPath !== null && this.#storage.existsSync(markerPath);
	}

	async #writeDraftOnlySessionMarker(): Promise<void> {
		const markerPath = this.#draftOnlySessionMarkerPath();
		if (!markerPath) return;
		await this.#storage.writeText(markerPath, "");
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
		const localRoot = resolveLocalRoot({ getArtifactsDir: () => sessionDir, getSessionId: () => this.#sessionId });
		if (this.#artifactManager && this.#artifactManagerLocalRoot === localRoot) return this.#artifactManager;

		const pendingCopy = this.#pendingArtifactCopy;
		this.#artifactManager = new ArtifactManager(
			localRoot,
			sessionDir,
			sessionFile && pendingCopy?.sessionFile === sessionFile ? pendingCopy.done : undefined,
		);
		this.#artifactManagerLocalRoot = localRoot;
		return this.#artifactManager;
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
		return {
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
			onDisk: this.#fileIsCurrent,
			needsRewrite: this.#rewriteRequired,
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
		if (!persist) {
			clone.#sessionFile = undefined;
			clone.#expectedDiskSize = null;
			clone.#fileIsCurrent = false;
			clone.#rewriteRequired = false;
			clone.#forceFileCreation = false;
		}
		return clone;
	}

	restoreState(snapshot: SessionManagerStateSnapshot): void {
		this.#closeWriterEventually();
		// The restored state replaces the current one: disk work still in flight for it (a title change awaiting its
		// slot update or its fallback rewrite) checks the epoch, so it must not mark the restored session's file
		// current, which would send the restored session's next entry to a file that has no header.
		this.#diskEpoch++;
		this.#diskTail = Promise.resolve();
		this.#clearDiskError();

		this.#cwd = snapshot.cwd;
		this.#sessionDir = snapshot.sessionDir;
		this.#sessionStorageDirs = snapshot.sessionStorageDirs;
		this.#sessionFile = snapshot.sessionFile;
		this.#expectedDiskSize = snapshot.expectedDiskSize;
		this.#fileIsCurrent = snapshot.onDisk;
		this.#rewriteRequired = snapshot.needsRewrite;
		this.#forceFileCreation = snapshot.onDisk;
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
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#adoptedArtifactManager = null;

		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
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
			this.#forceFileCreation = true;
			this.#rewriteRequired = true;
			await this.#rewriteAtomically();
		}
	}
	/** Switch to a different session file (resume / branch). */
	async setSessionFile(sessionFile: string): Promise<void> {
		await this.#setSessionFile(sessionFile);
	}

	async #setSessionFile(
		sessionFile: string,
		loadedSession?: SessionLoadResult,
		options?: { throwIfMissing?: boolean; newSession?: NewSessionOptions },
	): Promise<void> {
		await this.#drainAndCloseWriter();
		this.#clearDiskError();
		this.#draftOnlySessionCleanupArmed = false;
		// A switch gives up the previous file. Opening claims nothing: the first
		// write does, so inspecting a session never counts as owning it.
		this.#sessionClaim?.release?.();
		this.#sessionClaim = undefined;

		const resolvedSessionFile = path.resolve(sessionFile);
		const loaded = loadedSession ?? (await loadSessionFile(resolvedSessionFile, this.#storage));
		const sourceSize =
			loaded.sourceSize !== undefined
				? loaded.sourceSize
				: this.#storage.existsSync(resolvedSessionFile)
					? this.#storage.statSync(resolvedSessionFile).size
					: null;
		if (loaded.invalidHeader) {
			throw new Error(
				`Cannot resume session "${resolvedSessionFile}": the session header is missing or malformed. The file was not modified.`,
			);
		}

		this.#sessionFile = resolvedSessionFile;
		this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);

		const { entries: fileEntries, titleSlot } = loaded;
		if (fileEntries.length === 0) {
			if (options?.throwIfMissing) {
				throw new Error(
					`Cannot resume session "${resolvedSessionFile}": the session file holds no entries. The file was not modified.`,
				);
			}
			// Explicit but empty/missing path (e.g. --session flag): start fresh but
			// keep the requested path and materialize the header immediately.
			this.#resetToNewSession(options?.newSession, resolvedSessionFile);
			this.#expectedDiskSize = sourceSize;
			this.#forceFileCreation = true;
			await this.#rewriteAtomically();
			this.#fileIsCurrent = true;
			return;
		}

		const migrated = migrateToCurrentVersion(fileEntries);
		await resolveBlobRefsInEntries(fileEntries, this.#blobs);
		// loadEntriesFromFile guarantees entries[0] is a valid session header.
		const header = fileEntries[0] as SessionHeader;

		// Adopt the loaded session's working directory only when it is verifiably
		// accessible. Sessions live in a dir keyed by their cwd, so resuming a
		// session from another project must re-point cwd/sessionDir at that
		// project — but a deleted OR permission-blocked directory (macOS TCC
		// denial) must not be adopted: callers without a cwd-change callback
		// (extension UI, RPC) would otherwise track a directory the process
		// cannot enter. Keep the current cwd so the session stays where the
		// user already is.
		const headerCwd = header.cwd ? path.resolve(header.cwd) : undefined;
		if (headerCwd && headerCwd !== path.resolve(this.#cwd) && (await directoryIsEnterable(headerCwd))) {
			this.#cwd = headerCwd;
			this.#sessionDir = path.dirname(resolvedSessionFile);
			this.#fallbackRuntimeOnly = false;
			this.#rememberBreadcrumb(this.#cwd, resolvedSessionFile);
		} else if (headerCwd && headerCwd !== path.resolve(this.#cwd)) {
			// Header cwd not enterable: keep runtime cwd but mark fallback
			// so workspace changes stay runtime-only until the transcript
			// is relocated.
			this.#fallbackRuntimeOnly = true;
		} else {
			this.#fallbackRuntimeOnly = false;
		}

		this.#applyEntries(header, fileEntries.slice(1) as SessionEntry[]);
		this.#expectedDiskSize = sourceSize;
		this.#additionalDirectories = header.additionalDirectories ?? [];
		this.#titleUpdatedAt = titleSlot?.updatedAt ?? header.timestamp;
		this.#hasTitleSlot = titleSlot !== undefined;
		this.#fileIsCurrent = true;
		this.#rewriteRequired = migrated || loaded.malformedRecords > 0;
		this.#loadedMalformedRecords = loaded.malformedRecords;
		this.#forceFileCreation = true;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;

		if (this.sanitizeLoadedOpenAIResponsesReplayMetadata()) this.#rewriteRequired = true;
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
		await this.#drainAndCloseWriter();
		const sessionFile = this.#resetToNewSession(options);
		if (options?.drop !== true) await this.ensureOnDisk();
		return sessionFile;
	}

	/** Delete a session file and its artifact directory. ENOENT is treated as success. */
	async dropSession(sessionPath: string): Promise<void> {
		await this.#drainAndCloseWriter();
		try {
			await this.#storage.deleteSessionWithArtifacts(sessionPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}

	/**
	 * Fork the current session into a new file with the same entries. With `subagentTree`, the spend of the
	 * session's subagent tree, the fork records what the copy already holds as its {@link SessionHeader.forkBaseline}.
	 * @returns the old and new session file paths, or undefined when not persisting.
	 */
	async fork(
		subagentTree?: SubagentTreeSpend,
	): Promise<{ oldSessionFile: string; newSessionFile: string } | undefined> {
		if (!this.#persist || !this.#sessionFile) return undefined;

		const oldSessionFile = this.#sessionFile;
		const parentSessionId = this.#sessionId;
		await this.#drainAndCloseWriter();
		this.#clearDiskError();
		this.#reconcileSessionDirForFallback();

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
		this.#forceFileCreation = true;
		this.#draftOnlySessionCleanupArmed = false;
		this.#artifactManager = null;
		this.#artifactManagerLocalRoot = null;
		this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);

		await this.#rewriteAtomically();
		return { oldSessionFile, newSessionFile: this.#sessionFile };
	}

	/**
	 * Move a session transcript through the storage that holds it. A file
	 * backend cannot rename across devices, so it falls back to a copy; a
	 * `"move"` records that in the relocation, so appends that land while the
	 * copy runs reach the destination too. On a KEY-INDEXED storage neither a
	 * `"move"` nor a `"rollback"` replaces: a destination (or, for a rollback,
	 * an old path) another client wrote since fails with `EEXIST` and changes
	 * neither path. **File storage keeps replacing here**, which is what
	 * `claimDestination` has already decided for it — routing it through the
	 * refusing rename instead breaks a move onto a destination nobody writes,
	 * which `session-manager-shared-session-file.test.ts` pins.
	 */
	async #moveSessionFile(from: string, to: string, mode: "move" | "rollback"): Promise<void> {
		try {
			if (this.#storage instanceof FileSessionStorage) await this.#storage.rename(from, to);
			else await this.#storage.renameNoReplace(from, to);
		} catch (error) {
			if (!(this.#storage instanceof FileSessionStorage) || !isFsError(error) || error.code !== "EXDEV") throw error;
			if (mode === "move" && this.#sessionFileRelocating) this.#sessionFileRelocating.copying = true;
			await moveFileAcrossDevices(from, to);
		}
	}

	/** Move the session to a new working directory. */
	async moveTo(newCwd: string, targetSessionDir?: string): Promise<void> {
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
		// settles, so its owner cannot start writing mid-move. Our own id is
		// refcounted, never contended.
		const claimDestination = async (file: string): Promise<void> => {
			// A shared store (`session.storage: sql`) may hold a session another
			// client committed at the destination since this one loaded its view.
			await this.#storage.refresh?.();
			const id = await readSessionHeaderId(file, this.#storage);
			if (id === undefined || id === destination?.id) return;
			// A backend without ownership leases (`session.storage: sql`) cannot
			// tell whether another process writes the session there, not even a
			// copy of this session, so it never moves onto a session at all.
			if (!this.#storage.claimSession) {
				throw new SessionMoveRefusedError(
					id === this.#sessionId
						? `Cannot move session to "${file}": it already holds a copy of this session. Nothing was moved.`
						: `Cannot move session to "${file}": it holds another session. Nothing was moved.`,
				);
			}
			const release = this.#storage.claimSession(id, file);
			if (release === null) {
				throw new SessionMoveRefusedError(
					`Cannot move session to "${file}": another live omp process writes the session there. Nothing was moved.`,
				);
			}
			destination?.release();
			destination = { id, release };
		};
		// The file at the source path must still be this session: if another
		// session replaced it, moving it would carry that session away from its
		// writer, whose lease our id never covered.
		const assertSourceIsOurs = async (file: string): Promise<void> => {
			const id = await readSessionHeaderId(file, this.#storage);
			if (id !== undefined && id !== this.#sessionId) {
				throw new SessionMoveRefusedError(
					`Cannot move session "${file}": the file now holds a different session. Nothing was moved.`,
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
			if (expectedSessionFile && path.resolve(this.#sessionFile) !== path.resolve(expectedSessionFile)) {
				await claimDestination(expectedSessionFile);
			}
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
			this.#sessionFileRelocating = { source, dest };
		}

		try {
			if (this.#persist && this.#sessionFile) {
				this.#storage.ensureDirSync(nextSessionDir);
				await this.#drainAndCloseWriter();
				this.#clearDiskError();

				const oldSessionFile = this.#sessionFile;
				const newSessionFile = path.join(nextSessionDir, path.basename(oldSessionFile));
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
				let movedTranscripts: TranscriptPlacement[] = [];

				try {
					if (sessionFileExisted && sessionPathChanged) {
						// The drain awaited: re-check that both paths still hold the
						// sessions we checked.
						await assertSourceIsOurs(oldSessionFile);
						await claimDestination(newSessionFile);
						await this.#moveSessionFile(oldSessionFile, newSessionFile, "move");
						sessionMoved = true;
					}

					if (artifactPathChanged) {
						let artifactStat: fs.Stats | null = null;
						try {
							artifactStat = await fs.promises.stat(oldArtifactsDir);
						} catch (err) {
							if (!isEnoent(err)) throw err;
						}
						if (artifactStat?.isDirectory()) {
							// Artifacts are local files whatever holds the transcript, and a
							// key-indexed storage creates no directory for the session.
							await fs.promises.mkdir(path.dirname(newArtifactsDir), { recursive: true });
							// Only a whole-directory rename can be undone by renaming back;
							// a merge leaves the rollback below to the session file alone.
							artifactsRenamed =
								(await relocateArtifactsDirectory(oldArtifactsDir, newArtifactsDir)) === "renamed";
						}
						// What the directory move did not carry: under `session.storage:
						// sql` the subagent transcripts and the unsent draft are rows keyed
						// under the old directory, whatever the disk holds. Under file
						// storage the directory move placed everything but transcripts
						// whose name was taken, and it decides which tool artifacts stay.
						movedTranscripts = await moveTranscriptTree(
							this.#storage,
							oldArtifactsDir,
							newArtifactsDir,
							this.#storage instanceof FileSessionStorage ? "*.jsonl" : "*",
							// The stranding policy is the storage family's default, and
							// it matters here: under file storage the directory move
							// above has already run and the rollback below cannot undo
							// it, so nothing here may throw. What it cannot place, or
							// cannot even list, stays at the source and is logged.
						);
					}
				} catch (err) {
					if (movedTranscripts.length > 0) {
						try {
							await restoreTranscripts(this.#storage, movedTranscripts);
						} catch (rollbackErr) {
							throw new Error(
								`Failed to move subagent transcripts and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
							);
						}
					}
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
						try {
							await this.#moveSessionFile(newSessionFile, oldSessionFile, "rollback");
						} catch (rollbackErr) {
							throw new Error(
								`Failed to move session file and rollback: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
							);
						}
					}

					// A key-indexed store reports a taken destination key as the
					// refusal it is. File storage strands instead of failing the
					// move, so anything that reaches here from it is a real
					// fault and keeps its own error. This asks the storage
					// family directly: `renameNoReplace` is now on every
					// storage, so its presence no longer tells them apart.
					throw this.#storage instanceof FileSessionStorage ? err : refusedByTakenKey(err);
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
				this.#artifactManager = null;
				this.#artifactManagerLocalRoot = null;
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
		} finally {
			this.#sessionFileRelocating = null;
			// The destination is ours or untouched now.
			destination?.release();
		}
	}

	/**
	 * Force the session onto disk even with no assistant message yet (ACP
	 * session/new must create a discoverable file immediately).
	 */
	async ensureOnDisk(): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		this.#forceFileCreation = true;
		if (this.#fileIsCurrent && !this.#rewriteRequired) return;
		await this.#rewriteAtomically();
	}

	/** Persist this session's transcript as a newly identified OMP session. */
	async persistCopy(
		options?: { sessionDir?: string; suppressBreadcrumb?: boolean },
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<SessionManager> {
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
		manager.#entries = structuredClone(this.#entries);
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

	async #appendEntriesAtomicallyLocked<T>(append: () => T): Promise<T> {
		if (!this.#persist || !this.#sessionFile) return append();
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

		const batch: AtomicEntryBatch = {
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
			await this.#rewriteAtomically();
			if (!this.#fileIsCurrent || this.#rewriteRequired) {
				throw new Error("Atomic session batch was superseded before commit.");
			}
			this.#atomicEntryBatch = undefined;
			this.#notifyDurableEntries(batch.deferredNotifications);
			return result;
		} catch (error) {
			batch.collecting = false;
			const operationError = toError(error);
			this.#rollbackAtomicEntryBatch(batch);
			try {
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

	/** Flush pending writes. Call before switching sessions or on shutdown. */
	async flush(): Promise<void> {
		if (!this.#persist || !this.#sessionFile) return;
		// A refused queued write found while draining starts a recovery (see
		// #recoverQueuedConflict); its publish is flushed too.
		for (let pass = 0; pass < 4; pass++) {
			await this.#scheduleDiskWork(async () => {
				if (this.#writer?.isOpen()) await this.#writer.flush();
			});
			// Drain any fire-and-forget backing writes (e.g. `writeTextSync` queued
			// on IndexedSessionStorage during `flushSync`) so callers relying on
			// flush() see the write durably visible to readers.
			await this.#scheduleDiskWork(async () => {
				await this.#storage.drain();
			});
			await this.#pendingArtifactCopy?.done;
			if (!this.#queuedConflictRecovery) break;
			await this.#queuedConflictRecovery;
		}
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
		if (!this.#persist || !this.#sessionFile) return;
		if (this.#atomicEntryBatch) throw new Error("Cannot synchronously flush during an atomic session batch.");
		if (this.#diskFailure) throw this.#diskFailure;
		if (this.#fileIsCurrent && !this.#rewriteRequired) {
			this.#writer?.flushSync?.();
			const writerError = this.#writer?.getError();
			if (writerError) throw writerError;
			return;
		}
		this.#rewriteSynchronously();
		if (this.#diskFailure) throw this.#diskFailure;
	}

	/**
	 * Drop only session files that this manager saw materialized for a draft and
	 * that still contain no durable conversation or extension state. Explicit
	 * ensureOnDisk() records (ACP session/new, handoff) stay resumable.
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
				// An `/annotate` draft is work in progress the session must keep.
				if (artifactsDir && hasAnnotationDraftsSync(artifactsDir, this.#header.id)) return false;
				const onDisk = parseSessionContent(content);
				return (
					!onDisk.invalidHeader &&
					onDisk.malformedRecords === 0 &&
					(onDisk.entries.slice(1) as SessionEntry[]).every(isDraftOnlyMetadataEntry)
				);
			});
			if (!deleted) {
				await this.#clearDraftOnlySessionMarker();
				this.#draftOnlySessionCleanupArmed = false;
				return;
			}
			this.#fileIsCurrent = false;
			this.#forceFileCreation = false;
			this.#hasTitleSlot = false;
			this.#draftOnlySessionCleanupArmed = false;
		} catch (err) {
			if (!isEnoent(err)) {
				logger.warn("Failed to drop empty session on close", { sessionFile, error: String(err) });
			}
		}
	}

	/** Flush, then close the append writer. */
	async close(): Promise<void> {
		if (!this.#persist) return;
		// Closing gives up this process's ownership claim; a later write reclaims it.
		const claim = this.#sessionClaim;
		claim?.release?.();
		if (claim) claim.release = undefined;
		// Close and drain despite a latched failure, so a queued publish can
		// still confirm before we give up on the transcript.
		await this.#scheduleDiskWork(
			async () => {
				const hadWriter = this.#writer !== undefined;
				await this.#closeWriterHandle();
				if (hadWriter || (this.#sessionFile && this.#storage.existsSync(this.#sessionFile)))
					this.#fileIsCurrent = true;
			},
			{ ignorePriorError: true },
		);
		await this.#pendingArtifactCopy?.done;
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
		// A queued write's conflict recovery publishes the transcript before the close does; the entries it appends go
		// through a writer of its own.
		for (let pass = 0; this.#queuedConflictRecovery && pass < 4; pass++) {
			await this.#queuedConflictRecovery;
			await this.#scheduleDiskWork(
				async () => {
					await this.#closeWriterHandle();
					await this.#storage.drain();
				},
				{ ignorePriorError: true },
			);
		}
		if (
			(this.#diskFailure || this.#closeOwesPublish || this.#sealSupersededWaitingEntries) &&
			this.#sessionFile &&
			this.#storage.defersSyncPublish &&
			!this.#entriesReleased &&
			this.#shouldHaveSessionFile()
		) {
			// Deferred-publish only: a synchronous backend's drain() is a
			// no-op, so any failure there is a genuine external conflict or a
			// permanent write failure, not a self-race this retry can catch
			// up on. seal() disabled the ordinary mid-life repair path and the
			// re-issue a late confirmation owes, so close() issues the
			// terminal write directly instead, also for entries that waited on
			// a rewrite the seal superseded.
			const operationError =
				this.#diskFailure ??
				new Error(
					this.#closeOwesPublish
						? "Session entries were still unpublished when the session closed."
						: "Session entries recorded during a superseded rewrite were not saved.",
				);
			this.#sealSupersededWaitingEntries = false;
			const sessionFile = this.#sessionFile;
			await this.#scheduleDiskWork(
				async () => {
					await this.#publishAuthoritativeBody(sessionFile, operationError);
					this.#closeOwesPublish = false;
					this.#clearDiskError();
				},
				{ ignorePriorError: true },
			).catch(() => undefined);
		}
		if (this.#diskFailure) throw this.#diskFailure;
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
		const resolvedCwd = path.resolve(newCwd);
		if (resolvedCwd === path.resolve(this.#cwd)) {
			this.#fallbackRuntimeOnly = true;
			return;
		}
		this.#cwd = resolvedCwd;
		this.#fallbackRuntimeOnly = true;
		if (this.#sessionFile) {
			this.#rememberBreadcrumb(resolvedCwd, this.#sessionFile);
		}
	}
	adoptRecordedCwd(): void {
		const recordedCwd = this.#header.cwd;
		if (!recordedCwd) return;
		this.#cwd = path.resolve(recordedCwd);
		if (this.#sessionFile) this.#sessionDir = path.dirname(this.#sessionFile);
		this.#fallbackRuntimeOnly = false;
		if (this.#sessionFile) this.#rememberBreadcrumb(this.#cwd, this.#sessionFile);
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
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		if (resolved === path.resolve(this.#cwd)) {
			throw new Error("The current working directory is already the primary workspace root.");
		}
		if (this.#additionalDirectories.includes(resolved)) return null;
		this.#additionalDirectories = [...this.#additionalDirectories, resolved];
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
		const resolved = normalizeWorkspaceDirectory(directory, this.#cwd);
		const idx = this.#additionalDirectories.findIndex(p => path.resolve(p) === resolved);
		if (idx === -1) return null;
		this.#additionalDirectories = this.#additionalDirectories.filter((_, i) => i !== idx);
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
		const workspace = normalizeSessionWorkspace({ cwd: this.#cwd, directories });
		const next = additionalWorkspaceDirectories(workspace);
		// In fallback keep edits runtime-only until relocation.
		if (this.#fallbackRuntimeOnly) {
			this.#additionalDirectories = next;
			return;
		}
		if (
			next.length === this.#additionalDirectories.length &&
			next.every((d, i) => d === this.#additionalDirectories[i])
		) {
			return;
		}
		this.#additionalDirectories = next;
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

	/** The storage this session's transcripts, and its subagents', are read from and written to. */
	getStorage(): SessionStorage {
		return this.#storage;
	}

	getSessionDir(): string {
		return this.#sessionDir;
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
	 * Whether another live omp process owns this session, so this process's
	 * next write would move it to a sibling (`"open-elsewhere"`) instead of
	 * appending. Claims the session when it is free, as a write would.
	 * `AgentSession` checks it before writing its exit record: a process that
	 * only loaded a session it does not own has nothing of its own to save.
	 */
	isOwnedElsewhere(): boolean {
		return this.#sessionOwnedElsewhere();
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
	async allocateArtifactPath(): Promise<{ id?: string; path?: string }> {
		if (this.#released) return {};
		return this.#artifactManagerForSession().allocatePath();
	}

	/** Save `content` as a spill read back at `spillUrl(id)`; undefined once released. */
	async saveArtifact(content: string): Promise<string | undefined> {
		if (this.#released) return undefined;
		return this.#artifactManagerForSession().save(content);
	}

	async getArtifactPath(id: string): Promise<string | null> {
		return this.#artifactManagerForSession().getPath(id);
	}

	async saveDraft(text: string): Promise<void> {
		const draftPath = this.#draftPath();
		if (!draftPath || !this.#persist) return;

		if (text.length === 0) {
			try {
				await this.#storage.unlink(draftPath);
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
		if (draftWillMaterializeMetadataOnlyFile) {
			await this.#writeDraftOnlySessionMarker();
			this.#draftOnlySessionCleanupArmed = true;
		}
		await this.#storage.writeText(draftPath, text);
	}

	async consumeDraft(): Promise<string | null> {
		const draftPath = this.#draftPath();
		if (!draftPath) return null;

		let draft: string;
		try {
			draft = await this.#storage.readText(draftPath);
		} catch (err) {
			if (isEnoent(err)) return null;
			throw err;
		}

		try {
			await this.#storage.unlink(draftPath);
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
		if (this.#entries.every(isDraftOnlyMetadataEntry) && this.#hasDraftOnlySessionMarker())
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
		for (const discard of this.#discardsInFlight) discard.recorded.add(entry.id);
		this.#notifyEntryAppended(entry);
		await this.#persistTitleChangeEntry(entry, { title, source, updatedAt: timestamp });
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
		const storage = defaultSessionStorage();
		// The header id is what the lease is keyed on; a null claim means
		// another live process owns the session, so leave it alone. A backend
		// with no process-owned lock (a shared table) has no lease to take.
		const sessionId = await readSessionHeaderId(sessionPath, storage);
		if (!sessionId) return null;
		const probe = storage.claimSession ? storage.claimSession(sessionId, sessionPath) : () => {};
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
	 * Journal an idle recap for this session in history.db. Recaps never enter
	 * the session file or LLM context; in-memory sessions are not journaled.
	 * Every other store journals them, a `SqlSessionStorage` or
	 * `RedisSessionStorage` as files do: the archive's recap views and a
	 * resumed session's recap line read only this journal, so a store left
	 * out would show no recap at all.
	 */
	recordRecap(recap: string): void {
		if (this.#persist && !(this.#storage instanceof MemorySessionStorage)) {
			recordSessionRecap(this.#sessionId, this.#cwd, recap);
		}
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
			providerReplayThroughEntryId: options.providerReplayThroughEntryId,
			details: options.details,
			fromExtension: options.fromExtension,
			preserveData: options.preserveData,
		};
		this.#recordEntry(entry);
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
		this.#bodyRevision++;
		if (!this.#persist || !this.#sessionFile) return;
		await this.#rewriteAtomically();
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

	/**
	 * Build the session context (LLM messages), or — with `{ transcript: true }` —
	 * the full-history display transcript, from the current leaf path.
	 */
	buildSessionContext(options?: BuildSessionContextOptions): SessionContext {
		return buildSessionContext(this.#entries, this.#index.leafId(), this.#index.entriesById(), {
			resolveFrameData: data => this.resolveFrameData(data),
			...options,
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
		if (this.#header.taskPromptCacheKey === key && this.#header.providerPromptCacheKey === undefined) return;
		this.#header.taskPromptCacheKey = key;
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
	 * off-branch instead. Both paths add a metadata-only branch marker, making
	 * the selected path durable.
	 *
	 * A removed assistant turn was still billed, so its usage is re-journaled as
	 * an off-branch `model_usage` entry; session totals and `omp stats` keep
	 * counting it. A subtree preserved off-branch keeps its own usage.
	 *
	 * The new entries and the removal reach the store only through one atomic
	 * rewrite, and memory changes only once that rewrite landed. An entry this
	 * manager records while the discard is in flight follows the marker, as
	 * after a discard that landed before it. A rewrite that meets another
	 * writer's change keeps that writer's entries on file storage; on a store
	 * that defers publishes it rejects with `SessionWriteConflictError` and
	 * leaves the file, the id and memory as they were (docs/session.md). The
	 * session's next entry then recovers it (a discard or rewrite retried
	 * before that entry is refused again).
	 */
	async discardEntryDurably(entryId: string): Promise<void> {
		if (!this.#index.get(entryId)) return;
		const ids = this.#discardIds();
		const scope: DiscardScope = { entryId, leafAtCall: this.#index.leafId(), recorded: new Set() };
		if (!this.#persist || !this.#sessionFile) {
			const plan = this.#planDiscard(scope, ids);
			if (plan) this.#applyDiscard(plan, scope);
			return;
		}
		this.#discardsInFlight.add(scope);
		try {
			for (let attempt = 1; ; attempt++) {
				let plan: DiscardPlan | undefined;
				let landed = false;
				await this.#rewriteAtomically({
					serialize: () => {
						plan = this.#planDiscard(scope, ids);
						return this.#serializeBody(plan?.entries);
					},
					landed: () => {
						if (landed) return;
						landed = true;
						if (plan) this.#applyDiscard(plan, scope);
					},
				});
				if (landed || this.#released || !this.#persist || !this.#sessionFile || !this.#index.get(entryId)) return;
				// A rewrite of the journal as it stood superseded this one: memory is unchanged, so publish the discard again.
				if (attempt >= MAX_WRITE_CONFLICT_RECOVERIES) {
					throw new Error(
						`Discarding session entry ${entryId} was superseded ${attempt} times; the session is unchanged.`,
					);
				}
			}
		} finally {
			this.#discardsInFlight.delete(scope);
		}
	}

	/** Fresh ids for a discard's new entries. */
	#discardIds(): DiscardIds {
		const usageId = generateId(this.#index);
		let markerId = generateId(this.#index);
		while (markerId === usageId) markerId = generateId(this.#index);
		return { usageId, markerId, timestamp: nowIso(), runtime: currentRuntimeIdentity() };
	}

	/**
	 * The journal with `scope.entryId` discarded (see {@link discardEntryDurably}),
	 * read from memory as it stands and changing nothing: known metadata
	 * children chained onto the entry's parent (as copies) and the entry
	 * removed, or the subtree kept off-branch; then the re-journaled usage, the
	 * branch marker, and the entries this manager recorded since the call,
	 * which follow the marker (see {@link #followDiscardMarker}).
	 */
	#planDiscard(scope: DiscardScope, ids: DiscardIds): DiscardPlan | undefined {
		const { entryId, recorded } = scope;
		const entry = this.#index.get(entryId);
		if (!entry) return undefined;
		const children = this.#index.childrenOf(entryId).filter(child => !recorded.has(child.id));
		const canReparentChildren = children.every(
			child => child.type === "service_tier_change" || child.type === "sampling_change",
		);
		let leafId = entry.parentId;
		let entries = this.#entries.filter(candidate => !recorded.has(candidate.id));
		let removedId: string | undefined;
		const added: SessionEntry[] = [];
		if (canReparentChildren) {
			const reparented = new Map<string, SessionEntry>();
			for (const child of children) {
				if (child.type === "sampling_change") {
					reparented.set(child.id, { ...child, parentId: leafId, activeLeafId: leafId });
				} else {
					reparented.set(child.id, { ...child, parentId: leafId });
					leafId = child.id;
				}
			}
			removedId = entryId;
			entries = entries
				.filter(candidate => candidate.id !== entryId)
				.map(candidate => reparented.get(candidate.id) ?? candidate);
			if (entry.type === "message" && entry.message.role === "assistant") {
				const { api, provider, model, usage, stopReason, errorMessage } = entry.message;
				// Off-branch like late usage: totals count every entry, and the kept
				// chain stays made of entries collab guests replicate.
				added.push({
					type: "model_usage",
					id: ids.usageId,
					parentId: leafId,
					timestamp: entry.timestamp,
					runtime: ids.runtime,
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
		const marker: BranchSummaryEntry = {
			type: "branch_summary",
			id: ids.markerId,
			parentId: leafId,
			timestamp: ids.timestamp,
			runtime: ids.runtime,
			fromId: leafId ?? "root",
			summary: "",
			details: { kind: DISCARDED_ENTRY_BRANCH_MARKER, discardedEntryId: entryId },
		};
		added.push(marker);
		const follows = this.#entries
			.filter(candidate => recorded.has(candidate.id))
			.map(candidate => this.#followDiscardMarker(candidate, scope, marker.id));
		return { entries: [...entries, ...added, ...follows], added, markerId: marker.id, removedId };
	}

	/**
	 * `entry`, recorded while a discard was in flight, as it stands after the
	 * discard: when it was recorded on the discarded entry or on the leaf the
	 * discard was called at, it follows the marker instead (a copy), as it
	 * would have after a discard that landed first.
	 */
	#followDiscardMarker(entry: SessionEntry, scope: DiscardScope, markerId: string): SessionEntry {
		const followsParent = entry.parentId === scope.entryId || entry.parentId === scope.leafAtCall;
		if (entry.type === "sampling_change") {
			const followsActiveLeaf = entry.activeLeafId === scope.entryId || entry.activeLeafId === scope.leafAtCall;
			if (!followsParent && !followsActiveLeaf) return entry;
			return {
				...entry,
				parentId: followsParent ? markerId : entry.parentId,
				activeLeafId: followsActiveLeaf ? markerId : entry.activeLeafId,
			};
		}
		return followsParent ? { ...entry, parentId: markerId } : entry;
	}

	/**
	 * Make a landed discard's journal the session's: its entries, then any
	 * entry recorded after its body was serialized, which the next write
	 * publishes. The leaf stays on an entry recorded during the discard, else
	 * it is the marker.
	 */
	#applyDiscard(plan: DiscardPlan, scope: DiscardScope): void {
		const leaf = this.#index.leafId();
		const planned = new Set(plan.entries.map(entry => entry.id));
		const later = this.#entries
			.filter(entry => !planned.has(entry.id) && entry.id !== plan.removedId)
			.map(entry => (scope.recorded.has(entry.id) ? this.#followDiscardMarker(entry, scope, plan.markerId) : entry));
		this.#entries = [...plan.entries, ...later];
		this.#index.rebuild(this.#entries);
		this.#setLeaf(leaf !== null && scope.recorded.has(leaf) ? leaf : plan.markerId);
		this.#bodyRevision++;
		if (later.length > 0) {
			this.#fileIsCurrent = false;
			this.#rewriteRequired = true;
		}
		for (const entry of plan.added) this.#notifyEntryAppended(entry);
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
	 * Returns the new file path, or undefined when not persisting.
	 *
	 * Callers `flush()` first. On a store that defers sync publishes, the
	 * branch's publish supersedes a still-unconfirmed publish of the source,
	 * so entries the source had not yet published reach only the branch.
	 */
	createBranchedSession(
		leafId: string,
		options?: { copyArtifacts?: boolean; subagentTree?: SubagentTreeSpend },
	): string | undefined {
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
		this.#artifactManagerLocalRoot = null;
		this.#forceFileCreation = this.#persist;

		if (!this.#persist) {
			this.#sessionFile = undefined;
			this.#fileIsCurrent = false;
			this.#rewriteRequired = false;
			return undefined;
		}

		this.#sessionFile = newSessionFile;
		if (options?.copyArtifacts && sourceSessionFile) {
			this.#pendingArtifactCopy = {
				sessionFile: newSessionFile,
				done: copySessionArtifacts(sourceSessionFile, newSessionFile, this.#storage),
			};
		}
		this.#expectedDiskSize = null;
		this.#rewriteSynchronously();
		this.#rememberBreadcrumb(this.#cwd, newSessionFile);
		return newSessionFile;
	}

	/** Resolve the canonical default session directory for a cwd. */
	static getDefaultSessionDir(
		cwd: string,
		agentDir?: string,
		storage: SessionStorage = defaultSessionStorage(),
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
		storage: SessionStorage = defaultSessionStorage(),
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
	static createEmptySessionFile(cwd: string, storage: SessionStorage = defaultSessionStorage()): string {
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
		storage: SessionStorage = defaultSessionStorage(),
		options?: {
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
		let sourceEntries: FileEntry[];
		try {
			sourceEntries = await loadEntriesFromFile(sourcePath, storage, { throwIfMissing: true });
		} catch (err) {
			if (isEnoent(err) || isEnotdir(err)) throw new ForkSourceNotFoundError(sourcePath);
			throw err;
		}
		migrateToCurrentVersion(sourceEntries);
		await resolveBlobRefsInEntries(sourceEntries, manager.#blobs);

		const sourceHeader = sourceEntries.find(entry => entry.type === "session") as SessionHeader | undefined;
		const history = sourceEntries.filter(entry => entry.type !== "session") as SessionEntry[];
		normalizeLoadedUsage(history);
		if (options?.resetInheritedCost) SessionManager.#resetInheritedUsageCost(history);
		manager.#resetToNewSession(
			{
				parentSession: sourceHeader?.id,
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
		manager.sanitizeLoadedOpenAIResponsesReplayMetadata();
		if (options?.repairInterruptedTail) {
			SessionManager.#repairForkedInterruptedTail(history, manager.#index.pathTo());
			manager.#index.rebuild(history);
		}
		manager.#forceFileCreation = true;
		await manager.#rewriteAtomically();
		if (options?.copyArtifacts !== false) {
			await copySessionArtifacts(sourcePath, manager.#sessionFile!, storage);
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
		storage: SessionStorage = defaultSessionStorage(),
		options?: { initialCwd?: string; parentSession?: string; suppressBreadcrumb?: boolean; throwIfMissing?: boolean },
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
			newSession: { parentSession: options?.parentSession },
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
	 * Whether resuming a session from `storage` may move it into the current
	 * folder without asking: a stranded session ({@link isStrandedIn}), or one
	 * whose project folder was renamed ({@link continueRecent}). Only a storage
	 * with ownership leases can, because the move then refuses while another
	 * live omp process writes the session. A storage without them
	 * (`session.storage: sql`) cannot tell whether a process, on this machine or
	 * another, still has the session open, and a move would send that process's
	 * later entries to the old key; such a session resumes where it is stored.
	 */
	static relocatesUnasked(storage: SessionStorage = defaultSessionStorage()): boolean {
		return storage.claimSession !== undefined;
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
		storage: SessionStorage = defaultSessionStorage(),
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
		storage: SessionStorage = defaultSessionStorage(),
		options: { onSessionContinuation?: (continuation: SessionContinuation) => void } = {},
	): Promise<SessionManager> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const resolvedCwd = path.resolve(cwd);
		// The terminal's last session is looked up in the store this resumes from, not the process default.
		const breadcrumb = await readTerminalBreadcrumbEntry(storage);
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
			breadcrumb.sessionFile = resolveBreadcrumbToInteractiveRoot(breadcrumb.sessionFile, storage);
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
				if (looksLikeMovedProject && !SessionManager.relocatesUnasked(storage)) {
					// A storage without ownership leases (`session.storage: sql`) cannot
					// tell whether another omp process, on this machine or another, still
					// writes the session, and a move would send that process's later
					// entries to the old key: continue the session where it is stored.
					logger.warn(
						"Not re-rooting moved session: its storage cannot tell whether another omp process has it open",
						{
							from: breadcrumbCwd,
							to: resolvedCwd,
						},
					);
					newestInTargetDir = breadcrumb.sessionFile;
				} else if (looksLikeMovedProject) {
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
		storage: SessionStorage = defaultSessionStorage(),
	): Promise<SessionInfo[]> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const sessions = await listSessions(dir, storage);
		return sortPinnedFirst(sessions, await loadPinnedSessionIds());
	}

	/** List all sessions across all project directories, pinned sessions first. */
	static async listAll(storage: SessionStorage = defaultSessionStorage()): Promise<SessionInfo[]> {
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
		storage: SessionStorage = defaultSessionStorage(),
		worktreeScope: "directory" | "repo" = "repo",
		settings?: Settings,
	): Promise<PickerListing> {
		const dir = sessionDir ?? (await SessionManager.getDefaultSessionDirAsync(cwd, undefined, storage));
		const [pinned, siblingDirs] = await Promise.all([
			loadPinnedSessionIds(),
			worktreeScope === "repo" ? worktreeSessionDirs(cwd, dir, { settings, storage }) : [],
		]);
		return listSessionsForPicker(dir, storage, pinned, siblingDirs);
	}

	/** Picker-facing cross-project listing, same rules and passes as {@link listForPicker}. */
	static async listAllForPicker(storage: SessionStorage = defaultSessionStorage()): Promise<PickerListing> {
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
			retryFallback: entry.retryFallback,
			readOnly: entry.readOnly,
			outputSchema: entry.outputSchema,
			outputSchemaMode: entry.outputSchemaMode,
			restrictToolNames: entry.restrictToolNames,
			readSummarize: entry.readSummarize,
			spawns: entry.spawns,
			advisor: entry.advisor,
			isolated: entry.isolated,
			...(entry.compactionThreshold !== undefined ? { compactionThreshold: entry.compactionThreshold } : undefined),
			...(entry.workPoolYieldItems !== undefined ? { workPoolYieldItems: entry.workPoolYieldItems } : undefined),
			...(entry.parentToolCallId !== undefined ? { parentToolCallId: entry.parentToolCallId } : undefined),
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
