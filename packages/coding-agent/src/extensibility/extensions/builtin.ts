import createAntigravityExtension from "../../antigravity";
import type { EventBus } from "../../utils/event-bus";
import { loadExtensionFromFactory } from "./loader";
import type { LoadExtensionsResult } from "./types";

/** Bind the session-independent built-in extensions into an already loaded extension set. */
export async function addBuiltinExtensions(
	result: Pick<LoadExtensionsResult, "extensions" | "runtime">,
	cwd: string,
	eventBus: EventBus,
) {
	result.extensions.push(
		await loadExtensionFromFactory(
			createAntigravityExtension,
			cwd,
			eventBus,
			result.runtime,
			"<builtin:antigravity>",
		),
	);
}
