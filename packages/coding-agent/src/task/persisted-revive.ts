import * as fs from "node:fs/promises";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { MAIN_AGENT_RULE_NAME, SUB_AGENT_RULE_NAME } from "../capability/rule";
import type { EffectiveExtensionRoots } from "../capability/types";
import { validateAgentAccountPools } from "../config/account-pools";
import type { Model } from "@oh-my-pi/pi-ai";
import { assertModelFitsTaskEffortCeiling } from "../thinking/levels";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveAgentAdvisorRolePattern,
	resolveExactModelIdentity,
} from "../config/model-resolver";
import { formatModelRoleAlias } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { MCPManager } from "../mcp/manager";
import { scopeMCPManager } from "../mcp/server-scope";
import { initializeExtensions } from "../modes/runtime-init";
import type { AsyncJobManagerApi } from "../async";
import type { PreparedExtension } from "../extensibility/extensions/types";
import { cfgDisabledExtensions, cfgSkills } from "../extensibility/settings";
import { loadSkills, type Skill } from "../extensibility/skills";
import type { PersistedSubagentReviverFactory } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, agentTranscriptStorage, MAIN_AGENT_ID } from "../registry/agent-registry";
import { createAgentSession } from "../sdk";
import type { AgentSession } from "../session/agent-session";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { ArtifactManagerApi } from "../session/artifacts";
import type { CostGateApi } from "../session/cost-gate";
import { installRetryFallbackRole } from "../session/retry-fallback-chains";
import type { AuthStorage } from "../session/auth-storage";
import { revivePersistedPlaced } from "../thread/executor-routing";
import { rpcSync } from "../thread/rpc";
import { subagentWorkerPool } from "../thread/subagent-worker";
import type { PersistedSessionInit } from "../session/session-entries";
import { extractSessionInit, hasConversationalHistory, SessionManager } from "../session/session-manager";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import type { EventBus } from "../utils/event-bus";
import {
	attachIrcWakeTurnMonitor,
	cacheRetentionSettings,
	compactionThresholdSettings,
	createSubagentSettings,
	followMCPTools,
	MEMORY_OFF_SETTINGS,
	recordMCPToolGrants,
	replayRevivedAgentStart,
	softRequestBudgetFor,
	subagentLspWritethroughSettings,
	subagentRetryFallbackRole,
	usesYield,
} from "./executor";
import { isCompletionProbeEnabled } from "./completion-probe";
import { discoverAgents, getAgent } from "./discovery";
import {
	assertPerCallModelApproved,
	parentModelGrantPattern,
	PerCallModelError,
	PerCallModelUnavailableError,
	type PerCallModelGrants,
} from "./model-approval";
import { cfgTaskAgentAccountPools, taskEffortCeiling } from "./settings";
import type { AgentDefinition } from "./types";

/**
 * Ambient context the reviver needs at revive time. The top-level session is
 * kept LIVE (cwd / artifact manager read on demand) so a later `/new` or cwd
 * move is followed rather than snapshotted; auth/models/settings are
 * process-stable and captured by reference.
 */
export interface PersistedSubagentReviveContext {
	session: AgentSession;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settings: Settings;
	/** LSP policy of the top-level session; revived subagents inherit it rather than defaulting on. */
	enableLsp: boolean;
	/**
	 * Shared event bus feeding RPC/collab subagent subscriptions. Passed through
	 * to the wake-turn monitor so an IRC send to a cold-revived subagent emits
	 * the same lifecycle/progress frames a live run does.
	 */
	eventBus?: EventBus;
	/** Root-scoped observability bus the revived run's frames also publish to. */
	subagentEventBus?: EventBus;
}

/**
 * Everything one cold revive of a persisted subagent needs, built on main per revive and
 * cloneable (live objects cross as their bridged proxies), so the session can be created
 * on main or inside a pooled worker alike.
 */
export interface PersistedReviveSpec {
	readonly id: string;
	readonly displayName: string;
	readonly parentId: string | undefined;
	readonly sessionFile: string;
	/** Backend that supplied the child's persisted session contract. */
	readonly sessionStorage?: SessionStorage;
	/** Depth derived from the persisted parent chain (drives capability gating). */
	readonly taskDepth: number;
	readonly backgroundLifecycle?: AgentSession["backgroundLifecycle"];
	readonly timedPromotion?: boolean;
	/** The live top-level session revived agents join (cwd, extension roots, parent grants). */
	readonly root: AgentSessionHandle;
	/**
	 * The subagent ran where {@link root} ran: no ancestor between them ran isolated. It is revived where the root
	 * runs now, which a resume pinned to `--cwd` can make another directory than the one its transcript records.
	 */
	readonly followsRootCwd: boolean;
	/** Registry id of {@link root}. */
	readonly rootAgentId: string;
	/**
	 * {@link root}'s live extension-root policy, which revived agents inherit: a main-thread
	 * function a worker calls synchronously, and the mirror of a worker-homed revival evaluates on main.
	 */
	readonly extensionRoots: () => EffectiveExtensionRoots;
	/**
	 * Id of the main session whose subagent tree the revived agent and its spawns join: the one its record names
	 * (a restored agent's, or one spawned before a `/new`), else {@link root}'s.
	 */
	readonly rootSessionId: string;
	readonly costGate: CostGateApi;
	readonly asyncJobManager: AsyncJobManagerApi | undefined;
	/** The root's artifact manager at revive time; a revived agent adopts it. */
	readonly artifactManager: ArtifactManagerApi | undefined;
	readonly preparedExtensions: readonly PreparedExtension[] | undefined;
	/** {@link root}'s `allowRestrictedExtensionTools` policy, applied when the revived contract is restricted. */
	readonly allowRestrictedExtensionTools: boolean;
	readonly authStorage: AuthStorage;
	readonly modelRegistry: ModelRegistry;
	readonly settings: Settings;
	readonly enableLsp: boolean;
	readonly eventBus: EventBus | undefined;
	readonly subagentEventBus: EventBus | undefined;
}

/**
 * Durable agent definition name (`scout`, `reviewer`, …) of a persisted subagent.
 * Cold-revived refs register with `displayName: id` (`registry/persisted-agents.ts`),
 * so a generated task id would silently drop agent-scoped rules and budgets.
 * `init.agent` carries the real name; only files predating that field fall back to
 * `displayName`. A parked transcript may also predate the `main`/`sub` definition-name
 * reservation (`discovery/helpers.ts`): a persisted `init.agent` of either sentinel
 * value from such a legacy custom agent must not masquerade as that sentinel, so it
 * falls back to `displayName` too, keeping it scoped as an ordinary subagent under its
 * generated id instead of `main` or the shared `sub` bucket.
 */
export function persistedAgentName(displayName: string, init: PersistedSessionInit): string {
	const normalized = init.agent?.trim().toLowerCase();
	return init.agent && normalized !== MAIN_AGENT_RULE_NAME && normalized !== SUB_AGENT_RULE_NAME
		? init.agent
		: displayName;
}

/**
 * The agent definition a cold-revived subagent's monitored turns report (IRC wakes,
 * `omp --restore`): persisted files predate an agent-source field, so frames carry
 * the runtime-neutral `user` source; the name is the registry ref's.
 */
export function persistedAgentDefinition(displayName: string, init: PersistedSessionInit): AgentDefinition {
	return {
		name: displayName,
		description: "",
		systemPrompt: init.systemPrompt.join("\n\n"),
		source: "user",
	};
}

/**
 * Build the factory the {@link AgentLifecycleManager} uses to cold-revive a
 * `parked` subagent ref restored from disk (Agent Hub scan, collab mirror, or a
 * resumed process). Such a ref carries a sessionFile but no in-memory adoption —
 * the executor's live reviver closure died with the process/turn that spawned
 * it — so `ensureLive` (IRC sends, hub focus) would otherwise refuse it.
 *
 * This rebuilds the subagent the same way `--resume` rebuilds a session: reopen
 * the JSONL and replay it through {@link createAgentSession}. The catch is that
 * resume restores only conversation/model from the file — the runtime contract
 * (tools / system prompt / output schema / kind) is built from options, so a
 * bare reopen would resurrect a wrong (top-level) session. We source that
 * contract from the persisted `session_init` entry instead, and mirror the
 * executor's subagent wiring (MCP proxy tools, depth-derived gating,
 * yield-required, active-tool clamp, registry status sync).
 */
export function createPersistedSubagentReviverFactory(
	ctx: PersistedSubagentReviveContext,
): PersistedSubagentReviverFactory {
	const registry = AgentRegistry.global();
	/**
	 * Folders main session transcripts are filed in: the live root's own, the session folders it designates, and the
	 * project buckets of the default sessions root.
	 */
	const isMainSessionFolder = (folder: string): boolean => {
		const rootFile = ctx.session.sessionFile;
		if (rootFile && path.resolve(path.dirname(rootFile)) === folder) return true;
		const designated = ctx.session.sessionManager.getSessionStorageDirs?.() ?? [];
		if (designated.some(dir => path.resolve(dir) === folder)) return true;
		return path.dirname(folder) === path.resolve(getSessionsDir());
	};
	/** Ancestors whose spawn contract was read; a written contract never changes, so one parse serves every revive. */
	const ancestorKinds = new Map<string, Promise<AncestorKind | undefined>>();
	return async ref => {
		const sessionFile = ref.sessionFile;
		if (!sessionFile) return undefined;
		const sessionStorage = ctx.session.sessionFile ? ctx.session.sessionManager.getStorage() : undefined;
		// Revive only through the backend holding the transcript; the same path in another one is a different file.
		if (agentTranscriptStorage(ref) !== customSessionStorage(sessionStorage)) return undefined;
		const peek = await SessionManager.peekSessionInit(sessionFile, sessionStorage);
		// No persisted contract (pre-session_init file), or (below) the directory it would run in
		// is gone (isolated/merged worktree, moved dir): leave it transcript-only
		// (history://) rather than resurrect a wrong or broken session.
		if (!peek?.init) return undefined;
		// Isolated runs are never resumable: their worktree is merged + cleaned,
		// and the parent was told messaging is impossible. A retained workspace
		// (capture/persist failure) still exists on disk and would pass the cwd
		// probe below, so gate on the stamped contract instead — otherwise a
		// restart + peer message revives the agent outside isolation, in the
		// parent cwd, contradicting the delivery notice.
		if (peek.init.isolated) return { refused: "it ran isolated, and isolated runs are not resumable by design" };
		const ancestorKind = (file: string): Promise<AncestorKind | undefined> => {
			if (file === ctx.session.sessionFile) return Promise.resolve("main");
			let kind = ancestorKinds.get(file);
			if (!kind) {
				kind = SessionManager.peekSessionInit(file, sessionStorage).then(read => {
					if (!read) return undefined;
					// Where it sits decides first: a transcript filed where main sessions are is the main session,
					// whatever entries it carries (a fork of a subagent's transcript keeps its contract).
					if (isMainSessionFolder(path.resolve(path.dirname(file)))) return "main";
					// Anywhere else it is a spawn (its parent's transcript may even be gone): without its contract yet
					// (a copy under way) it is not known.
					if (!read.init) return undefined;
					return read.init.isolated ? "isolated" : "spawn";
				});
				ancestorKinds.set(file, kind);
				// Only a spawn contract that was read stays: a file that cannot be read, or shows none (yet), is
				// read again next time.
				void kind.then(read => {
					if (read !== "spawn" && read !== "isolated") ancestorKinds.delete(file);
				});
			}
			return kind;
		};
		const followsRootCwd = await ranWhereRootRan(sessionFile, ancestorKind);
		// The directory it will run in must exist: the root's for one that follows it.
		try {
			await fs.stat(followsRootCwd ? ctx.session.sessionManager.getCwd() : peek.cwd);
		} catch {
			return undefined;
		}
		// taskDepth drives real capability gating (task-spawn allowance, memory
		// startup, …); derive it from the persisted parent chain rather than
		// assuming a fixed level.
		let taskDepth = 1;
		let parentId = ref.parentId;
		const seen = new Set<string>();
		while (parentId && parentId !== MAIN_AGENT_ID && !seen.has(parentId)) {
			seen.add(parentId);
			taskDepth++;
			parentId = registry.get(parentId)?.parentId;
		}
		return async (expectedRef, wait) => {
			// Live root state is read per revive, so a later `/new` or cwd move is followed.
			const root = ctx.session;
			const spec: PersistedReviveSpec = {
				id: ref.id,
				displayName: ref.displayName,
				parentId: ref.parentId,
				sessionFile,
				sessionStorage,
				taskDepth,
				root,
				// The adoption keeps this reviver across parks: an ancestor that could not be read yet is read again.
				followsRootCwd: followsRootCwd || (await ranWhereRootRan(sessionFile, ancestorKind)),
				backgroundLifecycle: root.backgroundLifecycle,
				timedPromotion: root.timedPromotion,
				rootAgentId: ctx.session.getAgentId?.() ?? MAIN_AGENT_ID,
				extensionRoots: rpcSync(() => root.effectiveExtensionRoots),
				rootSessionId: expectedRef.history?.rootSessionId ?? ctx.session.sessionManager.getSessionId(),
				costGate: ctx.session.costGate,
				asyncJobManager: ctx.session.asyncJobManager,
				artifactManager: ctx.session.sessionManager.getArtifactManager() ?? undefined,
				preparedExtensions: ctx.session.preparedExtensions,
				allowRestrictedExtensionTools: ctx.session.allowRestrictedExtensionTools,
				authStorage: ctx.authStorage,
				modelRegistry: ctx.modelRegistry,
				settings: ctx.settings,
				enableLsp: ctx.enableLsp,
				eventBus: ctx.eventBus,
				subagentEventBus: ctx.subagentEventBus,
			};
			// Worker mode: a revival is placed like a fresh spawn (main thread or a worker).
			const pool = subagentWorkerPool(ctx.settings);
			return pool
				? revivePersistedPlaced(pool, spec, expectedRef, revivePersistedSubagent, wait)
				: revivePersistedSubagent(spec, expectedRef);
		};
	};
}

/**
 * An ancestor transcript: the main session (the live root's, or one with no spawn contract outside any other
 * transcript's artifacts folder), or a spawn.
 */
type AncestorKind = "main" | "spawn" | "isolated";

/**
 * Whether the subagent whose transcript is `sessionFile` ran where the root session ran. A spawn's transcript lives in
 * its parent's artifacts directory (`<parent>/<child>.jsonl`), and a non-isolated spawn records its parent's cwd, so up
 * a chain of non-isolated parents to the main session that is the root's. An isolated ancestor ran in its own
 * worktree, and a parent transcript that cannot be read (`undefined`) is not assumed to be the root.
 */
async function ranWhereRootRan(
	sessionFile: string,
	ancestorKind: (file: string) => Promise<AncestorKind | undefined>,
): Promise<boolean> {
	let file = sessionFile;
	for (;;) {
		const parentFile = `${path.dirname(file)}.jsonl`;
		if (parentFile === file) return false;
		const kind = await ancestorKind(parentFile);
		if (kind !== "spawn") return kind === "main";
		file = parentFile;
	}
}

/**
 * The fixed skill list of a revived subagent whose spawn narrowed it with an agent `skills` allowlist: the skills a
 * fresh discovery finds under the names recorded in `session_init.skills`, with those in `hiddenSkills` kept
 * unlisted. A skill removed since the spawn is dropped. The discovery runs outside createAgentSession's
 * extension-root scope, so it takes the live owner's roots, as `rediscoverHostSkills` does, to find skills of
 * explicit and configured extension packages.
 */
async function narrowedSkills(
	names: readonly string[],
	hidden: readonly string[] | undefined,
	discovery: { cwd: string; settings: Settings; extensionRoots: EffectiveExtensionRoots },
): Promise<Skill[]> {
	if (names.length === 0) return [];
	const kept = new Set(names);
	const unlisted = new Set(hidden);
	const { skills } = await loadSkills({
		...cfgSkills.get(discovery.settings),
		cwd: discovery.cwd,
		disabledExtensions: cfgDisabledExtensions.get(discovery.settings),
		extensionRoots: discovery.extensionRoots,
	});
	return skills
		.filter(skill => kept.has(skill.name))
		.map(skill => (unlisted.has(skill.name) && skill.hide !== true ? { ...skill, hide: true } : skill));
}

/**
 * Rebuild the persisted subagent of `spec` on the calling thread (main, or the pooled
 * worker that will home it) and claim `expectedRef` for it.
 */
export async function revivePersistedSubagent(spec: PersistedReviveSpec, expectedRef: AgentRef): Promise<AgentSession> {
	const ref = { id: spec.id, displayName: spec.displayName, parentId: spec.parentId };
	const { sessionFile, taskDepth } = spec;
	const registry = AgentRegistry.global();
	// Re-open fresh on every revive: park closes the writer, so this takes
	// the single-writer lock cleanly and restores the full message history.
	const reopened = await SessionManager.open(sessionFile, undefined, spec.sessionStorage, {
		suppressBreadcrumb: true,
		throwIfMissing: true,
	});
	const entries = reopened.getEntries();
	const init = extractSessionInit(entries);
	if (!init) {
		await reopened.close();
		throw new Error(
			`Cannot revive subagent "${ref.id}": session file "${sessionFile}" has no persisted session contract. The agent was not revived.`,
		);
	}
	if (!hasConversationalHistory(entries)) {
		await reopened.close();
		throw new Error(
			`Cannot revive subagent "${ref.id}": session file "${sessionFile}" has no message history (truncated to header/session_init). The agent was not revived.`,
		);
	}
	const resolveParentSession = () =>
		ref.parentId === spec.rootAgentId ? spec.root : registry.get(ref.parentId ?? "")?.session;
	const parentSession = resolveParentSession();
	let perCallModel: Model | undefined;
	let assertApprovedModel: ((model: Model) => void) | undefined;
	if (init.perCallModel) {
		try {
			if (!init.perCallModelIdentity || init.perCallThinkingLevel === undefined) {
				throw new PerCallModelError(
					`Cannot revive subagent "${ref.id}": its per-call model identity and thinking level were not recorded separately, so they cannot be restored exactly. The agent was not revived.`,
				);
			}
			await spec.modelRegistry.awaitBackgroundRefresh();
			perCallModel = resolveExactModelIdentity(init.perCallModelIdentity, spec.modelRegistry);
			if (!perCallModel) {
				throw new PerCallModelError(
					`Cannot revive subagent "${ref.id}": its per-call model ${init.perCallModelIdentity} is no longer available. A per-call worker revives only on its exact saved model.`,
				);
			}
			// File definitions follow the live parent's discovery scope; a missing parent
			// can use current root file discovery, never unrelated root-local pseudonyms.
			const discoverySession = parentSession ?? spec.root;
			const configuredAgent = init.agent
				? getAgent(
						[
							...(
								await discoverAgents(
									discoverySession.sessionManager.getCwd(),
									undefined,
									discoverySession.effectiveExtensionRoots,
								)
							).agents,
							...(parentSession?.getSessionAgents() ?? []),
						],
						init.agent,
					)
				: undefined;
			const matchPreferences = structuredClone(getModelMatchPreferences(spec.settings.grantAuthority()));
			// One grants object per live parent model keeps approval decisions cached across requests.
			const grantsByParentModel = new Map<string | undefined, PerCallModelGrants>();
			const grantsFor = (parentModelPattern: string | undefined): PerCallModelGrants => {
				let grants = grantsByParentModel.get(parentModelPattern);
				if (!grants) {
					grants = {
						settings: spec.settings,
						agentName: init.agent ?? ref.displayName,
						agentModel: configuredAgent?.model,
						agentSource: configuredAgent?.source,
						agentRemoved: configuredAgent === undefined,
						parentModelPattern,
						matchPreferences,
					};
					grantsByParentModel.set(parentModelPattern, grants);
				}
				return grants;
			};
			assertApprovedModel = model => {
				// Parent models grant only while the real parent is live, including
				// after this revival; transcript metadata never substitutes for it.
				const liveParentSession = resolveParentSession();
				const parentModel = liveParentSession?.model;
				try {
					assertPerCallModelApproved(
						model,
						grantsFor(parentModel ? parentModelGrantPattern(parentModel) : undefined),
						spec.modelRegistry,
					);
				} catch (error) {
					// Only an approval denial depends on the parent; an unavailable model is refused either way.
					if (
						liveParentSession ||
						!(error instanceof PerCallModelError) ||
						error instanceof PerCallModelUnavailableError
					)
						throw error;
					throw new PerCallModelError(
						`${error.message} Parent agent "${ref.parentId ?? "unknown"}" of revived subagent "${ref.id}" is not live; its model grants nothing and its parent-local agent grants are unavailable until the parent is revived.`,
					);
				}
			};
			assertApprovedModel(perCallModel);
			assertModelFitsTaskEffortCeiling(perCallModel, taskEffortCeiling(spec.settings));
		} catch (error) {
			await reopened.close();
			throw error;
		}
	}
	// Rebuild the same advisor opt-in the original spawn resolved: `"on"` =
	// advisor-role model, anything else = the pattern stamped onto this
	// session's `modelRoles.advisor`. Spawn persists it already expanded
	// against the spawning owner's roles (a parent subagent may override
	// them); expanding again is a no-op for those and only resolves aliases
	// in files written before that. Absent = unadvised (the
	// createSubagentSettings default).
	const subagentSettings = createSubagentSettings(spec.settings, {
		...subagentLspWritethroughSettings(spec.settings),
		...(init.readSummarize === false ? { "read.summarize.enabled": false } : undefined),
		...(init.memory === false ? MEMORY_OFF_SETTINGS : undefined),
		...(init.advisor
			? {
					"advisor.enabled": true,
					...(init.advisor !== "on"
						? {
								modelRoles: {
									...spec.settings.getModelRoles(),
									advisor: resolveAgentAdvisorRolePattern(init.advisor, spec.settings),
								},
							}
						: undefined),
				}
			: undefined),
		...compactionThresholdSettings(init.compactionThreshold),
		...cacheRetentionSettings(init.cacheRetention),
	});
	// Restore the `subagent:<id>` fallback chain the spawn installed; the
	// transcript alone cannot rebuild it (multi-model agent patterns and
	// inherited role chains are resolved only at spawn).
	if (init.retryFallback) {
		installRetryFallbackRole(subagentSettings, subagentRetryFallbackRole(ref.id), init.retryFallback);
	}
	// Account pools are owner policy, like the extension roots below: take the
	// live exact-name `task.agentAccountPools` entry, never a transcript copy.
	const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(spec.settings));
	const oauthAccountPools =
		init.agent && Object.hasOwn(agentAccountPools, init.agent) ? agentAccountPools[init.agent] : undefined;
	const spawnModelPattern =
		init.modelRole && init.modelRole !== "default"
			? [formatModelRoleAlias(init.modelRole), ...(init.resolvedModel ? [init.resolvedModel] : [])]
			: init.resolvedModel;
	// A session-local switch since spawn (a prewalk handoff) is the model the agent
	// was working on; the spawn selection only backs it up when it is unavailable.
	const sessionLocalModel = reopened.getSessionLocalModelChange()?.model;
	// A per-call worker revives only onto its exact saved model: no role alias, no auth fallback.
	const persistedModelPattern = init.perCallModel
		? undefined
		: sessionLocalModel
			? [sessionLocalModel, ...(spawnModelPattern === undefined ? [] : [spawnModelPattern].flat())]
			: spawnModelPattern;
	const artifactManager = spec.artifactManager;
	if (artifactManager) reopened.adoptArtifactManager(artifactManager);
	// A restricted persisted contract must not consult process-global MCP
	// state: same-name MCP tools are untrusted capability sources.
	const restrictToolNames = init.restrictToolNames === true;
	// A subagent limited to no MCP server revives without one, as it spawned.
	const mcpServers = init.mcpServers;
	const mcpManager = restrictToolNames || mcpServers?.length === 0 ? undefined : MCPManager.instance();
	// Subscribe before minting proxies so a manager change during startup is replayed on bind.
	// The revived session reopens its own view from the grants its record kept. A record restored from
	// its transcript has none, so that view opens from the owner's, as in a new process.
	const mcpFollower = mcpManager
		? followMCPTools(scopeMCPManager(mcpManager, mcpServers), {
				scope: reopened.getSessionId(),
				grants: expectedRef.history?.mcpToolGrants,
				onClose: recordMCPToolGrants(ref.id),
			})
		: undefined;
	const mcpProxyTools = mcpFollower?.proxyTools() ?? [];

	let session: AgentSession;
	try {
		const cwd = spec.root.sessionManager.getCwd();
		// Tools take the cwd from the manager, which reopened in the directory the transcript records; the session
		// below is created in the root's. A subagent that ran where the root ran follows it there.
		if (spec.followsRootCwd && path.resolve(reopened.getCwd()) !== path.resolve(cwd)) {
			reopened.setCwdWithoutRelocation(cwd);
		}
		// A list its spawn narrowed comes back as that fixed list; without one, the session rediscovers every skill.
		const skills =
			init.skills &&
			(await narrowedSkills(init.skills, init.hiddenSkills, {
				cwd,
				settings: subagentSettings,
				extensionRoots: spec.extensionRoots(),
			}));
		({ session } = await createAgentSession({
			cwd,
			costGate: spec.costGate,
			authStorage: spec.authStorage,
			// Revived agents join the root session tree, so their observability
			// frames ride the same bus the RPC/collab surfaces subscribed to.
			subagentEventBus: spec.subagentEventBus,
			modelRegistry: spec.modelRegistry,
			...(perCallModel ? { model: perCallModel, thinkingLevel: init.perCallThinkingLevel ?? undefined } : {}),
			...(persistedModelPattern ? { modelPattern: persistedModelPattern } : {}),
			modelPatternParentFallback: init.perCallModel ? undefined : init.resolvedModel,
			settings: subagentSettings,
			sessionManager: reopened,
			agentId: ref.id,
			agentDisplayName: ref.displayName,
			// `agents` rule scoping keys on the durable definition name (see `persistedAgentName`).
			agentName: persistedAgentName(ref.displayName, init),
			parentTaskPrefix: ref.id,
			asyncJobManager: spec.asyncJobManager,
			backgroundLifecycle: spec.backgroundLifecycle,
			timedPromotion: spec.timedPromotion,
			parentAgentId: ref.parentId,
			rootSessionId: spec.rootSessionId,
			oauthAccountPools,
			// A spawn whose `effort` hint was held to task.maxEffort / task.maxEffortByModel keeps the live ceiling,
			// so a later level change or retry fallback stops there, as before the revive. Older files carry no mark.
			...(init.taskEffortCeiling ? { thinkingLevelCeiling: taskEffortCeiling(spec.settings) } : {}),
			// A per-call model is held to the operator's current grants, not the transcript's,
			// never switches models, and keeps the live task.maxEffort / task.maxEffortByModel ceiling the spawn ran under.
			...(assertApprovedModel
				? {
						thinkingLevelCeiling: taskEffortCeiling(spec.settings),
						disableModelFallback: true,
						disableServerSideFallback: true,
						assertDispatchModel: (model: Model) => {
							assertApprovedModel(model);
							assertModelFitsTaskEffortCeiling(model, taskEffortCeiling(spec.settings));
						},
					}
				: {}),
			expectedAgentRef: expectedRef,
			taskDepth,
			// Same cap as a fresh spawn: bridge long tool waits, never warm after the subagent settles.
			cacheWarming: "streaming",
			toolNames: init.tools,
			// The persisted enabled set includes tool commands: keep them as commands,
			// or they come back as top-level tools and change the replayed tool list.
			mountedToolNames: init.mountedTools,
			outputSchema: init.outputSchema,
			outputSchemaMode: init.outputSchemaMode,
			restrictToolNames: restrictToolNames || undefined,
			allowRestrictedExtensionTools: spec.allowRestrictedExtensionTools,
			requireYieldTool: usesYield(init.outputSchema),
			systemPrompt: () => [...init.systemPrompt],
			skills,
			// Inherit current owner policy, never extension authority from a transcript.
			extensionRoots: spec.extensionRoots,
			preloadedPreparedExtensions: spec.preparedExtensions,
			// Old files predate persisted spawns: deny re-spawning rather than let
			// createAgentSession default to wildcard ("*").
			spawns: init.spawns ?? "",
			hasUI: false,
			enableLsp: restrictToolNames ? false : spec.enableLsp,
			...(restrictToolNames
				? {
						enableIrc: false,
						enableMCP: false,
						preloadedExtensionPaths: [],
						preloadedCustomToolPaths: [],
					}
				: {
						// Own discovery would connect every configured server; a scoped subagent only reuses the process manager.
						enableMCP: !mcpManager && mcpServers === undefined,
						mcpManager,
						mcpServers,
						mcpTools: mcpProxyTools.length > 0 ? mcpProxyTools : undefined,
						mcpToolScope: mcpFollower?.scope,
						syncMCPTools: mcpFollower ? () => mcpFollower.sync() : undefined,
					}),
		}));
	} catch (error) {
		mcpFollower?.dispose();
		throw error;
	}
	// A per-call worker runs only on its exact saved model, never a similarly named survivor.
	if (init.perCallModel) {
		try {
			const saved = init.perCallModelIdentity!;
			const identity = session.model ? formatModelStringWithRouting(session.model) : undefined;
			if (identity !== saved) {
				throw new PerCallModelError(
					`Cannot revive subagent "${ref.id}": its per-call model ${saved} is no longer available${identity ? ` (resolution found ${identity})` : ""}. A per-call worker revives only on its exact saved model.`,
				);
			}
			// An explicit unset selector must not inherit a new default while reviving.
			if (init.perCallThinkingLevel === null) session.setThinkingLevel(undefined);
		} catch (error) {
			mcpFollower?.dispose();
			await session.dispose();
			throw error;
		}
	}
	// The ceiling cannot clamp a model with no effort at or below it, so a marked revive onto one fails,
	// as its spawn does, instead of sending its first request above task.maxEffort / task.maxEffortByModel.
	if (init.taskEffortCeiling && session.model) {
		try {
			assertModelFitsTaskEffortCeiling(session.model, taskEffortCeiling(spec.settings));
		} catch (error) {
			mcpFollower?.dispose();
			await session.dispose();
			throw error;
		}
	}
	mcpFollower?.bind(session);
	// Clamp the active set to the persisted list: createAgentSession's
	// `alwaysInclude` can re-add non-defaultInactive extension/custom tools
	// the original run didn't carry. Unknown/missing names are ignored.
	await session.setActiveToolsByName([...init.tools, ...session.getMountedToolCommandNames()]);
	// The yield tool's schema carries the last batch's items; the replayed prefix must match it.
	if (init.workPoolYieldItems) await session.setWorkPoolYieldItems(init.workPoolYieldItems);
	// Wire the extension runtime exactly as the live executor does. Without
	// this the runner stays pre-init, every action method throws
	// `ExtensionRuntimeNotInitializedError`, and a `tool_call` handler that
	// touches a runtime action trips the fail-closed gate in `emitToolCall`,
	// blocking every tool — including the hidden `yield` — in the revived
	// agent. `session_start` also re-runs so extensions restore per-session
	// state (issue #8824).
	await initializeExtensions(session, {
		reportSendError: (action, err) => logger.error("Extension send failed", { action, error: err.message }),
		reportRuntimeError: err => logger.error("Extension error", { path: err.extensionPath, error: err.error }),
	});
	await replayRevivedAgentStart(session);
	// Cold revives must drive registry status themselves — createAgentSession
	// doesn't wire this generically (the live path does it in the executor).
	// The internal run-state signal precedes deferrable public `agent_end`,
	// keeping idle-TTL ownership synchronized even while prompts unwind.
	registry.syncSessionStatus(ref.id, session);
	attachIrcWakeTurnMonitor(session, {
		id: ref.id,
		agent: persistedAgentDefinition(ref.displayName, init),
		completionProbe: isCompletionProbeEnabled(spec.settings, taskDepth - 1),
		...softRequestBudgetFor(persistedAgentName(ref.displayName, init), spec.settings),
		eventBus: spec.eventBus,
		subagentEventBus: spec.subagentEventBus,
		sessionFile,
		outputSchema: init.outputSchema,
		outputSchemaMode: init.outputSchemaMode,
		// Anchor artifacts to the revived ref's own dir (its parent's children
		// dir), not the live root session's, matching the spawn callers (#11563).
		artifactsDir: path.dirname(sessionFile),
	});
	return session;
}
