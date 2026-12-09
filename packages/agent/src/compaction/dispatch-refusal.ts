/** Records the first refusal a compaction request's admission raised, beside the caller's own observer. */
export interface DispatchRefusalRecorder {
	/** The observer to pass with the request; undefined when it has neither an admission nor an observer. */
	readonly onDispatchRefusal: ((error: unknown) => void) | undefined;
	/** The first refusal recorded: terminal for the request, never retried or replaced by a later error. */
	readonly refusal: { error: unknown } | undefined;
}

/** A recorder for one request admitted by `beforeDispatch`, reporting each refusal to `onDispatchRefusal` too. */
export function recordDispatchRefusals(
	beforeDispatch: (() => void) | undefined,
	onDispatchRefusal: ((error: unknown) => void) | undefined,
): DispatchRefusalRecorder {
	let refusal: { error: unknown } | undefined;
	return {
		onDispatchRefusal:
			beforeDispatch || onDispatchRefusal
				? error => {
						refusal ??= { error };
						onDispatchRefusal?.(error);
					}
				: undefined,
		get refusal() {
			return refusal;
		},
	};
}
