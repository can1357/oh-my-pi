/**
 * Presentation of `tools.codemode: only`.
 *
 * In `only` mode the wire tool set collapses to `codemode` plus the tools the agent loop and the
 * user-interaction affordances need top-level (`ask`, `todo`, `task`, `yield`, `wait`, `goal`).
 * Every other enabled tool — built-ins, MCP tools, extension tools — stays in the registry and in
 * the eval bridge's enabled set, so scripts call it as `await tools.<name>(args)` through the same
 * validated, approval-gated path as a direct call; it is only hidden from the direct tool
 * declarations the model sees.
 */

/** Tools that stay top-level in `codemode: only` mode: the sandbox itself plus loop and user-affordance tools. */
export const CODEMODE_ONLY_TOP_LEVEL_TOOLS: Readonly<Record<string, true>> = {
	codemode: true,
	ask: true,
	todo: true,
	task: true,
	yield: true,
	wait: true,
	goal: true,
};

/**
 * Names of the selected tools `codemode: only` hides from the top-level declarations. Empty when
 * `only` is not active or `codemode` is not among the selected tools.
 *
 * While a plan is being drafted (`planModeEnabled`), `write` and an enabled `edit` stay top-level
 * too: plan mode's own tool rule governs them, and the exception disappears on plan exit when
 * the caller recomputes with `planModeEnabled: false`.
 */
export function codemodeOnlyHiddenNames(
	selected: readonly { readonly name: string }[],
	options: { only: boolean; planModeEnabled: boolean },
): Set<string> {
	if (!options.only || !selected.some(({ name }) => name === "codemode")) return new Set();
	return new Set(
		selected
			.filter(({ name }) => {
				if (Object.hasOwn(CODEMODE_ONLY_TOP_LEVEL_TOOLS, name)) return false;
				if (options.planModeEnabled && (name === "write" || name === "edit")) return false;
				return true;
			})
			.map(({ name }) => name),
	);
}
