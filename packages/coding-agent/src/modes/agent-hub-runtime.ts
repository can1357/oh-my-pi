import type { AgentHubRemote } from "./view-model/overlays/agent-hub";
import { type AgentCostSnapshot, type AgentTreeSpend, aggregateCost } from "./view-model/overlays/agent-hub-projection";
import type { AgentTranscriptSource } from "./view-model/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "../task/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../registry/persisted-agents";
import { type AiuTotals, sessionAiu } from "../session/aiu-billing";
import type { UsageStatistics } from "../session/session-entries";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import { defaultSessionStorage, readSessionLinesFrom, type SessionStorage } from "../session/session-storage";
import type { AgentHubProps } from "../ui/overlays/pickers/agent-hub";

/**
 * Transcript reads and parser used by local and host-backed transcript viewers.
 * Reads go through `storage()`, the session storage holding the transcripts:
 * under `session.storage: sql` a transcript is a row with no file behind it.
 * Each read is a window of at most 8 MiB (more only for a longer line), which
 * the viewer reads on from.
 */
function transcriptSource(storage: () => SessionStorage): AgentTranscriptSource {
	return {
		stat: file => {
			const stat = storage().statSync(file);
			return { size: stat.size, mtimeMs: stat.mtimeMs, dev: stat.dev, ino: stat.ino };
		},
		readFrom: async (file, offset) => (await readSessionLinesFrom(storage(), file, offset)).text,
		parseEntries: text => {
			const entries = parseSessionEntries(text).filter(
				entry => entry.type === "message" || entry.type === "model_change",
			);
			for (const entry of entries) {
				if (entry.type === "message" && entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
			}
			return entries;
		},
	};
}

/** {@link transcriptSource} over the default session storage, for viewers without a session at hand. */
export const agentTranscriptSource: AgentTranscriptSource = transcriptSource(defaultSessionStorage);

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
		/** Storage the session's subagent tree lives in (its session manager's); default: the default session storage. */
		storage?: SessionStorage;
	} = {},
): Pick<
	AgentHubProps<AgentRef>,
	"registry" | "inSession" | "lifecycle" | "irc" | "activity" | "manageActivityLive" | "loadPersisted" | "getRoleInfo"
> & { transcript: AgentTranscriptSource } {
	const registry = options.registry ?? AgentRegistry.global();
	const { storage } = options;
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	// Keyed by id and source transcript, not ref identity: reviving a killed copy
	// (`AgentRegistry.reopen`) swaps in a new ref on the same transcript.
	const copied = new Set<string>();
	const copyKey = (ref: { id: string; sessionFile: string | null }): string => `${ref.id}\0${ref.sessionFile}`;
	return {
		registry,
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session.
		inSession:
			rootSessionFile && !options.remote
				? ref => isSessionTreeRef(ref, rootSessionFile) || copied.has(copyKey(ref))
				: undefined,
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote, storage }),
		manageActivityLive: !options.activity,
		transcript: storage ? transcriptSource(() => storage) : agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				storage,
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
	// from the tree, and a root's transcript always belongs to itself.
	const mainIds = new Set([MAIN_AGENT_ID]);
	for (const ref of args.refs) if (ref.kind === "main") mainIds.add(ref.id);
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
