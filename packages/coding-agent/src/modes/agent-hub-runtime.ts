import * as fs from "node:fs";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentHubRemote } from "./view-model/overlays/agent-hub";
import { type AgentCostSnapshot, type AgentTreeSpend, aggregateCost } from "./view-model/overlays/agent-hub-projection";
import type { AgentTranscriptEntry, AgentTranscriptSource } from "./view-model/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "../task/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../registry/persisted-agents";
import { type AiuTotals, sessionAiu } from "../session/aiu-billing";
import { type AgentSessionHandle, isAgentViewSession } from "../session/agent-session-handle";
import type { UsageStatistics } from "../session/session-entries";
import { normalizeAssistantMessage, parseSessionEntries } from "../session/session-loader";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE, isIdleCompactionMarkerInfo } from "../session/compaction/labels";
import { SHAKE_DELTA_TYPE } from "../session/compaction/types";
import { createCompactionMarker } from "../session/transcript/idle-compaction-marker";
import { customMessageEntryMessage } from "../session/transcript/transcript-entry";
import { jobResultOf } from "../session/transcript/tool-execution";
import type { AgentHubProps } from "../ui/overlays/pickers/agent-hub";

/** Filesystem and parser used by local and host-backed transcript viewers. */
export const agentTranscriptSource: AgentTranscriptSource = {
	fs,
	parseEntries: text => {
		const entries: AgentTranscriptEntry[] = [];
		for (const entry of parseSessionEntries(text)) {
			if (entry.type === "message") {
				if (entry.message.role === "assistant") normalizeAssistantMessage(entry.message);
				entries.push(entry);
			} else if (
				entry.type === "compaction" ||
				entry.type === "model_change" ||
				(entry.type === "custom" && jobResultOf(entry))
			) {
				entries.push(entry);
			} else if (
				entry.type === "custom_message" &&
				entry.display !== false &&
				(entry.customType === "handoff" || entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE)
			) {
				const message = customMessageEntryMessage(entry);
				if (message) {
					const { id, parentId, timestamp } = entry;
					entries.push({ type: "message", id, parentId, timestamp, message });
				}
			} else if (
				entry.type === "custom" &&
				entry.customType === SHAKE_DELTA_TYPE &&
				isRecord(entry.data) &&
				isIdleCompactionMarkerInfo(entry.data.marker)
			) {
				entries.push({
					type: "message",
					id: entry.id,
					parentId: entry.parentId,
					timestamp: entry.timestamp,
					message: createCompactionMarker(entry.data.marker, entry.timestamp),
				});
			}
		}
		return entries;
	},
};

/** Whether live `session` registers `toolName` as a non-built-in tool: its calls run an extension's tool. */
export function runsExtensionTool(session: AgentSessionHandle | null | undefined, toolName: string): boolean {
	return (
		!!session &&
		isAgentViewSession(session) &&
		session.getToolByName(toolName) !== undefined &&
		!session.hasBuiltInTool(toolName)
	);
}

/** Host services the Agent Hub reads (registry, lifecycle, IRC, activity), plus the transcript source its viewer reads. */
export function createAgentHubRuntime(
	options: {
		registry?: AgentRegistryApi;
		lifecycle?: AgentLifecycleApi;
		irc?: IrcBusApi;
		activity?: AgentActivityIndex;
		remote?: AgentHubRemote;
		settings?: Settings;
		sessionFile?: string | null;
		/** Id of the session whose tree the hub lists; refs whose record names it are in scope. */
		sessionId?: string | null;
	} = {},
): Pick<
	AgentHubProps<AgentRef>,
	"registry" | "inSession" | "lifecycle" | "irc" | "activity" | "manageActivityLive" | "loadPersisted" | "getRoleInfo"
> & { transcript: AgentTranscriptSource } {
	const registry = options.registry ?? AgentRegistry.global();
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	const rootSessionId = options.sessionId ?? undefined;
	// Keyed by id and source transcript, not ref identity: reviving a killed copy
	// (`AgentRegistry.reopen`) swaps in a new ref on the same transcript.
	const copied = new Set<string>();
	const copyKey = (ref: { id: string; sessionFile: string | null }): string => `${ref.id}\0${ref.sessionFile}`;
	return {
		registry,
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session. A ref that
		// names this session as its root belongs wherever its transcript lives
		// (a security scan keeps its tree in the security store).
		inSession:
			rootSessionFile && !options.remote
				? ref =>
						(rootSessionId !== undefined && ref.history?.rootSessionId === rootSessionId) ||
						isSessionTreeRef(ref, rootSessionFile) ||
						copied.has(copyKey(ref))
				: undefined,
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity:
			options.activity ??
			new AgentActivityIndex({
				remote: options.remote,
				extensionTool: (agentId, toolName) => runsExtensionTool(registry.get(agentId)?.session, toolName),
			}),
		manageActivityLive: !options.activity,
		transcript: agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				onCopiedRef: ref => copied.add(copyKey(ref)),
			}),
		getRoleInfo: options.settings ? role => getRoleInfo(role, options.settings!) : undefined,
	};
}

/**
 * Agent Hub spend (dollars and AI credits) for the main session's subagent tree
 * (descendants included). Excludes the main session's own advisors, which the
 * status line bills separately. With `rootSessionId`, a ref whose record names
 * its main session (`history.rootSessionId`, written at spawn and restore)
 * counts when that is `rootSessionId`, with or without a transcript (a run with
 * no session keeps its subagents' transcripts outside any session tree). Any
 * other ref with a transcript counts only inside `rootSessionFile`'s artifacts
 * tree (the process-global registry keeps earlier sessions' agents); a
 * file-less one counts only while this session's observer tracks it, so
 * without `observers` only transcript-backed refs count.
 */
export function sumSubagentTreeCost(args: {
	refs: readonly AgentRef[];
	observers?: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	/** Id of the main session whose tree is summed; undefined for a subagent's own tree. */
	rootSessionId?: string;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}): AgentTreeSpend {
	const { observers, rootSessionFile, rootSessionId, sessionCosts } = args;
	const rows: AgentRef[] = [];
	const observedById = new Map<string, ObservableSession>();
	// Multi-session hosts (ACP, SDK) register each root as `kind: "main"` under
	// its own id, not `MAIN_AGENT_ID`. A root and its advisors are billed apart
	// from the tree, and a root's transcript always belongs to itself. A `main`
	// session that names this tree's root (a security scan) is a member, not a root.
	const mainIds = new Set([MAIN_AGENT_ID]);
	for (const ref of args.refs) {
		if (ref.kind === "main" && (rootSessionId === undefined || ref.history?.rootSessionId !== rootSessionId)) {
			mainIds.add(ref.id);
		}
	}
	for (const ref of args.refs) {
		if (mainIds.has(ref.id)) continue;
		if (ref.kind === "advisor" && mainIds.has(ref.parentId ?? MAIN_AGENT_ID)) continue;
		const observed = observers?.getSession(ref.id);
		const refRootSessionId = ref.history?.rootSessionId;
		const inTree =
			rootSessionId !== undefined && refRootSessionId !== undefined
				? refRootSessionId === rootSessionId
				: ref.sessionFile
					? Boolean(rootSessionFile) && isSessionTreeRef(ref, rootSessionFile)
					: observed !== undefined;
		if (!inTree) continue;
		rows.push(ref);
		if (observed) observedById.set(ref.id, observed);
	}
	return aggregateCost({ rows, observedById, sessionCosts });
}

/**
 * A session's server-reported AI credits: its own recorded calls (`usage`, its usage index) plus
 * its subagent tree's (`tree`, from {@link sumSubagentTreeCost}). Undefined until a call reported
 * a charge or missed its frame.
 */
export function sessionTreeAiu(
	usage: Pick<UsageStatistics, "aiuNano" | "aiuUnknownCalls">,
	tree: AgentTreeSpend,
): AiuTotals | undefined {
	return sessionAiu({ nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls }, tree.aiu);
}
