import type { Database } from "bun:sqlite";
import * as fs from "node:fs";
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
	logger,
	parseJsonlLenient,
	peekFile,
	prompt,
	withFileLock,
} from "@oh-my-pi/pi-utils";

import { cfgOffline } from "../config/auxiliary-model-policy";
import { readOptionalText } from "../utils/optional-text";
import type { ModelRegistry } from "../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { redactMemorySecrets as redactSecrets } from "../memory-backend/redact";
import type { MemoryBackendSaveInput, MemoryBackendSaveResult } from "../memory-backend/types";
import consolidationTemplate from "../prompts/memories/consolidation.md" with { type: "text" };
import consolidationSystemTemplate from "../prompts/memories/consolidation_system.md" with { type: "text" };
import readPathTemplate from "../prompts/memories/read-path.md" with { type: "text" };
import stageOneInputTemplate from "../prompts/memories/stage_one_input.md" with { type: "text" };
import stageOneSystemTemplate from "../prompts/memories/stage_one_system.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { journalCompletion } from "../session/model-usage-journal";
import {
	claimStage1Jobs,
	clearLessonMigrationGroup,
	completeLessonMigrationGroup,
	clearMemoryData as clearMemoryDataInDb,
	closeMemoryDb,
	enqueueGlobalWatermark,
	getLessonMigrationGeneration,
	heartbeatGlobalJob,
	listPendingLessonMigrations,
	listStage1OutputsForGlobal,
	type MemoryScopeMove,
	type MemoryThread,
	markGlobalPhase2Failed,
	markGlobalPhase2FailedUnowned,
	markGlobalPhase2Succeeded,
	markStage1Failed,
	markStage1SucceededNoOutput,
	markStage1SucceededWithOutput,
	normalizeScopeCwd,
	openMemoryDb,
	recordLearnedCapture,
	registerCurrentSessionScope,
	rekeyStoredThreads,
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

interface MemoryInstructionSession {
	sessionManager: Pick<AgentSession["sessionManager"], "getSessionFile" | "getBranch" | "appendCustomEntry">;
	agent?: { state: { messages: readonly unknown[] } };
}

interface MemoryToolDeveloperInstructionsSnapshot {
	summary: string;
	learned: string;
	migrationVersion?: number;
}

// The first user message means a request was built from the current prompt,
// and any signed thinking it returns is bound to that prompt.
function memoryConversationStarted(session: MemoryInstructionSession): boolean {
	return (session.agent?.state.messages.length ?? 0) > 0;
}

interface CachedMemoryToolDeveloperInstructions {
	sessionFile: string | undefined;
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined;
	value: string | undefined;
}

const memoryToolDeveloperInstructionsBySession = new WeakMap<
	MemoryInstructionSession,
	CachedMemoryToolDeveloperInstructions
>();
const memoryToolDeveloperInstructionsByRoot = new Map<string, MemoryToolDeveloperInstructionsSnapshot | undefined>();

function getMemoryInstructionSessionFile(session: MemoryInstructionSession): string | undefined {
	return session.sessionManager.getSessionFile() ?? undefined;
}

// The session's branch records the snapshot its prompt was built from, so a resumed
// process reuses it instead of rereading files another session may have changed.
const MEMORY_SNAPSHOT_ENTRY_TYPE = "memory-snapshot";

// The memory root is recorded with the snapshot: a session moved to another project must not reuse the old one.
interface PersistedMemoryToolDeveloperInstructionsSnapshot extends MemoryToolDeveloperInstructionsSnapshot {
	root: string;
}

function isPersistedMemoryToolDeveloperInstructionsSnapshot(
	value: unknown,
): value is PersistedMemoryToolDeveloperInstructionsSnapshot {
	if (typeof value !== "object" || value === null) return false;
	const { root, summary, learned } = value as { root?: unknown; summary?: unknown; learned?: unknown };
	return typeof root === "string" && typeof summary === "string" && typeof learned === "string";
}

/** The latest recorded snapshot on the branch for `root`; an empty record (after `clear`) yields undefined. */
function readPersistedMemoryToolDeveloperInstructionsSnapshot(
	session: MemoryInstructionSession,
	root: string,
): MemoryToolDeveloperInstructionsSnapshot | undefined {
	const branch = session.sessionManager.getBranch();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom" && entry.customType === MEMORY_SNAPSHOT_ENTRY_TYPE) {
			if (!isPersistedMemoryToolDeveloperInstructionsSnapshot(entry.data) || entry.data.root !== root) {
				return undefined;
			}
			return {
				summary: entry.data.summary,
				learned: entry.data.learned,
				migrationVersion: entry.data.migrationVersion ?? 0,
			};
		}
	}
	return undefined;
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

function renderMemoryToolDeveloperInstructionsSnapshot(
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined,
	settings: Settings,
): string | undefined {
	if (!snapshot) return undefined;
	const cfg = loadMemoryConfig(settings);
	if (!cfg.enabled) return undefined;
	if (!snapshot.summary && !snapshot.learned) return undefined;

	const summaryOut = snapshot.summary
		? truncateByApproxTokens(snapshot.summary, cfg.summaryInjectionTokenLimit).trim()
		: "";
	// Lessons share ONE injection budget with the summary so the combined block
	// stays within `summaryInjectionTokenLimit` (~4 chars/token, matching
	// truncateByApproxTokens). With no summary, lessons get the whole budget.
	// Clamp to 0: truncateByApproxTokens appends a marker, so a truncated summary
	// can exceed `limit * 4` chars and drive the remainder negative — when the
	// summary already fills the budget, lessons are simply dropped.
	const learnedBudget = Math.max(0, cfg.summaryInjectionTokenLimit - Math.ceil(summaryOut.length / 4));
	const learnedOut =
		snapshot.learned && learnedBudget > 0 ? truncateByApproxTokens(snapshot.learned, learnedBudget).trim() : "";
	if (!summaryOut && !learnedOut) return undefined;

	return prompt.render(readPathTemplate, {
		memory_summary: summaryOut,
		learned: learnedOut,
	});
}

function cacheMemoryToolDeveloperInstructions(
	session: MemoryInstructionSession,
	sessionFile: string | undefined,
	snapshot: MemoryToolDeveloperInstructionsSnapshot | undefined,
	settings: Settings,
): string | undefined {
	const value = renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings);
	memoryToolDeveloperInstructionsBySession.set(session, { sessionFile, snapshot, value });
	return value;
}

/**
 * Drop the per-session memory instruction snapshot after explicit memory state
 * changes that must affect the active conversation immediately, such as
 * `/memory clear`.
 */
export function clearMemoryToolDeveloperInstructionsCache(session: MemoryInstructionSession | undefined): void {
	if (!session) return;
	memoryToolDeveloperInstructionsBySession.delete(session);
	// An empty record ends the recorded snapshot, so a resumed process rereads the files.
	session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE);
}

/**
 * Refresh the active session's consolidated-memory snapshot after startup maintenance.
 *
 * Startup may finish after the first prompt build and write `memory_summary.md`.
 * The session adopts that summary only while it holds no messages: once a
 * request went out, signed thinking is bound to the prompt it carried, so the
 * new summary waits for the next session, whose cache key (session file) differs.
 * It does not reread `learned.md` for ordinary `learn` calls racing with startup:
 * those belong to the next session's memory prompt, not the active prompt-cache
 * prefix. An ownership migration is different: its lessons moved to another
 * repository, so retaining them would inject the wrong project's instructions.
 */
export async function refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
	session: MemoryInstructionSession,
	agentDir: string,
	cwd: string,
	settings: Settings,
	refreshLearned = false,
	migrationVersion = 0,
): Promise<void> {
	if (!refreshLearned && memoryConversationStarted(session)) return;
	const sessionFile = getMemoryInstructionSessionFile(session);
	const cached = memoryToolDeveloperInstructionsBySession.get(session);
	const root = getMemoryRoot(agentDir, cwd);
	const current = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
	if (!refreshLearned && memoryConversationStarted(session)) return;
	// This session's own record comes first: the per-root baseline is shared, and another session under
	// the same root may have replaced it since this session's first build.
	const recorded = readPersistedMemoryToolDeveloperInstructionsSnapshot(session, root);
	const cachedLearned = cached && cached.sessionFile === sessionFile ? cached.snapshot?.learned : undefined;
	const learned = refreshLearned
		? (current?.learned ?? "")
		: (recorded?.learned ?? cachedLearned ?? memoryToolDeveloperInstructionsByRoot.get(root)?.learned ?? "");
	const snapshot = current ? { summary: current.summary, learned, migrationVersion } : undefined;
	// Record only a change: the first build may have recorded this snapshot under the pre-session cache key.
	if (
		snapshot &&
		(recorded?.summary !== snapshot.summary ||
			recorded?.learned !== snapshot.learned ||
			recorded?.migrationVersion !== snapshot.migrationVersion)
	) {
		session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, { root, ...snapshot });
	}
	cacheMemoryToolDeveloperInstructions(session, sessionFile, snapshot, settings);
}

/**
 * Build memory usage instructions for prompt injection.
 *
 * `cwd` is the session's project directory, the same scope consolidation and
 * `learn` write to; never `settings.getCwd()`, which an embedding host may pin
 * to one directory for sessions spanning several projects.
 */
export async function buildMemoryToolDeveloperInstructions(
	agentDir: string,
	cwd: string,
	settings: Settings,
	session?: MemoryInstructionSession,
): Promise<string | undefined> {
	const root = getMemoryRoot(agentDir, cwd);
	if (!session) {
		const snapshot = await readMemoryToolDeveloperInstructionsSnapshot(root, settings);
		memoryToolDeveloperInstructionsByRoot.set(root, snapshot);
		return renderMemoryToolDeveloperInstructionsSnapshot(snapshot, settings);
	}

	const sessionFile = getMemoryInstructionSessionFile(session);
	const cached = memoryToolDeveloperInstructionsBySession.get(session);
	if (cached && cached.sessionFile === sessionFile) return cached.value;

	const persisted = readPersistedMemoryToolDeveloperInstructionsSnapshot(session, root);
	const snapshot = persisted ?? (await readMemoryToolDeveloperInstructionsSnapshot(root, settings));
	if (!persisted && snapshot) {
		session.sessionManager.appendCustomEntry(MEMORY_SNAPSHOT_ENTRY_TYPE, { root, ...snapshot });
	}
	// The per-root baseline is shared across sessions: only a fresh read of the files may set it, never one
	// session's recorded snapshot.
	if (!persisted) memoryToolDeveloperInstructionsByRoot.set(root, snapshot);
	return cacheMemoryToolDeveloperInstructions(session, sessionFile, snapshot, settings);
}

/**
 * Clear the persisted memory state and generated artifacts of one project.
 */
export async function clearMemoryData(agentDir: string, cwd: string): Promise<void> {
	const scope = normalizeScopeCwd(cwd);
	const root = getMemoryRootForScope(agentDir, scope);
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		const pending = clearMemoryDataInDb(db, scope);
		const relevantSources = new Set(
			pending.filter(move => move.from === scope || move.to === scope).map(move => move.from),
		);
		const moves = pending.filter(move => relevantSources.has(move.from));
		const migrated = await migrateLearnedLessons(agentDir, db, moves);
		if (!migrated) throw new Error("Memory clear could not migrate captured lessons; artifact removal skipped");
	} finally {
		closeMemoryDb(db);
	}
	await fs.promises.rm(root, { recursive: true, force: true });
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
	refreshLearnedAfterMigration?: boolean;
	migrationVersion?: number;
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
		options.refreshLearnedAfterMigration,
		options.migrationVersion,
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
		registerCurrentSessionScope(db, session.sessionManager.getCwd());
		// The claims below and the listing of phase 2 read every row, not only the ones this checkout's session folder gave.
		rekeyStoredThreads(db);
		const pendingMigrations = listPendingLessonMigrations(db);
		const currentScope = normalizeScopeCwd(session.sessionManager.getCwd());
		const relevantMigration = pendingMigrations.some(move => move.from === currentScope || move.to === currentScope);
		await migrateLearnedLessons(agentDir, db, pendingMigrations);
		const migrationVersion = getLessonMigrationGeneration(db, currentScope);
		const recorded = readPersistedMemoryToolDeveloperInstructionsSnapshot(session, memoryRoot);
		options.refreshLearnedAfterMigration = relevantMigration || migrationVersion > (recorded?.migrationVersion ?? 0);
		options.migrationVersion = migrationVersion;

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
			const currentOutputs = listStage1OutputsForGlobal(db, config.maxRawMemoriesForGlobal, cwd);
			const scopeChanged =
				currentOutputs.length !== outputs.length ||
				currentOutputs.some((output, index) => output.threadId !== outputs[index]?.threadId);
			const ownsClaim = heartbeatGlobalJob(db, {
				ownershipToken: claim.ownershipToken,
				leaseSeconds: config.phase2LeaseSeconds,
				nowSec: unixNow(),
				cwd,
			});
			if (heartbeatLostOwnership || !ownsClaim) {
				throw new Error("Phase2 lease ownership lost before completion");
			}
			if (scopeChanged) throw new Error("Phase2 output scope changed before completion");
			await applyConsolidation(memoryRoot, consolidated);
			if (!isMemoryStartupActive(options)) return;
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
	const files = await fs.promises.readdir(sessionDir);
	const threads: MemoryThread[] = [];
	for (const name of files) {
		if (!name.endsWith(".jsonl")) continue;
		const fullPath = path.join(sessionDir, name);
		let stat: fs.Stats;
		try {
			stat = await fs.promises.stat(fullPath);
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
	await fs.promises.mkdir(summariesDir, { recursive: true });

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

	const currentFiles = await fs.promises.readdir(summariesDir).catch(() => [] as string[]);
	for (const file of currentFiles) {
		if (!file.endsWith(".md")) continue;
		if (keepFiles.has(file)) continue;
		await fs.promises.rm(path.join(summariesDir, file), { force: true });
	}

	const rawBody = buildRawMemoriesMarkdown(outputs);
	await Bun.write(path.join(memoryRoot, "raw_memories.md"), rawBody);
}

async function cleanupConsolidatedArtifacts(memoryRoot: string): Promise<void> {
	await fs.promises.rm(path.join(memoryRoot, "MEMORY.md"), { force: true });
	await fs.promises.rm(path.join(memoryRoot, "memory_summary.md"), { force: true });
	await fs.promises.rm(path.join(memoryRoot, "skills"), { recursive: true, force: true });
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
	const names = await fs.promises.readdir(summariesDir).catch(() => [] as string[]);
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
	await fs.promises.mkdir(skillsDir, { recursive: true });
	const keep = new Set<string>();
	for (const skill of consolidated.skills) {
		const dir = path.join(skillsDir, skill.name);
		keep.add(skill.name);
		await fs.promises.mkdir(dir, { recursive: true });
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
			await fs.promises.rm(path.join(dir, ...relativePath.split("/")), { force: true });
		}
		await pruneEmptyDirectories(dir);
	}
	const dirs = await fs.promises.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
	for (const dirent of dirs) {
		if (!dirent.isDirectory()) continue;
		if (keep.has(dirent.name)) continue;
		await fs.promises.rm(path.join(skillsDir, dirent.name), { recursive: true, force: true });
	}
}

async function listRelativeFiles(rootDir: string, prefix = ""): Promise<string[]> {
	const entries = await fs.promises.readdir(rootDir, { withFileTypes: true }).catch(() => []);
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
	const entries = await fs.promises.readdir(rootDir, { withFileTypes: true }).catch(() => []);
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const child = path.join(rootDir, entry.name);
		await pruneEmptyDirectories(child);
		const childEntries = await fs.promises.readdir(child).catch(() => []);
		if (childEntries.length === 0) {
			await fs.promises.rm(child, { recursive: true, force: true });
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

function getMemoryRootForScope(agentDir: string, scope: string): string {
	return path.join(getMemoriesDir(agentDir), encodeProjectPath(scope));
}

export function getMemoryRoot(agentDir: string, cwd: string): string {
	return getMemoryRootForScope(agentDir, normalizeScopeCwd(cwd));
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

/** Per-path write chains serializing `learned.md` read-modify-write within this process. */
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
	await fs.promises.mkdir(agentDir, { recursive: true });
	const db = openMemoryDb(getAgentDbPath(agentDir));
	try {
		rekeyStoredThreads(db);
		const scope = normalizeScopeCwd(cwd);
		const pending = listPendingLessonMigrations(db).filter(move => move.from === scope);
		if (pending.length > 0 && !(await migrateLearnedLessons(agentDir, db, pending))) {
			throw new Error("Pending learned lessons could not be evacuated before saving");
		}
		const initialFilePath = path.join(getMemoryRoot(agentDir, cwd), LEARNED_LESSONS_FILE);

		// Serialize the read-modify-write per file: parallel `learn` calls (sibling
		// subagents, or two shared tool calls in one turn) share the project memory
		// root, so an unguarded RMW would let the last writer drop the other's lesson.
		// Sessions in other checkouts of the repository write the same file from their
		// own processes, so the write also holds a lock across processes.
		const run = (learnedWriteChains.get(initialFilePath) ?? Promise.resolve()).then(async () => {
			let filePath = initialFilePath;
			let writtenScope = scope;
			let appended = false;
			while (!appended) {
				await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
				await withFileLock(filePath, async () => {
					// A startup may finish evacuating this scope while the writer waits. Never
					// recreate the old file; retry against the capture's current memory root.
					const currentScope = normalizeScopeCwd(cwd);
					const currentFilePath = path.join(getMemoryRootForScope(agentDir, currentScope), LEARNED_LESSONS_FILE);
					if (currentFilePath !== filePath) {
						filePath = currentFilePath;
						writtenScope = currentScope;
						return;
					}
					await appendLearnedLine(filePath, line);
					appended = true;
				});
			}
			return writtenScope;
		});
		const guarded = run.catch(() => {});
		learnedWriteChains.set(initialFilePath, guarded);
		try {
			const writtenScope = await run;
			recordLearnedCapture(db, cwd, writtenScope);
		} finally {
			// Drop the entry once this write is the chain tail, so the map does not
			// retain one promise per distinct memory root for the process lifetime.
			if (learnedWriteChains.get(initialFilePath) === guarded) learnedWriteChains.delete(initialFilePath);
		}
	} finally {
		closeMemoryDb(db);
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

interface LearnedSection {
	heading?: string;
	parents: string[];
	lines: string[];
}

function splitLearnedSections(text: string): LearnedSection[] {
	const sections: LearnedSection[] = [{ parents: [], lines: [] }];
	const parents: Array<{ level: number; heading: string }> = [];
	for (const line of text.split("\n")) {
		const match = /^(#{1,3}) /u.exec(line);
		if (match) {
			const level = match[1].length;
			while ((parents.at(-1)?.level ?? 0) >= level) parents.pop();
			sections.push({ heading: line, parents: parents.map(parent => parent.heading), lines: [] });
			parents.push({ level, heading: line });
		} else {
			sections.at(-1)?.lines.push(line);
		}
	}
	return sections;
}

function mergeLearnedSections(targetText: string, sourceText: string): string {
	const isLesson = (line: string) => line.trimStart().startsWith("- ");
	const target = splitLearnedSections(targetText);
	for (const source of splitLearnedSections(sourceText)) {
		const existing = target.find(
			section =>
				section.heading === source.heading &&
				section.parents.length === source.parents.length &&
				section.parents.every((heading, index) => heading === source.parents[index]),
		);
		if (!existing) {
			const inserted = { heading: source.heading, parents: [...source.parents], lines: [...source.lines] };
			const parentHeading = source.parents.at(-1);
			const grandparents = source.parents.slice(0, -1);
			const parentIndex = target.findIndex(
				section =>
					section.heading === parentHeading &&
					section.parents.length === grandparents.length &&
					section.parents.every((heading, index) => heading === grandparents[index]),
			);
			if (parentIndex === -1) {
				target.push(inserted);
				continue;
			}
			let insertion = parentIndex + 1;
			while (
				insertion < target.length &&
				target[insertion].parents.length >= source.parents.length &&
				source.parents.every((heading, index) => target[insertion].parents[index] === heading)
			) {
				insertion++;
			}
			target.splice(insertion, 0, inserted);
			continue;
		}
		// Prepending oldest-to-newest preserves chronology. Contiguous prose directly
		// above a bullet qualifies that lesson and travels with it, ahead of the
		// qualifier attached to the target's first bullet.
		const proseWithLessons = new Set<number>();
		for (let sourceIndex = source.lines.length - 1; sourceIndex >= 0; sourceIndex--) {
			const line = source.lines[sourceIndex];
			if (!isLesson(line)) continue;
			let qualifierStart = sourceIndex;
			while (
				qualifierStart > 0 &&
				!isLesson(source.lines[qualifierStart - 1]) &&
				source.lines[qualifierStart - 1].trim()
			) {
				qualifierStart--;
			}
			for (let index = qualifierStart; index < sourceIndex; index++) proseWithLessons.add(index);
			const duplicate = existing.lines.findIndex(candidate => isLesson(candidate) && candidate.trim() === line);
			if (duplicate >= 0) existing.lines.splice(duplicate, 1);
			const qualifiers = source.lines
				.slice(qualifierStart, sourceIndex)
				.filter(item => !existing.lines.includes(item));
			const firstBullet = existing.lines.findIndex(isLesson);
			if (firstBullet === -1) {
				existing.lines.push(...qualifiers, line);
				continue;
			}
			let insertion = firstBullet;
			while (insertion > 0 && !isLesson(existing.lines[insertion - 1]) && existing.lines[insertion - 1].trim()) {
				insertion--;
			}
			existing.lines.splice(insertion, 0, ...qualifiers, line);
		}
		for (const [index, line] of source.lines.entries()) {
			if (proseWithLessons.has(index)) continue;
			if (!isLesson(line) && line.trim() && !existing.lines.includes(line)) existing.lines.push(line);
		}
	}
	const lines = target.flatMap(section => (section.heading ? [section.heading, ...section.lines] : section.lines));
	let lessonCount = 0;
	for (const line of lines) if (isLesson(line)) lessonCount++;
	for (let index = lines.length - 1; index >= 0 && lessonCount > MAX_LEARNED_LESSONS; index--) {
		if (isLesson(lines[index])) {
			lines.splice(index, 1);
			lessonCount--;
		}
	}
	return `${lines.join("\n").replace(/\n+$/u, "")}\n`;
}

async function samePhysicalFile(source: string, target: string): Promise<boolean> {
	try {
		const [sourceStat, targetStat] = await Promise.all([fs.promises.stat(source), fs.promises.stat(target)]);
		return sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

function sameMigrationGroup(a: MemoryScopeMove[], b: MemoryScopeMove[]): boolean {
	if (a.length !== b.length) return false;
	const keys = new Set(a.map(move => move.to));
	return b.every(move => keys.has(move.to));
}

type MigrationGeneration = "current" | "changed" | "empty";

function migrationGeneration(db: Database, from: string, targets: MemoryScopeMove[]): MigrationGeneration {
	const latest = listPendingLessonMigrations(db).filter(move => move.from === from);
	if (latest.length === 0) return "empty";
	return sameMigrationGroup(targets, latest) ? "current" : "changed";
}

function writeLessonDestination(
	db: Database,
	from: string,
	targets: MemoryScopeMove[],
	target: string,
	text: string,
): MigrationGeneration {
	return db
		.transaction(() => {
			const generation = migrationGeneration(db, from, targets);
			// A synchronous write inside this short transaction cannot interleave with an
			// in-process re-key, and other processes cannot commit one until it commits.
			if (generation === "current") fs.writeFileSync(target, text);
			return generation;
		})
		.immediate();
}

async function withFileLocks<T>(paths: string[], fn: () => Promise<T>): Promise<T> {
	const [first, ...rest] = [...new Set(paths)].sort();
	if (!first) return fn();
	return withFileLock(first, () => withFileLocks(rest, fn));
}

/** Move captured lessons with the threads whose scope produced them, never leaving them for a new repository at the old path. */
export async function migrateLearnedLessons(
	agentDir: string,
	db: Database,
	moves: MemoryScopeMove[],
): Promise<boolean> {
	let succeeded = true;
	const preserveRoots = new Set(moves.filter(move => move.from === move.to).map(move => move.from));
	const groups = new Map<string, MemoryScopeMove[]>();
	for (const move of moves) {
		const group = groups.get(move.from) ?? [];
		if (!group.some(candidate => candidate.to === move.to)) group.push(move);
		groups.set(move.from, group);
	}
	for (const [from, targets] of groups) {
		const sourceRoot = getMemoryRootForScope(agentDir, from);
		const source = path.join(sourceRoot, LEARNED_LESSONS_FILE);
		try {
			if (targets.every(move => getMemoryRootForScope(agentDir, move.to) === sourceRoot)) {
				clearLessonMigrationGroup(db, targets);
				continue;
			}
			// A first normalized insertion can have no legacy directory at all. Probe it
			// without taking a lock whose sidecar would require that directory to exist.
			if ((await readOptionalText(source)) === undefined) {
				clearLessonMigrationGroup(db, targets);
				continue;
			}
			await Promise.all(
				targets.map(({ to }) =>
					fs.promises.mkdir(path.dirname(path.join(getMemoryRootForScope(agentDir, to), LEARNED_LESSONS_FILE)), {
						recursive: true,
					}),
				),
			);
			const targetPaths = targets.map(move =>
				path.join(getMemoryRootForScope(agentDir, move.to), LEARNED_LESSONS_FILE),
			);
			await withFileLocks([source, ...targetPaths], async () => {
				const sourceText = await readOptionalText(source);
				if (sourceText === undefined) {
					clearLessonMigrationGroup(db, targets);
					return;
				}
				const initial = db.transaction(() => migrationGeneration(db, from, targets)).immediate();
				if (initial === "empty") return;
				if (initial === "changed") {
					succeeded = false;
					return;
				}
				let preserveSource = preserveRoots.has(from);
				// Await file I/O without holding SQLite's synchronous write lock. A concurrent
				// re-key changes the generation checked again before the source is removed.
				for (const [index, move] of targets.entries()) {
					const target = targetPaths[index];
					const targetRoot = getMemoryRootForScope(agentDir, move.to);
					if (targetRoot === sourceRoot) {
						preserveSource = true;
						continue;
					}
					const targetText = await readOptionalText(target);
					if (targetText !== undefined && (await samePhysicalFile(source, target))) {
						preserveSource = true;
						continue;
					}
					// Fan out, not rename: every destination gets the captures before the source is removed.
					const text = targetText === undefined ? sourceText : mergeLearnedSections(targetText, sourceText);
					const generation = writeLessonDestination(db, from, targets, target, text);
					if (generation === "empty") return;
					if (generation === "changed") {
						succeeded = false;
						return;
					}
				}
				const applied = db
					.transaction(() => {
						const generation = migrationGeneration(db, from, targets);
						if (generation === "empty") return true;
						if (generation === "changed") return false;
						// Keep this synchronous unlink inside the short write transaction: a re-key
						// cannot install a keep-source generation between the check and removal.
						if (!preserveSource) fs.rmSync(source, { force: true });
						completeLessonMigrationGroup(db, targets);
						return true;
					})
					.immediate();
				if (!applied) succeeded = false;
			});
		} catch (error) {
			succeeded = false;
			logger.warn("Captured lessons could not be moved with their memory scope", {
				scope: from,
				destinations: targets.map(move => move.to),
				error: String(error),
			});
		}
	}
	return succeeded;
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
