/**
 * Model Instructions Capability
 *
 * `model-instructions/*.md` files: text the system prompt carries only while a model matching the
 * file's globs is active, placed at a named anchor (see `session/model-instructions.ts`).
 */
import { defineCapability } from ".";
import type { SourceMeta } from "./types";

/** A parsed `model-instructions/<name>.md` file. */
export interface ModelInstructionFile {
	/** File name without `.md`; a project file shadows the user file of the same name. */
	name: string;
	/** Absolute path to the file */
	path: string;
	/** Model globs; any match selects the file. */
	models: readonly string[];
	/** Model globs that deselect the file. */
	exclude: readonly string[];
	/** A `{% slot %}` of the bundled system prompt, or `append` for the project block's end. */
	at: string;
	/** Markdown body, trimmed */
	text: string;
	_source: SourceMeta;
}

export const modelInstructionCapability = defineCapability<ModelInstructionFile>({
	id: "model-instructions",
	displayName: "Model Instructions",
	description: "Per-model system prompt text selected by model glob (model-instructions/*.md)",
	key: file => file.name,
});
