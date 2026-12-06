import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import { $flag } from "@oh-my-pi/pi-utils";

import type { EditMode } from "../tools/details/edit";
import type { Settings } from "../config/settings";
import { cfgEditMode, type EditModeSetting, editModelVariants } from "../edit/settings";
import { ToolConversationState } from "../tools/tool-state";
import { matchModelPattern } from "./model-patterns";

/** `edit.modelVariants` entry for `model`: the longest pattern occurring in it (case-insensitive). */
export function editVariantForModel(settings: Settings, model: string | undefined): EditMode | undefined {
	return matchModelPattern(editModelVariants.get(settings), model);
}

export interface EditModeSessionLike {
	settings: Settings;
	getActiveModelString?: () => string | undefined;
	/**
	 * The conversation's tool state, where a hashline session records its switch to `replace`
	 * (`edit/hashline-fallback.ts`). Only a {@link ToolConversationState} counts: an `AgentSession`
	 * passes its agent state under this name.
	 */
	state?: unknown;
}

/**
 * Whether `session`'s conversation switched its edit tool from hashline to `replace`. A conversation a
 * session switch is replacing (`ToolConversationState.superseded`) no longer speaks for the session.
 */
export function hashlineFallbackEngaged(session: EditModeSessionLike): boolean {
	const state = session.state instanceof ToolConversationState ? session.state : undefined;
	return state?.superseded !== true && state?.hashlineFallback?.engaged === true;
}

interface SessionEditMode {
	mode: EditModeSetting;
	/** Hashline that the session's own edit outcomes may still switch to `replace`. */
	adaptive: boolean;
}

function resolveSessionEditMode(session: EditModeSessionLike): SessionEditMode {
	const mode = cfgEditMode.get(session.settings);
	if (mode === "none") return { mode, adaptive: false };

	const activeModel = session.getActiveModelString?.();
	const modelVariant = editVariantForModel(session.settings, activeModel);
	if (modelVariant) return { mode: modelVariant, adaptive: false };
	// `PI_EDIT_VARIANT` and `PI_STRICT_EDIT_MODE` pin the mode exactly; only settings-derived hashline
	// adapts, to the model's class and to how the session's hashline edits fare.
	if (mode !== "hashline" || cfgEditMode.provenance(session.settings) === "env" || $flag("PI_STRICT_EDIT_MODE")) {
		return { mode, adaptive: false };
	}
	if (hashlineFallbackEngaged(session)) return { mode: "replace", adaptive: false };
	if (activeModel && startsOnReplace(activeModel)) return { mode: "replace", adaptive: false };
	return { mode, adaptive: true };
}

/** Model classes whose edits fail hashline's range rules often enough to start on `replace`. */
function startsOnReplace(activeModel: string): boolean {
	const identity = classifyModel("", activeModel, { lenient: true });
	return (
		identity.class === "kimi" ||
		identity.class === "mimo" ||
		identity.class === "minimax" ||
		identity.class === "deepseek" ||
		identity.class === "stepfun" ||
		identity.family === "codex-spark" ||
		(identity.class === "glm" && identity.family === "flash" && identity.revision === "5.3.0") ||
		(identity.class === "qwen" && identity.revision === "3.8.0")
	);
}

/**
 * Edit tool variant for the active model, or `"none"` when `edit.mode` removes the tool.
 * `"none"` wins over `edit.modelVariants`: tool registration follows the setting, not the model.
 * A hashline session whose edits keep getting rejected takes `replace` for the rest of the
 * conversation, so the tool's schema, description and grammar switch together.
 */
export function resolveEditMode(session: EditModeSessionLike): EditModeSetting {
	return resolveSessionEditMode(session).mode;
}

/**
 * Whether `session` edits in hashline that its own outcomes may still switch to `replace`: no
 * `PI_EDIT_VARIANT`, `PI_STRICT_EDIT_MODE` or `edit.modelVariants` entry pins it, and it has not
 * switched yet.
 */
export function hashlineFallbackApplies(session: EditModeSessionLike): boolean {
	return resolveSessionEditMode(session).adaptive;
}

/**
 * The grammar `edit` calls take under `session`, as an `EditTool` without a pinned mode reads
 * them: `magic` applies its model-written batch through `replace`, and `none` keeps a valid
 * schema until the next built-in reconcile unregisters the tool.
 */
export function resolveEditToolMode(session: EditModeSessionLike): EditMode {
	const mode = resolveEditMode(session);
	return mode === "none" || mode === "magic" ? "replace" : mode;
}
