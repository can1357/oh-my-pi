/**
 * Keeps a tool call's spill files in step with what a `tool_result` handler returns.
 *
 * Tools save oversized output as `local://N.log` while they run, before any handler sees the
 * result. {@link SpillScope} remembers which spills one call saved, so when a handler replaces
 * the content, the files that content linked stop serving the original.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { UserContentBlock } from "@oh-my-pi/pi-ai";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { logger, spillUrlIds, toError } from "@oh-my-pi/pi-utils";
import { formatOutputNotice, type OutputMeta } from "../tools/output-meta-format";
import { type ArtifactManagerApi, writeArtifact } from "./artifacts";

const activeScope = new AsyncLocalStorage<SpillScope>();

/** Reports a spill the session just claimed or saved to the tool call that is running, if one is tracked. */
export function recordSpill(manager: ArtifactManagerApi, id: string): void {
	activeScope.getStore()?.record(manager, id);
}

/** What a result showed before its handlers ran. */
interface ShownOutput {
	/** Text of each text block. */
	readonly texts: readonly string[];
	/** This call's spills the result links. */
	readonly spillIds: readonly string[];
}

/** The spills one tool call saves. */
export class SpillScope {
	readonly #managers = new Map<string, ArtifactManagerApi>();

	/** Runs the tool; spills it saves, including from callbacks bound to this context, belong to this scope. */
	run<T>(execute: () => T): T {
		return activeScope.run(this, execute);
	}

	record(manager: ArtifactManagerApi, id: string): void {
		this.#managers.set(id, manager);
	}

	/**
	 * Captures `result` before handlers run (they may edit its blocks in place); undefined when it links no spill of
	 * this call. Spills it does not link are left out: a background job or subagent may still be writing them.
	 */
	capture(result: AgentToolResult): ShownOutput | undefined {
		if (this.#managers.size === 0) return undefined;
		const meta: OutputMeta | undefined = result.details?.meta;
		// Programmatic results carry their link only in `details.meta`.
		const linked = spillUrlIds(joinTextContent(result.content) + formatOutputNotice(meta));
		const spillIds = linked.map(String).filter(id => this.#managers.has(id));
		if (spillIds.length === 0) return undefined;
		return { texts: result.content.flatMap(block => (block.type === "text" ? [block.text] : [])), spillIds };
	}

	/**
	 * Rewrites the spills `shown` links to the text of `delivered`, unless `delivered` still contains everything
	 * `shown` did (a handler that only added to the result withheld nothing). A spill that cannot be rewritten is
	 * deleted; failing that too is logged, and the call still delivers the handler's content.
	 */
	async reconcile(shown: ShownOutput | undefined, delivered: readonly UserContentBlock[]): Promise<void> {
		if (!shown) return;
		const text = joinTextContent(delivered);
		if (shown.texts.every(original => text.includes(original))) return;
		await Promise.all(shown.spillIds.map(id => this.#replace(id, text)));
	}

	async #replace(id: string, text: string): Promise<void> {
		const manager = this.#managers.get(id);
		if (!manager) return;
		try {
			using _writer = manager.projectMoveWriter?.enter();
			const file = await manager.getPath(id);
			if (!file) return;
			try {
				await writeArtifact(file, text);
			} catch (error) {
				logger.warn("Could not rewrite the spill of a replaced tool result; deleting it", {
					file,
					error: toError(error).message,
				});
				await fs.rm(file, { force: true });
			}
		} catch (error) {
			logger.error("The spill of a replaced tool result still holds the original output", {
				id,
				error: toError(error).message,
			});
		}
	}
}
