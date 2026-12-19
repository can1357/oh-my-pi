import type { Database } from "bun:sqlite";
import type * as fsNode from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type ApiKey,
	type AssistantMessage,
	type CacheRetention,
	completeSimple,
	Effort,
	type Model,
	retryTransientCompletion,
} from "@oh-my-pi/pi-ai";
import { clampThinkingLevelForModel } from "@oh-my-pi/pi-catalog/model-thinking";
import {
	getAgentDbPath,
	getMemoriesDir,
	isEnoent,
	isRecord,
	logger,
	parseJsonlLenient,
	peekFile,
	prompt,
} from "@oh-my-pi/pi-utils";

import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { redactMemorySecrets as redactSecrets } from "../memory-backend/redact";
import type {
	MemoryBackendSaveInput,
	MemoryBackendSaveResult,
	PendingInstructionsCommit,
} from "../memory-backend/types";
import consolidationTemplate from "../prompts/memories/consolidation.md" with { type: "text" };
import consolidationSystemTemplate from "../prompts/memories/consolidation_system.md" with { type: "text" };
import readPathTemplate from "../prompts/memories/read-path.md" with { type: "text" };
import stageOneInputTemplate from "../prompts/memories/stage_one_input.md" with { type: "text" };
import stageOneSystemTemplate from "../prompts/memories/stage_one_system.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { journalCompletion } from "../session/model-usage-journal";
import { MEMORY_SNAPSHOT_ENTRY_TYPE } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import { writeFileAtomically } from "../utils/atomic-file";
import {
	claimStage1Jobs,
	clearMemoryData as clearMemoryDataInDb,
	closeMemoryDb,
	enqueueGlobalWatermark,
	heartbeatGlobalJob,
	listStage1OutputsForGlobal,
	type MemoryThread,
	markGlobalPhase2Failed,
	markGlobalPhase2FailedUnowned,
	markGlobalPhase2Succeeded,
	markStage1Failed,
	markStage1SucceededNoOutput,
	markStage1SucceededWithOutput,
	normalizeScopeCwd,
	openMemoryDb,
	type Stage1Claim,
	type Stage1OutputRow,
	tryClaimGlobalPhase2Job,
	upsertThreads,
} from "./storage";

import {
	cfgMemoriesFallbackTokenLimit,
	cfgMemoriesMaxRawMemoriesForGlobal,
	cfgMemoriesMaxRolloutAgeDays,
	cfgMemoriesMaxRolloutsPerStartup,
	cfgMemoriesMinRolloutIdleHours,
	cfgMemoriesPhase1InputTokenLimit,
	cfgMemoriesPhase2HeartbeatSeconds,
	cfgMemoriesPhase2LeaseSeconds,
	cfgMemoriesPhase2RetryDelaySeconds,
	cfgMemoriesRolloutPayloadPercent,
	cfgMemoriesStage1Concurrency,
	cfgMemoriesStage1LeaseSeconds,
	cfgMemoriesStage1RetryDelaySeconds,
	cfgMemoriesSummaryInjectionTokenLimit,
	cfgMemoriesThreadScanLimit,
} from "./settings";
import { cfgMemoryBackend } from "../memory-backend/settings";

interface MemoryRuntimeConfig {
	enabled: boolean;
	maxRolloutsPerStartup: number;
	maxRolloutAgeDays: number;
	minRolloutIdleHours: number;
	threadScanLimit: number;
	maxRawMemoriesForGlobal: number;
	stage1Concurrency: number;
	stage1LeaseSeconds: number;
	stage1RetryDelaySeconds: number;
	phase2LeaseSeconds: number;
	phase2RetryDelaySeconds: number;
	phase2HeartbeatSeconds: number;
	rolloutPayloadPercent: number;
	phase1InputTokenLimit: number;
	fallbackTokenLimit: number;
	summaryInjectionTokenLimit: number;
}

interface Stage1Stats {
	claimed: number;
	succeeded: number;
	succeededNoOutput: number;
	failed: number;
	produced: number;
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

interface Stage1OutputSchema {
	raw_memory: string;
	rollout_summary: string;
	rollout_slug: string | null;
}

interface ConsolidationSkillFileSchema {
	path: string;
	content: string;
}

interface ConsolidationSkillSchema {
	name: string;
	content?: string;
	scripts?: ConsolidationSkillFileSchema[];
	templates?: ConsolidationSkillFileSchema[];
	examples?: ConsolidationSkillFileSchema[];
}
interface ConsolidationOutputSchema {
	memory_md: string;
	memory_summary: string;
	skills: ConsolidationSkillSchema[];
}

/**
 * Start the background memory startup pipeline.
 *
 * Skips for ephemeral sessions, subagent sessions, disabled settings, or DB failures.
 */
export function startMemoryStartupTask(options: {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	taskDepth: number;
}): void {
	const { session, settings, modelRegistry, agentDir, taskDepth } = options;
	const cfg = loadMemoryConfig(settings);
	if (!cfg.enabled) return;
	if (taskDepth > 0) return;
	if (!session.sessionManager.getSessionFile()) return;

	const dbPath = getAgentDbPath(agentDir);
	try {
		const db = openMemoryDb(dbPath);
		closeMemoryDb(db);
	} catch (error) {
		logger.debug("Memory startup skipped: state DB unavailable", { error: String(error) });
		return;
	}

	const signal = session.beginLocalMemoryStartup?.() ?? new AbortController().signal;
	void runMemoryStartup({ session, settings, modelRegistry, agentDir, config: cfg, signal })
		.catch(error => {
			if (!signal.aborted) logger.warn("Memory startup failed", { error: String(error) });
		})
		.finally(() => session.endLocalMemoryStartup?.(signal));
}

/**
 * Transcript a memory prompt block is built for and recorded in.
 *
 * The branch view and the custom-entry append are optional so a caller that
 * only holds a session file (a preview, a test double) can still ask for the
 * memory block; such a transcript simply keeps no snapshot in the session file.
 */
export type MemoryTranscript = Pick<SessionManager, "getSessionFile"> &
	Partial<Pick<SessionManager, "getBranchView" | "appendCustomEntry">>;

interface MemoryInstructionSession {
	sessionManager: MemoryTranscript;
	agent?: { state: { messages: readonly unknown[] } };
}

interface MemoryToolDeveloperInstructionsSnapshot {
	summary: string;
	learned: string;
}

// The first user message means a request was built from the current prompt,
// and any signed thinking it returns is bound to that prompt.
function memoryConversationStarted(session: MemoryInstructionSession): boolean {
	return (session.agent?.state.messages.length ?? 0) > 0;
}

/** Memory block state of one transcript in this process. */
interface TranscriptMemoryState {
	/** Session file the state belongs to; another session file invalidates it. */
	sessionFile: string | undefined;
	/** Normalized project scope the state belongs to. */
	scope: string;
	/** Clear token the content was read under. */
	token: string | undefined;
	/**
	 * Id of the branch entry the state was derived from.
	 *
	 * The active branch decides which snapshot the prompt carries: when the
	 * leaf moves off that entry, the state no longer describes this branch and
	 * the next build reselects the snapshot the branch holds.
	 */
	recordedEntryId: string | undefined;
	/**
	 * Id of the branch leaf the state was staged on; `null` for an empty branch.
	 *
	 * The commit that records the staged snapshot must land on the branch it
	 * was staged for: the branch still holds this leaf while the leaf only
	 * grew, and lost it when the leaf moved onto another branch.
	 */
	stagedLeafId: string | null;
	/** The memory files' content the prompt block is built from, bounded. */
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined;
	/**
	 * The lessons as the memory files held them, before the injection budget.
	 *
	 * Only the bounded content is staged and recorded, but a startup refresh
	 * that shortens the summary frees budget: refilling it from these lessons
	 * keeps lessons that were present at session start from being dropped.
	 */
	rawLearned: string;
	/** The rendered prompt block. */
	value: string | undefined;
	/** The snapshot is not in the transcript yet; the prompt commit records it. */
	pending: boolean;
	/**
	 * A prompt dropped this block, so its staging was cancelled.
	 *
	 * The state stays registered so a later prompt that carries the block
	 * again (with no rebuild in between) can re-arm and record it, but a
	 * build must not reuse it: the next build reads the memory files again
	 * instead of serving the block the dropped prompt rejected.
	 */
	cancelled?: boolean;
}

const memoryStateByTranscript = new WeakMap<MemoryTranscript, TranscriptMemoryState>();
/**
 * Lessons a project's memory files held the last time it was read without a
 * transcript, before the injection budget was applied, with the token they
 * were read under.
 */
const memoryBaselineByRoot = new Map<string, { learned: string; token: string | undefined }>();

/**
 * Per-project file holding the identity token of one memory root.
 *
 * The token names a memory store: two roots — another `agentDir`, another
 * project directory — never share it, so a snapshot recorded under one root
 * cannot be restored under another. It also retires snapshots: a `/memory
 * clear` writes a fresh token, so every snapshot taken before it, on any
 * branch of any session of the project, is rejected and the memory is read
 * from disk again. The token is a random value, not a timestamp: two clears in
 * the same millisecond must still retire the snapshots between them.
 */
function memoryClearTokenPath(memoryRoot: string): string {
	return `${memoryRoot}.clear-token`;
}

/**
 * The memory root's identity token, created on first use.
 *
 * An unreadable or unwritable token is not a prompt-build failure: it yields
 * `undefined`, which matches no recorded token, so snapshots are not restored
 * and the memory files are read from disk instead.
 */
async function readMemoryClearToken(memoryRoot: string): Promise<string | undefined> {
	const tokenPath = memoryClearTokenPath(memoryRoot);
	try {
		const existing = (await Bun.file(tokenPath).text()).trim();
		if (existing) return existing;
	} catch (error) {
		if (!isEnoent(error)) {
			logger.debug("Memory clear token unreadable", { tokenPath, error: String(error) });
			return undefined;
		}
	}
	try {
		await writeMemoryClearToken(memoryRoot);
		return (await Bun.file(tokenPath).text()).trim() || undefined;
	} catch (error) {
		logger.debug("Memory clear token unavailable", { tokenPath, error: String(error) });
		return undefined;
	}
}

/**
 * Publish a fresh token for the memory root.
 *
 * Routed through the shared atomic write: a process that dies between the
 * truncate and the write must not leave an empty token behind, which would
 * re-validate every snapshot taken before the clear, and publication gets
 * the Windows share-lock retries the shared helper owns.
 */
async function writeMemoryClearToken(memoryRoot: string): Promise<void> {
	const tokenPath = memoryClearTokenPath(memoryRoot);
	await fs.mkdir(path.dirname(tokenPath), { recursive: true });
	await writeFileAtomically(tokenPath, crypto.randomUUID());
}

/**
 * A memory snapshot recorded on a transcript's active branch.
 */
interface RecordedMemorySnapshot {
	/** Id of the transcript entry holding it. */
	entryId: string;
	/** The memory files' content it holds. */
	snapshot: MemoryToolDeveloperInstructionsSnapshot;
}

/**
 * The snapshot recorded on the transcript's branch that still applies.
 *
 * `undefined` when the branch holds none, a malformed one, one taken for
 * another project scope, or one taken before the project's last clear: such a
 * snapshot holds memory the session may not use, so the memory files are read
 * from disk instead.
 */
function findRecordedMemorySnapshot(
	transcript: MemoryTranscript,
	scope: string,
	token: string | undefined,
): RecordedMemorySnapshot | undefined {
	const branch = transcript.getBranchView?.();
	if (!branch) return undefined;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "custom" || entry.customType !== MEMORY_SNAPSHOT_ENTRY_TYPE) continue;
		const data = entry.data;
		if (!isRecord(data)) return undefined;
		if (typeof data.summary !== "string" || typeof data.learned !== "string") return undefined;
		if (typeof data.scope !== "string" || data.scope !== scope) return undefined;
		if (typeof data.token !== "string" || data.token !== token) return undefined;
		return { entryId: entry.id, snapshot: { summary: data.summary, learned: data.learned } };
	}
	return undefined;
}

/**
 * Whether the transcript's active branch records a memory block of its own.
 *
 * Shape only — the block's scope and token are validated by
 * {@link findRecordedMemorySnapshot}. A caller uses this to know that the
 * branch carries a block at all, and so that its own prompt must be rebuilt
 * from the branch before the next request.
 */
export function branchRecordsMemorySnapshot(transcript: MemoryTranscript | undefined): boolean {
	const branch = transcript?.getBranchView?.();
	if (!branch) return false;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry.type !== "custom" || entry.customType !== MEMORY_SNAPSHOT_ENTRY_TYPE) continue;
		const data = entry.data;
		return isRecord(data) && typeof data.summary === "string" && typeof data.learned === "string";
	}
	return false;
}

async function readMemoryToolDeveloperInstructionsSnapshot(
	memoryRoot: string,
	settings: Settings,
): Promise<MemoryToolDeveloperInstructionsSnapshot | undefined> {
	const cfg = loadMemoryConfig(settings);
	if (!cfg.enabled) return undefined;

	let summary = "";
	try {
		summary = (await Bun.file(path.join(memoryRoot, "memory_summary.md")).text()).trim();
	} catch {
		// Missing or unreadable summary — injection is best-effort; fall through
		// so any captured lessons still surface on their own.
	}
	const learned = await readLearnedLessons(memoryRoot);
	return { summary, learned };
}

/**
 * The memory content a prompt may carry.
 *
 * The summary and the lessons share ONE injection budget so the combined
 * block stays within `summaryInjectionTokenLimit` (~4 chars/token, matching
 * truncateByApproxTokens). With no summary, lessons get the whole budget.
 * Clamp to 0: truncateByApproxTokens appends a marker, so a truncated summary
 * can exceed `limit * 4` chars and drive the remainder negative — when the
 * summary already fills the budget, lessons are simply dropped.
 *
 * Only bounded content is staged and recorded: the memory files can hold far
 * more than a prompt can use, and a transcript that carried the surplus
 * would grow with the whole memory store instead of the block it injected.
 * `undefined` when nothing is injectable — an empty store, or a budget that
 * leaves no room.
 */
function boundMemorySnapshot(
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined,
	settings: Settings,
): MemoryToolDeveloperInstructionsSnapshot | undefined {
	if (!snapshot) return undefined;
	const cfg = loadMemoryConfig(settings);
	if (!cfg.enabled) return undefined;

	const summaryOut = snapshot.summary
		? truncateByApproxTokens(snapshot.summary, cfg.summaryInjectionTokenLimit).trim()
		: "";
	const learnedBudget = Math.max(0, cfg.summaryInjectionTokenLimit - Math.ceil(summaryOut.length / 4));
	const learnedOut =
		snapshot.learned && learnedBudget > 0 ? truncateByApproxTokens(snapshot.learned, learnedBudget).trim() : "";
	if (!summaryOut && !learnedOut) return undefined;
	return { summary: summaryOut, learned: learnedOut };
}

/**
 * The prompt block of a memory snapshot.
 *
 * The snapshot is bounded already, so the block carries exactly the content
 * the snapshot holds: a recorded snapshot rebuilds the very same block, and
 * the recorded content stays as small as the block it stands for.
 */
function renderMemoryToolDeveloperInstructionsSnapshot(
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined,
	settings: Settings,
): string | undefined {
	if (!snapshot) return undefined;
	const cfg = loadMemoryConfig(settings);
	if (!cfg.enabled) return undefined;
	if (!snapshot.summary && !snapshot.learned) return undefined;

	return prompt.render(readPathTemplate, {
		memory_summary: snapshot.summary,
		learned: snapshot.learned,
	});
}

/**
 * Drop the transcript's memory block after an explicit memory state change
 * that must affect the active conversation immediately, such as `/memory
 * clear`. The next build reads the memory files again and records the result.
 */
export function clearMemoryToolDeveloperInstructionsCache(transcript: MemoryTranscript | undefined): void {
	if (transcript) memoryStateByTranscript.delete(transcript);
}

/**
 * Id of the entry the transcript's active branch ends on.
 *
 * `null` for an empty branch. The active branch is the path to the leaf, so it
 * still holds a staged leaf while the leaf only grew, and lost it when the
 * leaf moved onto another branch.
 */
function activeBranchLeafId(transcript: MemoryTranscript): string | null {
	const branch = transcript.getBranchView?.();
	if (!branch || branch.length === 0) return null;
	return branch[branch.length - 1].id;
}

/**
 * Whether the transcript still sits on the branch a snapshot was staged for.
 *
 * The session file must match: a session switch keeps the transcript object
 * but swaps the file behind it. The branch must still hold the staged leaf, so
 * a branch that grew keeps the snapshot and a leaf that moved onto another
 * branch loses it.
 */
function stagedBranchStillHolds(transcript: MemoryTranscript, state: TranscriptMemoryState): boolean {
	if ((transcript.getSessionFile() ?? undefined) !== state.sessionFile) return false;
	const branch = transcript.getBranchView?.();
	if (!branch) return false;
	if (state.stagedLeafId === null) return true;
	return branch.some(entry => entry.id === state.stagedLeafId);
}

/**
 * The callback that records the memory block a prompt was built from.
 *
 * The transcript must not claim a memory block the session never sent: the
 * snapshot is staged by the build and recorded only once the prompt that
 * carries it commits.
 */
function memorySnapshotRecorder(transcript: MemoryTranscript, state: TranscriptMemoryState): () => void {
	return () => {
		if (!state.pending) return;
		state.pending = false;
		// The snapshot belongs to the branch it was staged for. A session switch
		// or a leaf move since the staging would record it on another branch,
		// whose transcript would then restore a block it never carried.
		if (!stagedBranchStillHolds(transcript, state)) {
			logger.debug("Discarded a stale memory snapshot commit", { sessionFile: state.sessionFile });
			return;
		}
		const staged = state.snapshot;
		// The state this process holds may have moved on (the startup refresh
		// adopts a newer summary); it keeps its own pending flag, so only the
		// recorded entry is carried over.
		const current = memoryStateByTranscript.get(transcript);
		const recorded = findRecordedMemorySnapshot(transcript, state.scope, state.token);
		if (recorded && recorded.snapshot.summary === staged?.summary && recorded.snapshot.learned === staged?.learned) {
			// The snapshot now lives on this branch: a leaf that moves off that
			// entry re-stages the block for the branch it moved to.
			state.stagedLeafId = recorded.entryId;
			if (current) {
				current.recordedEntryId = recorded.entryId;
				current.stagedLeafId = recorded.entryId;
			}
			return;
		}
		// Without a token the memory root has no identity to record against, so
		// no snapshot could be validated on resume: leave the branch without one
		// rather than claim a block that can never be restored.
		if (state.token === undefined) return;
		const entryId = transcript.appendCustomEntry?.(MEMORY_SNAPSHOT_ENTRY_TYPE, {
			summary: staged?.summary ?? "",
			learned: staged?.learned ?? "",
			scope: state.scope,
			token: state.token,
		});
		if (!entryId) return;
		state.stagedLeafId = entryId;
		if (current) {
			current.recordedEntryId = entryId;
			current.stagedLeafId = entryId;
		}
	};
}

/**
 * Rebind the transcript's memory state to the session file it now writes to.
 *
 * A branch into a new session file replaces the file but keeps the base
 * prompt — and with it the memory block that prompt carries. The staged
 * snapshot still names the source file, so the recorder that would record it
 * drops it as stale: the new session's transcript would claim no memory block
 * at all, and a later resume rereads the memory files and rebuilds a
 * different prompt.
 */
export function rebindMemorySnapshotSessionFile(transcript: MemoryTranscript | undefined): void {
	if (!transcript) return;
	const state = memoryStateByTranscript.get(transcript);
	if (!state) return;
	const sessionFile = transcript.getSessionFile() ?? undefined;
	if (sessionFile === state.sessionFile) return;
	state.sessionFile = sessionFile;
	// The snapshot now belongs to the branch the new file holds.
	state.stagedLeafId = activeBranchLeafId(transcript);
	state.pending = state.snapshot !== undefined;
	state.cancelled = false;
}

/**
 * The callback that records the memory block a prompt was built from.
 *
 * The transcript must not claim a memory block the session never sent: the
 * snapshot is staged by the build and recorded only once the prompt that
 * carries it commits. Returns `undefined` when nothing is staged.
 */
export function pendingMemorySnapshotCommit(transcript: MemoryTranscript | undefined): (() => void) | undefined {
	if (!transcript) return undefined;
	const state = memoryStateByTranscript.get(transcript);
	if (!state?.pending) return undefined;
	return memorySnapshotRecorder(transcript, state);
}

/**
 * Whether a prompt still carries the staged memory block.
 *
 * The block is embedded in the project prompt, so a caller that replaces the
 * prompt wholesale drops it. Matching ignores whitespace runs: the rendered
 * prompt re-flows the block it embeds, and a replacement may split it across
 * the prompt's parts — the provider receives the whole block either way, so
 * the parts are joined with whitespace instead of matched one by one.
 */
function promptCarriesMemoryBlock(promptParts: readonly string[], memoryBlock: string | undefined): boolean {
	if (!memoryBlock) return false;
	const needle = memoryBlock.replace(/\s+/g, " ").trim();
	if (!needle) return false;
	// A replacement may split the block across parts at any boundary, so both
	// readings are accepted: the parts as separate messages (their boundary
	// reads as whitespace) and the parts concatenated, which is what a provider
	// handed one joined string receives — a mid-word split leaves the text
	// intact there, and only there.
	const separated = promptParts.join(" ").replace(/\s+/g, " ").trim();
	const concatenated = promptParts.join("").replace(/\s+/g, " ").trim();
	return separated.includes(needle) || concatenated.includes(needle);
}

/**
 * Unstage a memory block the prompt did not carry.
 *
 * The state stays registered, only its pending flag drops: a one-turn
 * replacement (a `before_agent_start` override that omitted the block) ends
 * and the base prompt — still carrying this block — is sent again without
 * any rebuild in between. Deleting the state would leave that next prompt
 * with nothing staged to record, while keeping it lets the carrying
 * prompt's commit re-arm the staging (see {@link stagedMemorySnapshot}).
 * Until a prompt carries the block again, `pendingMemorySnapshotCommit`
 * stays `undefined`, so nothing records the rejected block.
 * A build in between must not reuse it either: it reads the memory files
 * again instead of serving the rejected block (see `cancelled`).
 */
function cancelStagedMemorySnapshot(state: TranscriptMemoryState): void {
	state.pending = false;
	state.cancelled = true;
}

/**
 * The memory block staged for a prompt, and the commit that records it.
 *
 * The block is staged by the build and recorded only once the prompt carrying
 * it commits. A prompt that replaced the block — an override that dropped it,
 * or an empty prompt — cancels the staging instead: the transcript must not
 * claim a memory block the session never sent. The cancelled staging is
 * re-armed by the next prompt that carries the block again.
 *
 * The branch the prompt is built for decides where the snapshot lands: a leaf
 * that moved off the entry it was staged on re-stages it, so the branch the
 * user continued on records a snapshot of its own instead of inheriting the
 * one of the branch it left.
 *
 * `undefined` when nothing is staged: the memory files hold no injectable
 * content.
 */
export function stagedMemorySnapshot(transcript: MemoryTranscript | undefined): PendingInstructionsCommit | undefined {
	if (!transcript) return undefined;
	const state = memoryStateByTranscript.get(transcript);
	if (!state || state.snapshot === undefined) return undefined;
	return {
		commit(promptParts: readonly string[]) {
			if (!stagedBranchStillHolds(transcript, state)) {
				// The leaf moved onto another branch. A branch that records a
				// memory block of its own already carries the block its prompt
				// must send: the block staged for the branch the leaf left is
				// not recorded there, or the destination would end up with two
				// snapshots and a resume would restore the wrong one. A branch
				// that records none is staged again, so the branch the user
				// continued on records a snapshot of its own.
				if (findRecordedMemorySnapshot(transcript, state.scope, state.token)) {
					cancelStagedMemorySnapshot(state);
					return undefined;
				}
				state.stagedLeafId = activeBranchLeafId(transcript);
				state.pending = true;
			}
			if (!promptCarriesMemoryBlock(promptParts, state.value)) {
				cancelStagedMemorySnapshot(state);
				return undefined;
			}
			// The prompt carries the block, so a staging cancelled by an
			// earlier one-turn replacement that dropped it is re-armed: this
			// prompt is the first one that actually sends the block.
			state.pending = true;
			state.cancelled = false;
			return memorySnapshotRecorder(transcript, state);
		},
	};
}

/**
 * Record the memory block a prompt carries on the transcript's current branch.
 *
 * A branch move — a rewind, an `ask` re-answer, a manual tool replay — leaves
 * the prompt carrying the memory block while the branch the session continues
 * on holds no snapshot of its own: a later resume rereads the memory files and
 * rebuilds a different prompt. Recording the block on that branch keeps the
 * transcript and the prompt in sync.
 *
 * Returns true when the branch recorded a snapshot.
 */
export function recordMemorySnapshotOnCurrentBranch(
	transcript: MemoryTranscript | undefined,
	promptParts: readonly string[],
): boolean {
	const recorder = stagedMemorySnapshot(transcript)?.commit(promptParts);
	if (!recorder) return false;
	recorder();
	return true;
}

/**
 * Refresh the active session's consolidated-memory snapshot after startup maintenance.
 *
 * Startup may finish after the first prompt build and write `memory_summary.md`.
 * The session adopts that summary only while it holds no messages: once a
 * request went out, signed thinking is bound to the prompt it carried, so the
 * new summary waits for the next session, whose transcript records its own
 * snapshot. It must not reread `learned.md`, because a `learn` call racing with
 * startup belongs to the next session's memory prompt, not the active
 * prompt-cache prefix.
 */
export async function refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
	session: MemoryInstructionSession,
	agentDir: string,
	cwd: string,
	settings: Settings,
): Promise<void> {
	if (memoryConversationStarted(session)) return;
	const transcript = session.sessionManager;
	const root = getMemoryRoot(agentDir, cwd);
	const scope = normalizeScopeCwd(cwd);
	const sessionFile = transcript.getSessionFile() ?? undefined;
	// The clear token is read before the memory files: a clear that lands while
	// they are read leaves this snapshot under the older token, so it is
	// rejected instead of restoring cleared memory.
	const token = await readMemoryClearToken(root);
	const current = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
	if (memoryConversationStarted(session)) return;
	// A clear that raced the read retired the snapshot: keep the cleared state.
	if ((await readMemoryClearToken(root)) !== token) return;
	// The conversation may have started while the token was read: the turn
	// that went out was built from the old prompt, so the consolidated
	// snapshot belongs to the next session, not to this one.
	if (memoryConversationStarted(session)) return;

	const state = memoryStateByTranscript.get(transcript);
	const pinned =
		state && state.sessionFile === sessionFile && state.scope === scope && state.token === token ? state : undefined;
	const baseline = memoryBaselineByRoot.get(root);
	const baselineLearned = baseline && baseline.token === token ? baseline.learned : undefined;
	// The lessons the session was started from, before any injection budget
	// trimmed them. A consolidated summary that is shorter than the one the
	// session started with frees budget; refilling it from these lessons keeps
	// lessons that were present at session start from being dropped here.
	// A transcript this process has not built for yet (a resumed session whose
	// startup refresh lands before its first build) holds neither a pinned
	// state nor a baseline: the snapshot its branch recorded carries the
	// lessons it was started from, so they are restored from there instead
	// of caching a lessons-less block under that snapshot's entry id.
	const recorded = findRecordedMemorySnapshot(transcript, scope, token);
	const learned = pinned?.rawLearned ?? baselineLearned ?? recorded?.snapshot.learned ?? "";
	const snapshot = current
		? boundMemorySnapshot({ summary: current.summary, learned }, settings)
		: recorded?.snapshot
			? boundMemorySnapshot(recorded.snapshot, settings)
			: undefined;
	memoryStateByTranscript.set(transcript, {
		sessionFile,
		scope,
		token,
		// The refreshed block still belongs to the branch the state was derived
		// from: the branch decides whether the state still applies.
		recordedEntryId: recorded?.entryId,
		stagedLeafId: activeBranchLeafId(transcript),
		snapshot,
		rawLearned: learned,
		value: renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings),
		pending: snapshot !== undefined,
	});
}

/**
 * Build memory usage instructions for prompt injection.
 *
 * `cwd` is the session's project directory, the same scope consolidation and
 * `learn` write to; never `settings.getCwd()`, which an embedding host may pin
 * to one directory for sessions spanning several projects.
 *
 * With a transcript, the memory block is pinned: the first build of a session
 * records the content it read in the transcript, and later builds — including
 * those of a process that resumes the session — reuse that record instead of
 * rereading the memory files, so a lesson another session learned or a
 * consolidation that rewrote the summary cannot rewrite the prompt cache.
 */
export async function buildMemoryToolDeveloperInstructions(
	agentDir: string,
	cwd: string,
	settings: Settings,
	transcript?: MemoryTranscript,
): Promise<string | undefined> {
	const root = getMemoryRoot(agentDir, cwd);
	const scope = normalizeScopeCwd(cwd);
	if (!transcript) {
		const token = await readMemoryClearToken(root);
		const raw = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
		// The baseline keeps the lessons before the injection budget: a startup
		// refresh that frees budget refills it from them. An empty store clears
		// the entry this process cached earlier, so a later refresh cannot
		// refill from lessons the files no longer hold.
		if (raw) memoryBaselineByRoot.set(root, { learned: raw.learned, token });
		else memoryBaselineByRoot.delete(root);
		const snapshot = boundMemorySnapshot(raw, settings);
		return renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings);
	}

	const sessionFile = transcript.getSessionFile() ?? undefined;
	const token = await readMemoryClearToken(root);
	// The snapshot the active branch records decides what the prompt carries:
	// a leaf that moved onto another branch must not keep the block of the
	// branch it left.
	const recorded = findRecordedMemorySnapshot(transcript, scope, token);
	// The leaf the snapshot is staged on: the branch it belongs to.
	const stagedLeafId = activeBranchLeafId(transcript);
	const state = memoryStateByTranscript.get(transcript);
	// A cancelled staging is not reusable: its prompt was dropped, so this
	// build reads the current memory files instead of serving the rejected
	// block. It stays registered only so a prompt that carries the block
	// again, with no rebuild in between, can re-arm it.
	const reusable =
		state &&
		!state.cancelled &&
		state.sessionFile === sessionFile &&
		state.scope === scope &&
		state.token === token
			? state
			: undefined;
	if (reusable && reusable.recordedEntryId === recorded?.entryId) {
		// The state still describes the branch it was staged on only while that
		// branch holds the staged leaf. A leaf that moved onto another branch
		// leaves it behind: the commit that would record the snapshot there is
		// rejected as stale, and the state would stay non-pending forever, so
		// the destination branch never records a snapshot of its own. The
		// snapshot is re-staged on the current branch instead, keeping the
		// content this process already built.
		if (!stagedBranchStillHolds(transcript, reusable)) {
			reusable.stagedLeafId = stagedLeafId;
			if (reusable.snapshot !== undefined) reusable.pending = true;
		}
		return reusable.value;
	}

	// The leaf moved off the entry the state was derived from. A branch that
	// records a snapshot of its own wins; a branch that records none keeps the
	// content this process already built and stages it again, so the next
	// commit records it there and a later resume restores the same block
	// instead of rereading the memory files.
	//
	// A recorded snapshot was bounded by the budget in force when it was
	// taken. The budget may have shrunk since, so it is bounded again here:
	// a session resumed under a smaller budget must not inject the old,
	// larger block.
	const recordedSnapshot = recorded?.snapshot ? boundMemorySnapshot(recorded.snapshot, settings) : undefined;
	let snapshot = recordedSnapshot ?? reusable?.snapshot;
	let rawLearned = recorded?.snapshot.learned ?? reusable?.rawLearned ?? "";
	if (!snapshot) {
		const raw = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
		rawLearned = raw?.learned ?? "";
		snapshot = boundMemorySnapshot(raw, settings);
	}
	const value = renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings);
	memoryStateByTranscript.set(transcript, {
		sessionFile,
		scope,
		token,
		recordedEntryId: recorded?.entryId,
		stagedLeafId,
		snapshot,
		rawLearned,
		value,
		pending: snapshot !== undefined,
	});
	return value;
}

/**
 * Clear all persisted memory state and generated artifacts, and retire every
 * snapshot of the project: the next build of any session reads the memory
 * files again instead of restoring cleared memory.
 */
export async function clearMemoryData(agentDir: string, cwd: string): Promise<void> {
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		clearMemoryDataInDb(db, cwd);
	} finally {
		closeMemoryDb(db);
	}
	const memoryRoot = getMemoryRoot(agentDir, cwd);
	// The fresh token retires the recorded snapshots before the memory files
	// go: a clear that dies half-way then leaves the snapshots rejected
	// instead of restoring memory that no longer exists on disk.
	await writeMemoryClearToken(memoryRoot);
	await fs.rm(memoryRoot, { recursive: true, force: true });
	// A builder that read the token above while the files were still on disk
	// persisted the old content under it. A second rotation retires those
	// snapshots too, so a cleared memory cannot be resurrected by a build
	// that overlapped the removal.
	await writeMemoryClearToken(memoryRoot);
}

/**
 * Force-enqueue global consolidation maintenance work.
 */
export function enqueueMemoryConsolidation(agentDir: string, cwd: string, sourceUpdatedAt = unixNow()): void {
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		enqueueGlobalWatermark(db, sourceUpdatedAt, cwd, { forceDirtyWhenNotAdvanced: true });
	} finally {
		closeMemoryDb(db);
	}
}

interface MemoryStartupOptions {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	config: MemoryRuntimeConfig;
	signal: AbortSignal;
}

function isMemoryStartupActive(options: MemoryStartupOptions): boolean {
	return !options.signal.aborted && !options.session.isDisposed && cfgMemoryBackend.get(options.settings) === "local";
}

async function runMemoryStartup(options: MemoryStartupOptions): Promise<void> {
	if (!isMemoryStartupActive(options)) return;
	await runPhase1(options);
	if (!isMemoryStartupActive(options)) return;
	await runPhase2(options);
	if (!isMemoryStartupActive(options)) return;
	await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
		options.session,
		options.agentDir,
		options.session.sessionManager.getCwd(),
		options.settings,
	);
	if (!isMemoryStartupActive(options)) return;
	if (memoryConversationStarted(options.session)) return;
	await options.session.proposeHeadRefresh?.();
}

async function runPhase1(options: MemoryStartupOptions): Promise<void> {
	if (!isMemoryStartupActive(options)) return;
	const { session, modelRegistry, agentDir, config } = options;
	const db = openMemoryDb(getAgentDbPath(agentDir));
	const nowSec = unixNow();
	const workerId = `memory-${process.pid}`;
	const memoryRoot = getMemoryRoot(agentDir, session.sessionManager.getCwd());
	const currentThreadId = session.sessionManager.getSessionId();

	try {
		const threads = await collectThreads(session, currentThreadId);
		if (!isMemoryStartupActive(options)) return;
		upsertThreads(db, threads);

		const phase1Model = await resolveMemoryModel({
			modelRegistry,
			session,
			fallbackRole: "default",
		});
		if (!phase1Model) {
			logger.debug("Phase1 skipped: no model available");
			return;
		}
		const phase1ApiKey = await modelRegistry.getApiKey(phase1Model, session.sessionId);
		if (!phase1ApiKey) {
			logger.debug("Phase1 skipped: no API key for phase1 model", {
				provider: phase1Model.provider,
				model: phase1Model.id,
			});
			return;
		}

		if (!isMemoryStartupActive(options)) return;
		const claims = claimStage1Jobs(db, {
			nowSec,
			threadScanLimit: config.threadScanLimit,
			maxRolloutsPerStartup: config.maxRolloutsPerStartup,
			maxRolloutAgeDays: config.maxRolloutAgeDays,
			minRolloutIdleHours: config.minRolloutIdleHours,
			leaseSeconds: config.stage1LeaseSeconds,
			runningConcurrencyCap: config.stage1Concurrency,
			workerId,
			excludeThreadIds: currentThreadId ? [currentThreadId] : [],
		});
		if (claims.length === 0) return;

		const stats: Stage1Stats = {
			claimed: claims.length,
			succeeded: 0,
			succeededNoOutput: 0,
			failed: 0,
			produced: 0,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		await runWithConcurrency(claims, config.stage1Concurrency, async claim => {
			if (!isMemoryStartupActive(options)) return;
			if (cfgOffline.get(session.settings) && session.model?.provider !== phase1Model.provider) {
				markStage1Failed(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					retryDelaySeconds: config.stage1RetryDelaySeconds,
					reason: "Memory model provider differs from the active session provider",
					nowSec: unixNow(),
				});
				return;
			}
			const result = await runStage1Job({
				claim,
				model: phase1Model,
				session,
				apiKey: modelRegistry.resolver(phase1Model, session.sessionId),
				sessionId: session.sessionId,
				modelMaxTokens: computeModelTokenBudget(phase1Model, config),
				config,
				metadata: session.agent?.metadataForProvider(phase1Model.provider),
			});
			if (!isMemoryStartupActive(options)) return;

			if (result.kind === "failed") {
				logger.error("Memory phase1 stage1 job failed", {
					threadId: claim.threadId,
					rolloutPath: claim.rolloutPath,
					reason: result.reason,
				});
				markStage1Failed(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					retryDelaySeconds: config.stage1RetryDelaySeconds,
					reason: result.reason,
					nowSec: unixNow(),
				});
				stats.failed += 1;
				return;
			}

			if (result.kind === "no_output") {
				markStage1SucceededNoOutput(db, {
					threadId: claim.threadId,
					ownershipToken: claim.ownershipToken,
					sourceUpdatedAt: claim.sourceUpdatedAt,
					nowSec: unixNow(),
					cwd: claim.cwd,
				});
				stats.succeededNoOutput += 1;
				return;
			}

			markStage1SucceededWithOutput(db, {
				threadId: claim.threadId,
				ownershipToken: claim.ownershipToken,
				sourceUpdatedAt: claim.sourceUpdatedAt,
				rawMemory: result.output.rawMemory,
				rolloutSummary: result.output.rolloutSummary,
				rolloutSlug: result.output.rolloutSlug,
				nowSec: unixNow(),
				cwd: claim.cwd,
			});
			stats.succeeded += 1;
			stats.produced += 1;
			if (result.usage) {
				stats.usage.input += result.usage.input;
				stats.usage.output += result.usage.output;
				stats.usage.cacheRead += result.usage.cacheRead;
				stats.usage.cacheWrite += result.usage.cacheWrite;
				stats.usage.total += result.usage.totalTokens || 0;
			}
		});

		logger.debug("Memory phase1 completed", {
			memoryRoot,
			claimed: stats.claimed,
			succeeded: stats.succeeded,
			succeededNoOutput: stats.succeededNoOutput,
			failed: stats.failed,
			produced: stats.produced,
			usage: stats.usage,
		});
	} finally {
		closeMemoryDb(db);
	}
}

async function runPhase2(options: MemoryStartupOptions): Promise<void> {
	if (!isMemoryStartupActive(options)) return;
	const { session, modelRegistry, agentDir, config } = options;
	const cwd = session.sessionManager.getCwd();
	const db = openMemoryDb(getAgentDbPath(agentDir));
	const nowSec = unixNow();
	const workerId = `memory-${process.pid}`;
	const memoryRoot = getMemoryRoot(agentDir, cwd);

	try {
		const claimResult = tryClaimGlobalPhase2Job(db, {
			workerId,
			leaseSeconds: config.phase2LeaseSeconds,
			nowSec,
			cwd,
		});
		if (claimResult.kind !== "claimed") return;

		const claim = claimResult.claim;
		const outputs = listStage1OutputsForGlobal(db, config.maxRawMemoriesForGlobal, cwd);
		const newWatermark = computeCompletionWatermark(claim.inputWatermark, outputs);

		await syncPhase2Artifacts(memoryRoot, outputs);
		if (!isMemoryStartupActive(options)) return;
		if (outputs.length === 0) {
			await cleanupConsolidatedArtifacts(memoryRoot);
			if (!isMemoryStartupActive(options)) return;
			const marked = markGlobalPhase2Succeeded(db, {
				ownershipToken: claim.ownershipToken,
				newWatermark,
				nowSec: unixNow(),
				cwd,
			});
			if (!marked) {
				logger.warn("Phase2 empty-input completion lost ownership", { memoryRoot });
			}
			return;
		}

		if (!isMemoryStartupActive(options)) return;
		const phase2Model = await resolveMemoryModel({
			modelRegistry,
			session,
			fallbackRole: "smol",
		});
		if (!phase2Model) {
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: "No model available for phase2",
				memoryRoot,
				cwd,
			});
			return;
		}
		const phase2ApiKey = await modelRegistry.getApiKey(phase2Model, session.sessionId);
		if (!phase2ApiKey) {
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: "No API key available for phase2",
				memoryRoot,
				cwd,
			});
			return;
		}

		if (!isMemoryStartupActive(options)) return;
		let heartbeatLostOwnership = false;
		const heartbeat = setInterval(() => {
			if (!isMemoryStartupActive(options)) {
				clearInterval(heartbeat);
				return;
			}
			const ok = heartbeatGlobalJob(db, {
				ownershipToken: claim.ownershipToken,
				leaseSeconds: config.phase2LeaseSeconds,
				nowSec: unixNow(),
				cwd,
			});
			if (!ok) {
				heartbeatLostOwnership = true;
				clearInterval(heartbeat);
			}
		}, config.phase2HeartbeatSeconds * 1000);

		try {
			if (!isMemoryStartupActive(options)) return;
			if (cfgOffline.get(session.settings) && session.model?.provider !== phase2Model.provider) {
				throw new Error("Memory model provider differs from the active session provider");
			}
			const consolidated = await runConsolidationModel({
				memoryRoot,
				model: phase2Model,
				session,
				apiKey: modelRegistry.resolver(phase2Model, session.sessionId),
				sessionId: session.sessionId,
				metadata: session.agent?.metadataForProvider(phase2Model.provider),
			});
			if (!isMemoryStartupActive(options)) return;
			await applyConsolidation(memoryRoot, consolidated);
			if (!isMemoryStartupActive(options)) return;
			if (heartbeatLostOwnership) {
				throw new Error("Phase2 lease ownership lost before completion");
			}
			const marked = markGlobalPhase2Succeeded(db, {
				ownershipToken: claim.ownershipToken,
				newWatermark,
				nowSec: unixNow(),
				cwd,
			});
			if (!marked) {
				throw new Error("Phase2 could not mark success: ownership lost");
			}
		} catch (error) {
			if (!isMemoryStartupActive(options)) return;
			markPhase2FailureWithFallback(db, {
				claim,
				retryDelaySeconds: config.phase2RetryDelaySeconds,
				reason: String(error),
				memoryRoot,
				cwd,
				error,
			});
		} finally {
			clearInterval(heartbeat);
		}
	} finally {
		closeMemoryDb(db);
	}
}

function markPhase2FailureWithFallback(
	db: Database,
	params: {
		claim: { ownershipToken: string; inputWatermark: number };
		retryDelaySeconds: number;
		reason: string;
		memoryRoot: string;
		cwd: string;
		error?: unknown;
	},
): void {
	const { claim, retryDelaySeconds, reason, memoryRoot, cwd, error } = params;
	const nowSec = unixNow();
	const strictFailed = markGlobalPhase2Failed(db, {
		ownershipToken: claim.ownershipToken,
		retryDelaySeconds,
		reason,
		nowSec,
		cwd,
	});
	if (strictFailed) return;

	const unownedFailed = markGlobalPhase2FailedUnowned(db, {
		retryDelaySeconds,
		reason,
		nowSec,
		cwd,
	});
	if (!unownedFailed) {
		logger.warn("Phase2 could not mark failure (ownership lost and unowned fallback skipped)", {
			error: error ? String(error) : undefined,
			memoryRoot,
			reason,
			inputWatermark: claim.inputWatermark,
		});
	}
}

/** @internal Exported for unit-testing. */
export async function collectThreads(session: AgentSession, currentThreadId?: string): Promise<MemoryThread[]> {
	const sessionDir = session.sessionManager.getSessionDir();
	const files = await fs.readdir(sessionDir);
	const threads: MemoryThread[] = [];
	for (const name of files) {
		if (!name.endsWith(".jsonl")) continue;
		const fullPath = path.join(sessionDir, name);
		let stat: fsNode.Stats;
		try {
			stat = await fs.stat(fullPath);
		} catch {
			continue;
		}
		let cwd = "";
		let id = name.slice(0, -6);
		try {
			// Bounded head read: session files can grow to hundreds of MBs, but the
			// session header line always lives at line 1 (or line 2 after a title
			// slot). Reading a small head slice avoids full-file read and line-split
			// allocations on startup for every past session. If the candidate line
			// falls on the slice boundary, fall back to a full read.
			const HEAD_CAP = 64 * 1024;
			let isLarge = stat.size > HEAD_CAP;
			let fileText = isLarge
				? await peekFile(fullPath, HEAD_CAP, bytes => new TextDecoder().decode(bytes))
				: await Bun.file(fullPath).text();
			let lines = fileText.split(/\r?\n/);
			let sawTitleSlot = false;
			for (let i = 0; i < lines.length; i++) {
				// If the slice was cut before this line terminated, fall back to full read
				if (isLarge && i === lines.length - 1) {
					fileText = await Bun.file(fullPath).text();
					lines = fileText.split(/\r?\n/);
					isLarge = false;
				}
				const line = lines[i].trim();
				if (!line) continue;
				const parsed = parseJsonlLenient<Record<string, unknown>>(line);
				const header = Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : undefined;
				if (!sawTitleSlot && header?.type === "title") {
					sawTitleSlot = true;
					continue;
				}
				if (header?.type === "session") {
					if (typeof header.cwd === "string") cwd = header.cwd;
					if (typeof header.id === "string") id = header.id;
				}
				break;
			}
		} catch {
			// ignore malformed session files
		}

		if (currentThreadId && id === currentThreadId) continue;
		threads.push({
			id,
			updatedAt: Math.floor(stat.mtimeMs / 1000),
			rolloutPath: fullPath,
			cwd,
			sourceKind: "cli",
		});
	}
	return threads;
}

function shouldPersistResponseItemForMemories(message: AgentMessage): boolean {
	const role = (message as { role: string }).role;
	if (role === "system" || role === "developer" || role === "user" || role === "assistant") {
		return true;
	}
	if (role !== "toolResult") return false;
	const toolName = (message as { toolName?: string }).toolName;
	if (toolName === "bash" || toolName === "eval" || toolName === "read" || toolName === "grep") {
		const text = extractMessageText(message);
		return text.length > 0 && text.length <= 32_000;
	}
	return false;
}

function extractPersistableMessages(payload: string): AgentMessage[] {
	const rows = parseJsonlLenient(payload);
	if (!Array.isArray(rows)) return [];
	const messages: AgentMessage[] = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const entry = row as Record<string, unknown>;
		if (entry.type !== "message") continue;
		const maybeMessage = entry.message;
		if (!maybeMessage || typeof maybeMessage !== "object") continue;
		const message = maybeMessage as AgentMessage;
		if (!shouldPersistResponseItemForMemories(message)) continue;
		if (message.role !== "assistant") {
			messages.push(message);
			continue;
		}
		const content = message.content.some(block => block.type === "thinking" || block.type === "redactedThinking")
			? message.content.filter(block => block.type !== "thinking" && block.type !== "redactedThinking")
			: message.content;
		messages.push(
			content === message.content && !message.providerPayload
				? message
				: { ...message, content, providerPayload: undefined },
		);
	}
	return messages;
}

/**
 * Memory requests are one-shot: each sends a prompt built from one rollout (or
 * the current raw memories) and nothing reads its prefix again. A cache write
 * would only add the write premium on top of the input price, and Anthropic
 * OAuth would otherwise default it to the 1h tier (twice the input price).
 */
const MEMORY_CACHE_RETENTION: CacheRetention = "none";

/** Byte window used when streaming rollout head/tail for stage-1 input. */
const STAGE1_ROLLOUT_WINDOW_BYTES = 1024 * 1024;

/** Persistable messages from the start of the rollout, in file order, read window by window. */
async function* persistableMessagesFromFront(file: Bun.BunFile, size: number): AsyncGenerator<AgentMessage> {
	const decoder = new TextDecoder();
	let carry: Uint8Array | undefined;
	let offset = 0;
	while (offset < size) {
		const end = Math.min(size, offset + STAGE1_ROLLOUT_WINDOW_BYTES);
		const window = await file.slice(offset, end).bytes();
		offset = end;
		const bytes = carry ? Buffer.concat([carry, window]) : window;
		const cut = offset >= size ? bytes.length : bytes.lastIndexOf(0x0a) + 1;
		carry = cut < bytes.length ? bytes.subarray(cut) : undefined;
		if (cut > 0) yield* extractPersistableMessages(decoder.decode(bytes.subarray(0, cut)));
	}
}

/** Persistable messages from the end of the rollout, in reverse file order, read window by window. */
async function* persistableMessagesFromBack(file: Bun.BunFile, size: number): AsyncGenerator<AgentMessage> {
	const decoder = new TextDecoder();
	let carry: Uint8Array | undefined;
	let end = size;
	while (end > 0) {
		const start = Math.max(0, end - STAGE1_ROLLOUT_WINDOW_BYTES);
		const window = await file.slice(start, end).bytes();
		end = start;
		const bytes = carry ? Buffer.concat([window, carry]) : window;
		// Bytes before the first newline belong to a line that starts in an earlier window.
		const cut = start === 0 ? 0 : bytes.indexOf(0x0a) + 1;
		if (start > 0 && cut === 0) {
			carry = bytes;
			continue;
		}
		carry = cut > 0 ? bytes.subarray(0, cut) : undefined;
		const messages = extractPersistableMessages(decoder.decode(bytes.subarray(cut)));
		for (let i = messages.length - 1; i >= 0; i--) yield messages[i];
	}
}

/**
 * Build the stage-1 `response_items_json` payload for a rollout file.
 *
 * Equivalent to `truncateByApproxTokens(JSON.stringify(persistableMessages), tokenLimit)`, but
 * streams the rollout in byte windows and serializes messages from the front and back only until
 * the head/tail budgets fill. Peak memory is bounded by the window size plus the largest single
 * JSONL record (a record spanning windows is carried until its newline), not by rollout size.
 */
export async function buildStage1RolloutItems(rolloutPath: string, tokenLimit: number): Promise<string> {
	const file = Bun.file(rolloutPath);
	// stat() throws for a missing rollout, matching the previous Bun.file().text() failure.
	const { size } = await file.stat();
	if (tokenLimit <= 0) return "";
	const maxChars = tokenLimit * 4;
	const headChars = Math.floor(maxChars * 0.6);
	const tailChars = maxChars - headChars;

	let head = "[";
	let truncated = false;
	for await (const message of persistableMessagesFromFront(file, size)) {
		head += head.length === 1 ? JSON.stringify(message) : `,${JSON.stringify(message)}`;
		if (head.length > maxChars) {
			truncated = true;
			break;
		}
	}
	if (!truncated) {
		const full = `${head}]`;
		if (full.length <= maxChars) return full;
	}

	let tail = "]";
	let exhausted = true;
	for await (const message of persistableMessagesFromBack(file, size)) {
		tail = `,${JSON.stringify(message)}${tail}`;
		if (tail.length >= tailChars) {
			exhausted = false;
			break;
		}
	}
	// Every message consumed: the leading separator is really the array opener.
	if (exhausted) tail = `[${tail.slice(1)}`;
	return `${head.slice(0, headChars)}\n\n...[truncated]...\n\n${tail.slice(-tailChars)}`;
}

async function runStage1Job(options: {
	claim: Stage1Claim;
	model: Model;
	session: AgentSession;
	apiKey: ApiKey;
	sessionId: string;
	modelMaxTokens: number;
	config: MemoryRuntimeConfig;
	metadata?: Record<string, unknown>;
}): Promise<
	| {
			kind: "output";
			output: { rawMemory: string; rolloutSummary: string; rolloutSlug: string | null };
			usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens?: number };
	  }
	| { kind: "no_output" }
	| { kind: "failed"; reason: string }
> {
	const { claim, modelMaxTokens, config } = options;
	try {
		const budgetTokens = Math.min(
			config.phase1InputTokenLimit,
			Math.floor(modelMaxTokens * config.rolloutPayloadPercent),
		);
		const truncatedItems = await buildStage1RolloutItems(claim.rolloutPath, budgetTokens);
		const inputPrompt = prompt.render(stageOneInputTemplate, {
			thread_id: claim.threadId,
			response_items_json: truncatedItems,
		});

		// Billed to the session running the pipeline, whichever thread the rollout belongs to.
		const response = await completeMemoryPrompt(options, {
			purpose: "memory:extract",
			systemPrompt: stageOneSystemTemplate,
			input: inputPrompt,
			maxTokens: Math.max(1024, Math.min(4096, Math.floor(modelMaxTokens * 0.2))),
			effort: Effort.Low,
		});

		if (response.stopReason === "error") {
			return { kind: "failed", reason: response.errorMessage || "stage1 model error" };
		}
		const parsed = parseResponseJsonObject(response);
		if (!parsed) {
			return { kind: "failed", reason: "stage1 JSON parse failure" };
		}
		const schemaOutput = parseStage1OutputSchema(parsed);
		if (!schemaOutput) {
			return { kind: "failed", reason: "stage1 JSON schema validation failure" };
		}

		const rawMemory = redactSecrets(schemaOutput.raw_memory).trim();
		const rolloutSummary = redactSecrets(schemaOutput.rollout_summary).trim();
		const rolloutSlug = schemaOutput.rollout_slug === null ? null : redactSecrets(schemaOutput.rollout_slug).trim();
		if (!rawMemory || !rolloutSummary) {
			return { kind: "no_output" };
		}
		return {
			kind: "output",
			output: {
				rawMemory,
				rolloutSummary,
				rolloutSlug: rolloutSlug || null,
			},
			usage: response.usage,
		};
	} catch (error) {
		return { kind: "failed", reason: String(error) };
	}
}

async function syncPhase2Artifacts(memoryRoot: string, outputs: Stage1OutputRow[]): Promise<void> {
	const summariesDir = path.join(memoryRoot, "rollout_summaries");
	await fs.mkdir(summariesDir, { recursive: true });

	const keepFiles = new Set<string>();
	for (const row of outputs) {
		const stem = formatRolloutFilename(row.threadId, row.rolloutSlug);
		const filename = `${stem}.md`;
		keepFiles.add(filename);
		const body = [`thread_id: ${row.threadId}`, `updated_at: ${row.sourceUpdatedAt}`, "", row.rolloutSummary].join(
			"\n",
		);
		await Bun.write(path.join(summariesDir, filename), `${body.trim()}\n`);
	}

	const currentFiles = await fs.readdir(summariesDir).catch(() => [] as string[]);
	for (const file of currentFiles) {
		if (!file.endsWith(".md")) continue;
		if (keepFiles.has(file)) continue;
		await fs.rm(path.join(summariesDir, file), { force: true });
	}

	const rawBody = buildRawMemoriesMarkdown(outputs);
	await Bun.write(path.join(memoryRoot, "raw_memories.md"), rawBody);
}

async function cleanupConsolidatedArtifacts(memoryRoot: string): Promise<void> {
	await fs.rm(path.join(memoryRoot, "MEMORY.md"), { force: true });
	await fs.rm(path.join(memoryRoot, "memory_summary.md"), { force: true });
	await fs.rm(path.join(memoryRoot, "skills"), { recursive: true, force: true });
}

function buildRawMemoriesMarkdown(outputs: Stage1OutputRow[]): string {
	if (outputs.length === 0) {
		return "# Raw Memories\n\nNo raw memories yet.\n";
	}

	const blocks = outputs.map(row => {
		const header = [`## ${row.threadId}`, `updated_at: ${row.sourceUpdatedAt}`, ""].join("\n");
		return `${header}${row.rawMemory.trim()}\n`;
	});
	return `# Raw Memories\n\n${blocks.join("\n")}`;
}

async function readRolloutSummaries(memoryRoot: string): Promise<string> {
	const summariesDir = path.join(memoryRoot, "rollout_summaries");
	const names = await fs.readdir(summariesDir).catch(() => [] as string[]);
	const summaryNames = names.filter(name => name.endsWith(".md")).sort((a, b) => a.localeCompare(b));
	if (summaryNames.length === 0) return "No rollout summaries yet.";

	const blocks: string[] = [];
	for (const name of summaryNames) {
		const text = await Bun.file(path.join(summariesDir, name))
			.text()
			.catch(() => "");
		if (!text.trim()) continue;
		blocks.push(`--- ${name} ---\n${text.trim()}`);
	}
	if (blocks.length === 0) return "No rollout summaries yet.";
	return blocks.join("\n\n");
}

async function runConsolidationModel(options: {
	memoryRoot: string;
	model: Model;
	session: AgentSession;
	apiKey: ApiKey;
	sessionId: string;
	metadata?: Record<string, unknown>;
}): Promise<{
	memoryMd: string;
	memorySummary: string;
	skills: Array<{
		name: string;
		content: string;
		scripts: ConsolidationSkillFileSchema[];
		templates: ConsolidationSkillFileSchema[];
		examples: ConsolidationSkillFileSchema[];
	}>;
}> {
	const { memoryRoot } = options;
	const rawMemories = await Bun.file(path.join(memoryRoot, "raw_memories.md")).text();
	const rolloutSummaries = await readRolloutSummaries(memoryRoot);
	const input = prompt.render(consolidationTemplate, {
		raw_memories: truncateByApproxTokens(rawMemories, 20_000),
		rollout_summaries: truncateByApproxTokens(rolloutSummaries, 12_000),
	});

	const response = await completeMemoryPrompt(options, {
		purpose: "memory:consolidate",
		systemPrompt: consolidationSystemTemplate,
		input,
		maxTokens: 8192,
		effort: Effort.Medium,
	});
	if (response.stopReason === "error") {
		throw new Error(response.errorMessage || "phase2 model error");
	}
	const parsed = parseResponseJsonObject(response);
	if (!parsed) throw new Error("phase2 JSON parse failure");
	const schemaOutput = parseConsolidationOutputSchema(parsed);
	if (!schemaOutput) throw new Error("phase2 JSON schema validation failure");
	const memoryMd = redactSecrets(schemaOutput.memory_md).trim();
	const memorySummary = redactSecrets(schemaOutput.memory_summary).trim();
	const skills = schemaOutput.skills
		.map(item => {
			const name = sanitizeSkillName(item.name.trim());
			const content = redactSecrets(item.content ?? "").trim();
			if (!name || !content) return null;
			return {
				name,
				content,
				scripts: sanitizeConsolidationSkillFiles(item.scripts, "scripts"),
				templates: sanitizeConsolidationSkillFiles(item.templates, "templates"),
				examples: sanitizeConsolidationSkillFiles(item.examples, "examples"),
			};
		})
		.filter(
			(
				item,
			): item is {
				name: string;
				content: string;
				scripts: ConsolidationSkillFileSchema[];
				templates: ConsolidationSkillFileSchema[];
				examples: ConsolidationSkillFileSchema[];
			} => item !== null,
		);
	if (!memoryMd || !memorySummary) {
		throw new Error("phase2 returned empty consolidated memory");
	}
	return { memoryMd, memorySummary, skills };
}

async function applyConsolidation(
	memoryRoot: string,
	consolidated: {
		memoryMd: string;
		memorySummary: string;
		skills: Array<{
			name: string;
			content: string;
			scripts: ConsolidationSkillFileSchema[];
			templates: ConsolidationSkillFileSchema[];
			examples: ConsolidationSkillFileSchema[];
		}>;
	},
): Promise<void> {
	await Bun.write(path.join(memoryRoot, "MEMORY.md"), `${consolidated.memoryMd.trim()}\n`);
	await Bun.write(path.join(memoryRoot, "memory_summary.md"), `${consolidated.memorySummary.trim()}\n`);
	const skillsDir = path.join(memoryRoot, "skills");
	await fs.mkdir(skillsDir, { recursive: true });
	const keep = new Set<string>();
	for (const skill of consolidated.skills) {
		const dir = path.join(skillsDir, skill.name);
		keep.add(skill.name);
		await fs.mkdir(dir, { recursive: true });
		const files = new Map<string, string>();
		files.set("SKILL.md", `${skill.content.trim()}\n`);
		for (const item of skill.scripts) {
			files.set(path.posix.join("scripts", item.path), `${item.content.trim()}\n`);
		}
		for (const item of skill.templates) {
			files.set(path.posix.join("templates", item.path), `${item.content.trim()}\n`);
		}
		for (const item of skill.examples) {
			files.set(path.posix.join("examples", item.path), `${item.content.trim()}\n`);
		}

		for (const [relativePath, content] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			await Bun.write(path.join(dir, ...relativePath.split("/")), content);
		}

		const keepFiles = new Set(files.keys());
		const existingFiles = await listRelativeFiles(dir);
		for (const relativePath of existingFiles) {
			if (keepFiles.has(relativePath)) continue;
			await fs.rm(path.join(dir, ...relativePath.split("/")), { force: true });
		}
		await pruneEmptyDirectories(dir);
	}
	const dirs = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
	for (const dirent of dirs) {
		if (!dirent.isDirectory()) continue;
		if (keep.has(dirent.name)) continue;
		await fs.rm(path.join(skillsDir, dirent.name), { recursive: true, force: true });
	}
}

async function listRelativeFiles(rootDir: string, prefix = ""): Promise<string[]> {
	const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
	const files: string[] = [];
	for (const entry of entries) {
		const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			files.push(...(await listRelativeFiles(path.join(rootDir, entry.name), relative)));
			continue;
		}
		if (entry.isFile()) files.push(relative);
	}
	return files;
}

async function pruneEmptyDirectories(rootDir: string): Promise<void> {
	const entries = await fs.readdir(rootDir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const child = path.join(rootDir, entry.name);
		await pruneEmptyDirectories(child);
		const childEntries = await fs.readdir(child).catch(() => []);
		if (childEntries.length === 0) {
			await fs.rm(child, { recursive: true, force: true });
		}
	}
}

function computeCompletionWatermark(claimedInputWatermark: number, outputs: Stage1OutputRow[]): number {
	const maxOutputWatermark = outputs.reduce((max, row) => Math.max(max, row.sourceUpdatedAt), claimedInputWatermark);
	return Math.max(claimedInputWatermark, maxOutputWatermark);
}

function formatRolloutFilename(threadId: string, rolloutSlug: string | null): string {
	if (!rolloutSlug) return threadId;
	const normalized = rolloutSlug
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.replace(/_+$/g, "")
		.slice(0, 20);
	if (!normalized) return threadId;
	return `${threadId}-${normalized}`;
}

/**
 * One memory-pipeline completion: refused offline when the memory model's provider differs from the
 * session's, journaled to the running session, and retried on transient failures.
 */
async function completeMemoryPrompt(
	options: {
		model: Model;
		session: AgentSession;
		apiKey: ApiKey;
		sessionId: string;
		metadata?: Record<string, unknown>;
	},
	request: { purpose: string; systemPrompt: string; input: string; maxTokens: number; effort: Effort },
): Promise<AssistantMessage> {
	const { model, session, apiKey } = options;
	const journal = journalCompletion(session.sessionManager, { purpose: request.purpose });
	return retryTransientCompletion(
		() => {
			if (cfgOffline.get(session.settings) && session.model?.provider !== model.provider) {
				throw new Error("Memory model provider differs from the active session provider");
			}
			return completeSimple(
				model,
				{
					systemPrompt: [request.systemPrompt],
					messages: [{ role: "user", content: [{ type: "text", text: request.input }], timestamp: Date.now() }],
				},
				{
					apiKey,
					sessionId: options.sessionId,
					metadata: options.metadata,
					maxTokens: request.maxTokens,
					reasoning: clampThinkingLevelForModel(model, request.effort),
					cacheRetention: MEMORY_CACHE_RETENTION,
					// OpenAI chat-completions owns its transient retries in the HTTP
					// transport; never restart that budget at the provider/oneshot layers.
					maxHttpAttempts: model.api === "openai-completions" ? 3 : undefined,
				},
			);
		},
		{
			provider: model.provider,
			maxAttempts: model.api === "openai-completions" ? 1 : undefined,
			onAttempt: message => journal?.(message, request.input),
		},
	);
}

/** The JSON object a memory-model response answered with (its joined text blocks), if any. */
function parseResponseJsonObject(response: AssistantMessage): Record<string, unknown> | undefined {
	const text = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map(c => c.text)
		.join("\n")
		.trim();
	return parseJsonObject(text);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		const match = text.match(/\{[\s\S]*\}/);
		if (!match) return undefined;
		try {
			const parsed = JSON.parse(match[0]) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as Record<string, unknown>;
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

function parseStage1OutputSchema(value: Record<string, unknown>): Stage1OutputSchema | undefined {
	if (!hasExactKeys(value, ["rollout_summary", "rollout_slug", "raw_memory"])) return undefined;
	if (typeof value.rollout_summary !== "string") return undefined;
	if (!(typeof value.rollout_slug === "string" || value.rollout_slug === null)) return undefined;
	if (typeof value.raw_memory !== "string") return undefined;
	return {
		rollout_summary: value.rollout_summary,
		rollout_slug: value.rollout_slug,
		raw_memory: value.raw_memory,
	};
}

function parseConsolidationOutputSchema(value: Record<string, unknown>): ConsolidationOutputSchema | undefined {
	if (!hasExactKeys(value, ["memory_md", "memory_summary", "skills"])) return undefined;
	if (typeof value.memory_md !== "string") return undefined;
	if (typeof value.memory_summary !== "string") return undefined;
	if (!Array.isArray(value.skills)) return undefined;
	const skills: ConsolidationSkillSchema[] = [];
	for (const item of value.skills) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const data = item as Record<string, unknown>;
		if (!hasExactKeys(data, ["name", "content", "scripts", "templates", "examples"], true)) return undefined;
		if (typeof data.name !== "string") return undefined;
		if (!(typeof data.content === "string" || data.content === undefined)) return undefined;
		const scripts = parseConsolidationSkillFileArray(data.scripts);
		const templates = parseConsolidationSkillFileArray(data.templates);
		const examples = parseConsolidationSkillFileArray(data.examples);
		if (!scripts || !templates || !examples) return undefined;
		skills.push({
			name: data.name,
			content: data.content,
			scripts,
			templates,
			examples,
		});
	}
	return {
		memory_md: value.memory_md,
		memory_summary: value.memory_summary,
		skills,
	};
}

function hasExactKeys(value: Record<string, unknown>, expectedKeys: string[], allowMissing = false): boolean {
	const sortedKeys = Object.keys(value).sort();
	const sortedExpected = [...expectedKeys].sort();
	if (!allowMissing && sortedKeys.length !== sortedExpected.length) return false;
	for (const key of sortedKeys) {
		if (!sortedExpected.includes(key)) return false;
	}
	if (allowMissing) return true;
	for (let i = 0; i < sortedExpected.length; i += 1) {
		if (sortedKeys[i] !== sortedExpected[i]) return false;
	}
	return true;
}

function sanitizeSkillName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
}

function parseConsolidationSkillFileArray(value: unknown): ConsolidationSkillFileSchema[] | undefined {
	if (value === undefined) return [];
	if (!Array.isArray(value)) return undefined;
	const files: ConsolidationSkillFileSchema[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
		const data = item as Record<string, unknown>;
		if (!hasExactKeys(data, ["path", "content"])) return undefined;
		if (typeof data.path !== "string" || typeof data.content !== "string") return undefined;
		files.push({ path: data.path, content: data.content });
	}
	return files;
}

function sanitizeConsolidationSkillFiles(
	files: ConsolidationSkillFileSchema[] | undefined,
	bucket: "scripts" | "templates" | "examples",
): ConsolidationSkillFileSchema[] {
	if (!files || files.length === 0) return [];
	const sanitized = new Map<string, string>();
	for (const file of files) {
		const relativePath = sanitizeSkillRelativePath(file.path);
		if (!relativePath) continue;
		const content = redactSecrets(file.content).trim();
		if (!content) continue;
		sanitized.set(path.posix.join(bucket, relativePath), content);
	}
	return [...sanitized.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([fullPath, content]) => ({
			path: fullPath.slice(bucket.length + 1),
			content,
		}));
}

function sanitizeSkillRelativePath(rawPath: string): string | undefined {
	const normalized = rawPath.replace(/\\/g, "/").trim();
	if (!normalized) return undefined;
	if (normalized.startsWith("/")) return undefined;
	if (normalized.includes("\0")) return undefined;
	if (normalized.includes(":")) return undefined;
	const parts = normalized.split("/").filter(Boolean);
	if (parts.length === 0) return undefined;
	for (const part of parts) {
		if (part === "." || part === "..") return undefined;
		if (!/^[A-Za-z0-9._-]+$/.test(part)) return undefined;
	}
	return parts.join("/");
}

function extractMessageText(message: AgentMessage): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map(item => {
			if (item.type === "text") return item.text;
			if (item.type === "toolCall") return `${item.toolName} ${JSON.stringify(item.arguments)}`;
			return "";
		})
		.join("\n");
}

function truncateByApproxTokens(text: string, tokenLimit: number): string {
	if (tokenLimit <= 0) return "";
	const maxChars = tokenLimit * 4;
	if (text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.6);
	const tail = maxChars - head;
	return `${text.slice(0, head)}\n\n...[truncated]...\n\n${text.slice(-tail)}`;
}

function computeModelTokenBudget(model: Model, config: MemoryRuntimeConfig): number {
	const maxTokens =
		model.contextWindow !== null && Number.isFinite(model.contextWindow) && model.contextWindow > 0
			? model.contextWindow
			: config.fallbackTokenLimit;
	return Math.max(2048, Math.floor(maxTokens));
}

async function resolveMemoryModel(options: {
	modelRegistry: ModelRegistry;
	session: AgentSession;
	fallbackRole: string;
}): Promise<Model | undefined> {
	const { modelRegistry, session, fallbackRole } = options;
	const provider = session.model?.provider;
	if (cfgOffline.get(session.settings) && !provider) return undefined;
	const models = cfgOffline.get(session.settings)
		? modelRegistry.getAll().filter(model => model.provider === provider)
		: modelRegistry.getAll();
	const requestedModel = session.settings.getModelRole(fallbackRole) || session.settings.getModelRole("default");
	if (requestedModel) {
		const resolved = resolveModelRoleValue(requestedModel, models, {
			settings: session.settings,
			matchPreferences: getModelMatchPreferences(session.settings),
		});
		if (resolved.model) return resolved.model;
	}
	return session.model ?? models[0];
}

function loadMemoryConfig(settings: Settings): MemoryRuntimeConfig {
	return {
		enabled: cfgMemoryBackend.get(settings) === "local",
		maxRolloutsPerStartup: cfgMemoriesMaxRolloutsPerStartup.get(settings),
		maxRolloutAgeDays: cfgMemoriesMaxRolloutAgeDays.get(settings),
		minRolloutIdleHours: cfgMemoriesMinRolloutIdleHours.get(settings),
		threadScanLimit: cfgMemoriesThreadScanLimit.get(settings),
		maxRawMemoriesForGlobal: cfgMemoriesMaxRawMemoriesForGlobal.get(settings),
		stage1Concurrency: cfgMemoriesStage1Concurrency.get(settings),
		stage1LeaseSeconds: cfgMemoriesStage1LeaseSeconds.get(settings),
		stage1RetryDelaySeconds: cfgMemoriesStage1RetryDelaySeconds.get(settings),
		phase2LeaseSeconds: cfgMemoriesPhase2LeaseSeconds.get(settings),
		phase2RetryDelaySeconds: cfgMemoriesPhase2RetryDelaySeconds.get(settings),
		phase2HeartbeatSeconds: cfgMemoriesPhase2HeartbeatSeconds.get(settings),
		rolloutPayloadPercent: cfgMemoriesRolloutPayloadPercent.get(settings),
		phase1InputTokenLimit: cfgMemoriesPhase1InputTokenLimit.get(settings),
		fallbackTokenLimit: cfgMemoriesFallbackTokenLimit.get(settings),
		summaryInjectionTokenLimit: cfgMemoriesSummaryInjectionTokenLimit.get(settings),
	};
}

export function getMemoryRoot(agentDir: string, cwd: string): string {
	return path.join(getMemoriesDir(agentDir), encodeProjectPath(normalizeScopeCwd(cwd)));
}

/**
 * Filename of the captured-lessons file under a project's memory root.
 *
 * Written by the `learn` tool via {@link saveLearnedLesson} and read back by
 * {@link buildMemoryToolDeveloperInstructions}. Deliberately distinct from the
 * consolidation artifacts (`MEMORY.md`, `memory_summary.md`, `skills/`) so a
 * consolidation pass never clobbers manually captured lessons.
 */
const LEARNED_LESSONS_FILE = "learned.md";
/** Newest-first cap on retained lessons, bounding file growth by entry count. */
const MAX_LEARNED_LESSONS = 100;
/** Per-field char caps so a single huge capture can't bloat learned.md. */
const MAX_LEARNED_CONTENT_CHARS = 2000;
const MAX_LEARNED_CONTEXT_CHARS = 400;

/**
 * Strip prompt-injection vectors from a single line of lesson text: control/
 * format chars, angle brackets (`</skills>`), backticks, and `~~~` fences, then
 * collapse whitespace. Applied on BOTH write and read (the block renders
 * unescaped into the system prompt), mirroring managed-skill descriptions.
 */
function neutralizeInjection(text: string): string {
	return text
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/[<>`]/g, "")
		.replace(/~{2,}/g, "~")
		.replace(/\s+/g, " ")
		.trim();
}

/** Slice to `maxChars`, dropping a trailing unpaired high surrogate. */
function boundChars(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	const sliced = text.slice(0, maxChars);
	return /[\uD800-\uDBFF]$/.test(sliced) ? sliced.slice(0, -1) : sliced;
}

/**
 * Normalize one lesson field for storage: neutralize injection delimiters
 * FIRST, then redact secrets (so delimiter stripping can't reassemble a token
 * the redactor would have caught), then bound the length.
 */
function normalizeLearnedText(text: string, maxChars: number): string {
	return boundChars(redactSecrets(neutralizeInjection(text)).trim(), maxChars);
}

/** Per-path write chains serializing `learned.md` read-modify-write. */
const learnedWriteChains = new Map<string, Promise<unknown>>();

/**
 * Append one lesson to the project's `learned.md` (newest-first, deduped,
 * capped, secret-redacted, injection-neutralized). The file backs the `learn`
 * tool when `memory.backend` is `local`.
 */
export async function saveLearnedLesson(
	agentDir: string,
	cwd: string,
	input: MemoryBackendSaveInput,
): Promise<MemoryBackendSaveResult> {
	const content = normalizeLearnedText(input.content, MAX_LEARNED_CONTENT_CHARS);
	if (!content) {
		return { backend: "local", stored: 0, message: "Empty lesson; nothing stored." };
	}
	const context = input.context ? normalizeLearnedText(input.context, MAX_LEARNED_CONTEXT_CHARS) : "";
	const line = context ? `- ${content} _(context: ${context})_` : `- ${content}`;
	const filePath = path.join(getMemoryRoot(agentDir, cwd), LEARNED_LESSONS_FILE);

	// Serialize the read-modify-write per file: parallel `learn` calls (sibling
	// subagents, or two shared tool calls in one turn) share the project memory
	// root, so an unguarded RMW would let the last writer drop the other's lesson.
	const run = (learnedWriteChains.get(filePath) ?? Promise.resolve()).then(() => appendLearnedLine(filePath, line));
	const guarded = run.catch(() => {});
	learnedWriteChains.set(filePath, guarded);
	try {
		await run;
	} finally {
		// Drop the entry once this write is the chain tail, so the map does not
		// retain one promise per distinct memory root for the process lifetime.
		if (learnedWriteChains.get(filePath) === guarded) learnedWriteChains.delete(filePath);
	}
	return { backend: "local", stored: 1, message: `Lesson saved to ${LEARNED_LESSONS_FILE}.` };
}

async function appendLearnedLine(filePath: string, line: string): Promise<void> {
	let existing = "";
	try {
		existing = await Bun.file(filePath).text();
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	// Treat the file as an ordered line list so headings, prose, and blank
	// lines keep their positions relative to the bullets they scope. Managed
	// operations touch only bullet lines: dedupe removes an existing copy of
	// the incoming lesson in place, the new lesson enters at the head of the
	// first bullet run (newest-first, matching the read path and cap docs),
	// and the cap drops the oldest (bottom-most) bullets. Hand-edited content
	// outside the list region survives every write byte-for-byte.
	const lines = existing.split("\n");
	// A well-formed file ends with "\n"; drop the terminal split artifact so
	// repeated saves stay idempotent instead of growing a blank line each time.
	if (lines.at(-1) === "") lines.pop();
	const isLesson = (l: string) => l.trimStart().startsWith("- ");
	const out = lines.filter(l => !(isLesson(l) && l.trim() === line));
	const firstBullet = out.findIndex(isLesson);
	if (firstBullet === -1) out.push(line);
	else out.splice(firstBullet, 0, line);
	let lessonCount = 0;
	for (const l of out) if (isLesson(l)) lessonCount++;
	for (let i = out.length - 1; i >= 0 && lessonCount > MAX_LEARNED_LESSONS; i--) {
		if (isLesson(out[i])) {
			out.splice(i, 1);
			lessonCount--;
		}
	}
	await Bun.write(filePath, `${out.join("\n")}\n`);
}

/**
 * Read `learned.md`, neutralizing each line on read too — a hand-edited or
 * pre-existing file bypasses write-time normalization and the block renders
 * unescaped into the system prompt. Returns "" when absent/unreadable.
 */
async function readLearnedLessons(memoryRoot: string): Promise<string> {
	let raw = "";
	try {
		raw = (await Bun.file(path.join(memoryRoot, LEARNED_LESSONS_FILE)).text()).trim();
	} catch {
		return "";
	}
	if (!raw) return "";
	// Neutralize delimiters THEN redact per line — mirrors the write path so a
	// hand-edited line cannot reassemble a token after delimiter stripping.
	return raw
		.split("\n")
		.map(line => redactSecrets(neutralizeInjection(line)))
		.join("\n");
}

function encodeProjectPath(cwd: string): string {
	return `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

function unixNow(): number {
	return Math.floor(Date.now() / 1000);
}

async function runWithConcurrency<T>(
	items: T[],
	concurrency: number,
	worker: (item: T) => Promise<void>,
): Promise<void> {
	const queue = [...items];
	// oxlint-disable-next-line unicorn/no-new-array -- length preallocation
	const workers = new Array(Math.max(1, concurrency)).fill(0).map(async () => {
		while (queue.length > 0) {
			const item = queue.shift();
			if (!item) return;
			await worker(item);
		}
	});
	await Promise.all(workers);
}
