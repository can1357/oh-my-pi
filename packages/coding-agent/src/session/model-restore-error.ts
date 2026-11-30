const MIGRATION_KEY_REMEDY = "add a retry.fallbackChains key that maps the old selector to the new one";

/**
 * The refusal text. A launch names its `--model` remedy; a session switch has no
 * such flag (its caller passes the model itself), so it keeps the bare refusal.
 * For a removed provider both name the key remedy.
 */
export function sessionModelRestoreMessage(
	modelSelector: string,
	removedProvider: boolean,
	at: "launch" | "switch",
): string {
	const refusal = `Could not restore model ${modelSelector}`;
	if (at === "switch") return removedProvider ? `${refusal}. To restore it, ${MIGRATION_KEY_REMEDY}.` : refusal;
	return removedProvider
		? `${refusal}. Use --model to choose a model, or ${MIGRATION_KEY_REMEDY}.`
		: `${refusal}. Use --model to choose a model.`;
}

/** Saved models were exhausted without permission to substitute another model. */
export class SessionModelRestoreError extends Error {
	/**
	 * `removedProvider` names the `retry.fallbackChains` remedy, which only
	 * applies when the saved selector's provider is gone; a present provider
	 * whose model is missing has no key to walk, so it is left out.
	 */
	constructor(modelSelector: string, removedProvider = false) {
		super(sessionModelRestoreMessage(modelSelector, removedProvider, "launch"));
		this.name = "SessionModelRestoreError";
	}
}
