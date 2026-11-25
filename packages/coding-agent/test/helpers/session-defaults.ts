import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

/** Spread first in a session fake; keep state and behavior overrides on the fake itself. */
export function createSessionDefaults() {
	const sessionManager = SessionManager.inMemory();
	const runStateListeners = new Set<(state: "running" | "idle") => void>();
	const sessionChangeCallbacks = new Set<() => void>();
	const disposers: Array<() => void> = [];
	let disposed = false;
	return {
		sessionManager,
		// These fixtures model ordinary assignment work, never a diagnostic reminder turn.
		isStallDiagnosticTurn: () => false,
		setActiveToolsByName: async (_toolNames: string[]) => {},
		getMountedToolCommandNames: () => [],
		waitForIdle: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForAdvisorCatchup: async () => true,
		getToolByName: () => undefined,
		getLastAssistantMessage: () => undefined,
		isRunActive: false,
		wakeSources: undefined,
		hasQueuedSteering: () => false,
		waitForRunEnd: async () => {},
		waitForTurnObservations: async () => {},
		abort: async () => {},
		dispose: async () => {
			if (disposed) return;
			disposed = true;
			for (const dispose of disposers.splice(0)) dispose();
			runStateListeners.clear();
			sessionChangeCallbacks.clear();
			await sessionManager.close();
		},
		setIrcWakeTurnObserver: () => {},
		holdIrcWakes: () => () => {},
		ownContinuations: () => () => {},
		isParentIrcSteer: () => false,
		isAdvisorActive: () => false,
		subscribeRunState: (listener: (state: "running" | "idle") => void) => {
			runStateListeners.add(listener);
			return () => {
				runStateListeners.delete(listener);
			};
		},
		registerSessionChangeCallback: (callback: () => void) => {
			sessionChangeCallbacks.add(callback);
			return () => {
				sessionChangeCallbacks.delete(callback);
			};
		},
		addDisposer: (dispose: () => void) => {
			disposers.push(dispose);
		},
		// Executor disposers snapshot this on release; a fake session has no skill visibility to carry.
		snapshotSkillVisibility: () => undefined,
		setProjectMoveScope: () => {},
		getWorkPoolYieldItems: () => [],
		settings: Settings.isolated(),
	} satisfies Partial<AgentSession>;
}
