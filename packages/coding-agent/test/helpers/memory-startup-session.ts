import type { refreshMemoryToolDeveloperInstructionsCacheAfterStartup } from "@oh-my-pi/pi-coding-agent/memories";

type MemoryStartupSession = Parameters<typeof refreshMemoryToolDeveloperInstructionsCacheAfterStartup>[0];

/**
 * A session the startup can adopt a summary into, whose head refresh commits whenever `commitIf` allows it, as a
 * real session's does while nothing else holds its head. `promptBound` stands for a request that bound the prompt.
 */
export function memoryStartupSession(
	sessionManager: MemoryStartupSession["sessionManager"],
	{ promptBound = false }: { promptBound?: boolean } = {},
): MemoryStartupSession {
	return {
		sessionManager,
		isStreaming: false,
		promptBound,
		runToolRegistryMutation: mutation => mutation(),
		async proposeHeadRefresh(commitIf, onPublished) {
			if (!commitIf || commitIf()) onPublished?.();
		},
	};
}
