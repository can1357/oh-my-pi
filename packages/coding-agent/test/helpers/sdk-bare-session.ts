import type {
	ExtensionActions,
	ExtensionContextActions,
	ExtensionRunner,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";

/** Options that switch off every ambient discovery source (extensions, skills, context, MCP, LSP, Python). */
export function bareSessionOptions(): CreateAgentSessionOptions {
	return {
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	};
}

export const noopExtensionActions = (): ExtensionActions => ({
	sendMessage: () => {},
	sendUserMessage: async () => {},
	appendEntry: () => {},
	setLabel: () => {},
	getActiveTools: () => [],
	getAllTools: () => [],
	setActiveTools: async () => {},
	getCommands: () => [],
	setModel: async () => false,
	getThinkingLevel: () => undefined,
	setThinkingLevel: () => {},
	getSessionName: () => undefined,
	setSessionName: async () => {},
});

export const noopContextActions = (): ExtensionContextActions => ({
	getModel: () => undefined,
	isIdle: () => true,
	abort: () => {},
	hasPendingMessages: () => false,
	shutdown: () => {},
	getContextUsage: () => undefined,
	compact: async () => {},
	getSystemPrompt: () => [],
	getSkills: () => [],
	setSkillHidden: async () => {},
	getTodoPhases: () => [],
	commitTodoPhases: () => {},
});

/** Stands in for a mode controller's `initialize` so handlers bind and buffered events flush. */
export function initializeRunnerForTest(runner: ExtensionRunner | undefined): void {
	runner?.initialize(noopExtensionActions(), noopContextActions());
}
