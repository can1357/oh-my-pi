const MIGRATION_KEY_REMEDY = "add a retry.fallbackChains key that maps the old selector to the new one";

/**
 * The refusal text. A launch names its `--model` remedy; a session switch has no
 * such flag (its caller passes the model itself), so it keeps the bare refusal.
 * For a removed provider both say the provider is not available (it may be
 * renamed, uninstalled, or an extension that failed to load) and name the key remedy.
 */
export function sessionModelRestoreMessage(
	modelSelector: string,
	removedProvider: boolean,
	at: "launch" | "switch",
): string {
	const refusal = `Could not restore model ${modelSelector}`;
	if (!removedProvider) return at === "switch" ? refusal : `${refusal}. Use --model to choose a model.`;
	const provider = modelSelector.slice(0, Math.max(modelSelector.indexOf("/"), 0));
	const missing = `${refusal}: provider ${provider} is not available`;
	return at === "switch"
		? `${missing}. To restore the model, ${MIGRATION_KEY_REMEDY}.`
		: `${missing}. Use --model to choose a model, or ${MIGRATION_KEY_REMEDY}.`;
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
