/** The refusal text, with the `--model` remedy and, for a removed provider, the key remedy. */
export function sessionModelRestoreMessage(modelSelector: string, removedProvider: boolean): string {
	const base = `Could not restore model ${modelSelector}. Use --model to choose a model`;
	return removedProvider
		? `${base}, or add a retry.fallbackChains key that maps the old selector to the new one.`
		: `${base}.`;
}

/** Saved models were exhausted without permission to substitute another model. */
export class SessionModelRestoreError extends Error {
	/**
	 * `removedProvider` names the `retry.fallbackChains` remedy, which only
	 * applies when the saved selector's provider is gone; a present provider
	 * whose model is missing has no key to walk, so it is left out.
	 */
	constructor(modelSelector: string, removedProvider = false) {
		super(sessionModelRestoreMessage(modelSelector, removedProvider));
		this.name = "SessionModelRestoreError";
	}
}
