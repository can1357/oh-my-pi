/**
 * Per-model prompt instructions: `model-instructions/*.md` files select models by glob in their
 * frontmatter and place their body at a named anchor of the system prompt.
 */
import { logger, parseFrontmatter, prompt } from "@oh-my-pi/pi-utils";
import { loadCapability } from "../capability";
import { type ModelInstructionFile, modelInstructionCapability } from "../capability/model-instruction";
import systemPromptTemplate from "../prompts/system/system-prompt.md" with { type: "text" };
import { compileModelGlob, type ModelGlobTarget } from "../utils/model-patterns";

/** An instruction resolved for the active model. */
export interface ModelInstruction {
	readonly at: string;
	readonly text: string;
}

/** A discovered file with its globs compiled. */
export interface CompiledModelInstruction extends ModelInstruction {
	readonly include: readonly ((model: ModelGlobTarget) => boolean)[];
	readonly exclude: readonly ((model: ModelGlobTarget) => boolean)[];
}

const FRONTMATTER_KEYS: Record<string, true> = { models: true, exclude: true, at: true };
const GLOB_LIST_RULE = "must be a glob or a non-empty list of globs, without surrounding spaces";
const NO_COMPILED: readonly CompiledModelInstruction[] = [];
const NO_INSTRUCTIONS: readonly ModelInstruction[] = [];
/** Valid `at` values, read off the bundled template on first parse of an `at`. */
let anchors: readonly string[] | undefined;

function globList(value: unknown): string[] | undefined {
	const list = typeof value === "string" ? [value] : value;
	if (!Array.isArray(list) || list.length === 0) return undefined;
	return list.every(glob => typeof glob === "string" && glob.length > 0 && glob === glob.trim()) ? list : undefined;
}

/**
 * Selection and placement of a `model-instructions/*.md` file.
 *
 * @throws Error naming every problem: malformed frontmatter, an unknown key, missing or malformed
 * `models`/`exclude` globs, an unknown `at` anchor, or an empty body.
 */
export function parseModelInstructionFile(
	content: string,
	filePath: string,
): Pick<ModelInstructionFile, "models" | "exclude" | "at" | "text"> {
	const { frontmatter, body } = parseFrontmatter(content, { source: filePath, level: "fatal", repair: false });
	const problems: string[] = [];
	for (const key in frontmatter) {
		if (!Object.hasOwn(FRONTMATTER_KEYS, key)) problems.push(`unknown key ${JSON.stringify(key)}`);
	}
	const models = globList(frontmatter.models);
	if (!models) problems.push(`models ${GLOB_LIST_RULE}`);
	const exclude = frontmatter.exclude === undefined ? [] : globList(frontmatter.exclude);
	if (!exclude) problems.push(`exclude ${GLOB_LIST_RULE}`);
	const at = frontmatter.at ?? "append";
	anchors ??= [...prompt.blocks(systemPromptTemplate), "append"];
	if (typeof at !== "string" || !anchors.includes(at)) problems.push(`at must be one of ${anchors.join(", ")}`);
	if (!body) problems.push("body must not be empty");
	if (problems.length > 0 || !models || !exclude || typeof at !== "string") {
		throw new Error(`${filePath}: ${problems.join("; ")}`);
	}
	return { models, exclude, at, text: body };
}

/** Compiles discovered files, user files first, then by name, so the rendered order is stable. */
export function compileModelInstructions(files: readonly ModelInstructionFile[]): CompiledModelInstruction[] {
	return files
		.toSorted(
			(a, b) =>
				Number(a._source.level === "project") - Number(b._source.level === "project") ||
				a.name.localeCompare(b.name),
		)
		.map(file => ({
			include: file.models.map(compileModelGlob),
			exclude: file.exclude.map(compileModelGlob),
			at: file.at,
			text: file.text,
		}));
}

/** Discovers and compiles the `model-instructions/*.md` files of `cwd`'s project and the user `agentDir`. */
export async function loadModelInstructions(
	cwd: string,
	agentDir: string,
): Promise<readonly CompiledModelInstruction[]> {
	const { items, warnings } = await loadCapability<ModelInstructionFile>(modelInstructionCapability.id, {
		cwd,
		agentDir,
	});
	for (const warning of warnings) logger.warn("Skipped model instruction file", { warning });
	return items.length === 0 ? NO_COMPILED : compileModelInstructions(items);
}

/** Instructions of every file selecting `model`, in compiled order. */
export function resolveModelInstructions(
	compiled: readonly CompiledModelInstruction[],
	model: ModelGlobTarget | undefined,
): readonly ModelInstruction[] {
	if (!model || compiled.length === 0) return NO_INSTRUCTIONS;
	const selected: ModelInstruction[] = [];
	for (const entry of compiled) {
		if (entry.include.some(matches => matches(model)) && !entry.exclude.some(matches => matches(model))) {
			selected.push({ at: entry.at, text: entry.text });
		}
	}
	return selected;
}
