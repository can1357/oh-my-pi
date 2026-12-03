/**
 * Subdirectory context files (`contextFiles.nested`).
 *
 * Startup discovery loads the context files of the working directory and its ancestors. This loads
 * the ones in directories below it, the first time a successful `read`, `write`, `edit` or
 * `ast_edit` call touches a path there. Each delivery is one hidden custom message, and what was
 * delivered is read back from those typed messages: a file whose message a compaction, rewind or
 * shake removed or shortened loads again on the next touch, and a resumed session does not repeat one.
 */

import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AfterToolCallContext, AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, prompt, relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { cfgDisabledExtensions } from "../extensibility/settings";
import { extractUriScheme } from "../internal-urls/parse";
import nestedContextTemplate from "../prompts/system/nested-context-notice.md" with { type: "text" };
import { loadProjectContextFiles, withoutAgentsMd } from "../system-prompt";
import type { AstEditToolDetails } from "../tools/details/ast-edit";
import type { EditToolDetails } from "../tools/details/edit";
import type { ReadToolDetails } from "../tools/details/read";
import type { WriteToolDetails } from "../tools/details/write";
import { readDetailsLinkPath } from "../tools/read";
import { cfgContextFilesNested } from "./context-settings";
import type { CustomMessage } from "./messages";

const NESTED_CONTEXT_MESSAGE_TYPE = "nested-context";

/** Context files one hidden {@link NESTED_CONTEXT_MESSAGE_TYPE} message carries, by absolute path. */
interface NestedContextDetails {
	paths: string[];
}

interface NestedContextFile {
	path: string;
	content: string;
	/** Directory the file governs. */
	scope: string;
}

export interface NestedContextFilesHost {
	settings: Settings;
	/** The session's working directory. */
	cwd(): string;
	/** Messages currently in the model's context. */
	messages(): readonly AgentMessage[];
}

/** Launch flags the nested files follow, as `CreateAgentSessionOptions` documents them. */
export interface NestedContextFilesOptions {
	noContextFiles?: boolean;
	excludeAgentsMd?: boolean;
}

export class NestedContextFiles {
	readonly #host: NestedContextFilesHost;
	readonly #options: NestedContextFilesOptions;
	/** Files touched since the last delivery point, by absolute path. */
	readonly #pending = new Map<string, NestedContextFile>();
	/** Each scope's files, discovered once until {@link clear}. */
	readonly #discovered = new Map<string, Promise<NestedContextFile[]>>();

	constructor(host: NestedContextFilesHost, options: NestedContextFilesOptions = {}) {
		this.#host = host;
		this.#options = options;
	}

	/** Queues the context files of every directory below cwd that a successful file-tool call touched. */
	async noteToolResult(ctx: AfterToolCallContext): Promise<void> {
		if (ctx.isError || this.#options.noContextFiles || !cfgContextFilesNested.get(this.#host.settings)) return;
		const cwd = path.resolve(this.#host.cwd());
		const scopes = new Set<string>();
		for (const target of touchedPaths(ctx.toolCall.name, ctx.result.details)) {
			const resolved = path.resolve(cwd, target);
			if (!relativePathWithinNormalizedRoot(cwd, resolved)) continue;
			for (const scope of governingScopes(cwd, await governingDir(resolved))) scopes.add(scope);
		}
		if (scopes.size === 0) return;
		const loaded = await Promise.all([...scopes].map(scope => this.#filesIn(scope)));
		for (const file of loaded.flat()) this.#pending.set(file.path, file);
	}

	/**
	 * Builds the hidden message carrying each queued file that no nested-context message still in
	 * context holds whole, shallowest directory first so deeper files read as the overrides; clears
	 * the queue.
	 */
	take(): CustomMessage<NestedContextDetails> | undefined {
		if (this.#pending.size === 0) return undefined;
		const deliveries: Array<{ paths: unknown[]; content: string }> = [];
		for (const message of this.#host.messages()) {
			if (message.role !== "custom" || message.customType !== NESTED_CONTEXT_MESSAGE_TYPE) continue;
			const { details, content } = message;
			if (isRecord(details) && Array.isArray(details.paths) && typeof content === "string") {
				deliveries.push({ paths: details.paths, content });
			}
		}
		// An ancestor's path is shorter than its descendants'; the sort is stable for files sharing a scope.
		const files = [...this.#pending.values()]
			.filter(
				file => !deliveries.some(held => held.paths.includes(file.path) && held.content.includes(file.content)),
			)
			.sort((a, b) => a.scope.length - b.scope.length);
		this.#pending.clear();
		if (files.length === 0) return undefined;
		return {
			role: "custom",
			customType: NESTED_CONTEXT_MESSAGE_TYPE,
			content: prompt.render(nestedContextTemplate, { files }),
			details: { paths: files.map(file => file.path) },
			attribution: "agent",
			display: false,
			timestamp: Date.now(),
		};
	}

	/** Drops queued and discovered files; the conversation they were touched in is gone. */
	clear(): void {
		this.#pending.clear();
		this.#discovered.clear();
	}

	/**
	 * The scope's files, discovered on its first touch. Discovery reads through the process-wide fs
	 * cache, which only `/new` and `/clear` reset, so a later pass before {@link clear} would find
	 * the same files. A failed one loads nothing, rather than failing the tool call that touched the
	 * scope, and is retried on the next touch.
	 */
	#filesIn(scope: string): Promise<NestedContextFile[]> {
		let files = this.#discovered.get(scope);
		if (!files) {
			files = this.#discover(scope).catch(error => {
				this.#discovered.delete(scope);
				logger.warn("Nested context file discovery failed", { scope, error: String(error) });
				return [];
			});
			this.#discovered.set(scope, files);
		}
		return files;
	}

	/** The files startup discovery would load for `scope` itself, had the session started there. */
	async #discover(scope: string): Promise<NestedContextFile[]> {
		const disabledExtensions = [...cfgDisabledExtensions.get(this.#host.settings)];
		const found = await loadProjectContextFiles({ cwd: scope, disabledExtensions });
		return (this.#options.excludeAgentsMd ? withoutAgentsMd(found) : found).flatMap(file =>
			// Project files only (user files carry no depth), and only the scope's own: its ancestors are scopes too.
			// Formatted with any open fence closed, as startup renders context files, and trimmed as the
			// notice renders it, so `take()` finds a delivered file in its message.
			file.depth !== undefined && relativePathWithinNormalizedRoot(scope, file.path) !== null
				? [{ path: file.path, content: prompt.format(prompt.closeCodeFence(file.content)).trim(), scope }]
				: [],
		);
	}
}

/** Absolute paths a file-tool call read or changed, from its result details. */
function touchedPaths(toolName: string, details: unknown): string[] {
	if (!isRecord(details)) return [];
	switch (toolName) {
		case "read": {
			// A multi-path read links each part instead of recording one path.
			const read = details as ReadToolDetails;
			return [readDetailsLinkPath(read), ...(read.displayReadTargetLinks ?? [])].filter(
				link => typeof link === "string",
			);
		}
		case "write": {
			const { resolvedPath, touchesNoFiles } = details as WriteToolDetails;
			return resolvedPath && !touchesNoFiles ? [resolvedPath] : [];
		}
		// `apply_patch` is the edit tool's wire name in apply_patch mode; a move touches the directory it left too.
		case "edit":
		case "apply_patch": {
			const { path: filePath, sourcePath, perFileResults } = details as Partial<EditToolDetails>;
			const files: Array<{ path?: string; sourcePath?: string }> = perFileResults?.filter(file => !file.isError) ?? [
				{ path: filePath, sourcePath },
			];
			return files.flatMap(file => [file.path, file.sourcePath].filter(link => typeof link === "string"));
		}
		case "ast_edit": {
			// Display paths, relative to the cwd the call ran in; internal URLs stay URLs.
			const { files, cwd } = details as Partial<AstEditToolDetails>;
			if (!files || !cwd) return [];
			return files.filter(file => extractUriScheme(file) === undefined).map(file => path.resolve(cwd, file));
		}
		default:
			return [];
	}
}

/** The directory whose context files govern `target`: a directory itself, else its parent. */
async function governingDir(target: string): Promise<string> {
	const stats = await fs.stat(target).catch(() => null);
	return stats?.isDirectory() ? target : path.dirname(target);
}

/**
 * Directories strictly below `cwd`, from the shallowest down to `dir`. Stops at a dependency
 * (`node_modules`) or hidden directory: files at or below one are not the project's instructions.
 * `node_modules` matches in any case, since a case-insensitive filesystem resolves any spelling.
 */
function governingScopes(cwd: string, dir: string): string[] {
	const relative = relativePathWithinNormalizedRoot(cwd, dir);
	if (!relative) return [];
	const scopes: string[] = [];
	let scope = cwd;
	for (const segment of relative.split(path.sep)) {
		if (segment.toLowerCase() === "node_modules" || segment.startsWith(".")) break;
		scope = path.join(scope, segment);
		scopes.push(scope);
	}
	return scopes;
}
