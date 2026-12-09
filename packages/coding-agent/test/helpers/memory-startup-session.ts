/**
 * The prompt-binding surface memory startup adoption reads from an `AgentSession`: nothing streams, a registry mutation
 * runs at once, the prompt stays unanswered while `unanswered` holds, and a prompt rebuild publishes (calling
 * `onPublished`) unless its `commitIf` refuses or `publishes` is false. `onRebuild` runs as the rebuild starts, before
 * that decision.
 */
export function memoryStartupSession(
	options: { publishes?: boolean; unanswered?: () => boolean; onRebuild?: () => void } = {},
) {
	return {
		isStreaming: false,
		runToolRegistryMutation: <T>(mutation: () => Promise<T>) => mutation(),
		promptUnanswered: options.unanswered ?? (() => true),
		refreshBaseSystemPrompt: async (commitIf?: () => boolean, refresh?: { onPublished?: () => void }) => {
			options.onRebuild?.();
			if (options.publishes !== false && commitIf?.() !== false) refresh?.onPublished?.();
		},
	};
}
