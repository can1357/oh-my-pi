import { type } from "@oh-my-pi/omptype";
import { errorMessage, prompt } from "@oh-my-pi/pi-utils";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import memoryEditDescription from "../prompts/tools/memory-edit.md" with { type: "text" };
import type { ToolSession } from ".";
import { memoryNoticeErrorText } from "../memory-backend/messages";
import { cfgMemoryBackend } from "../memory-backend/settings";
import type { SupermemoryForgetResult } from "../supermemory/client";
import { hasSupermemoryToolState, requireMnemopi, requireSupermemory } from "./memory-tool-support";

/**
 * Whether memory `id` is forgotten after a forget: `already` when an earlier forget did it (a
 * retried forget reached the desired state), otherwise `failure` says why it was not.
 */
function forgetOutcome(
	id: string,
	result: SupermemoryForgetResult,
	location: string,
): { already: boolean } | { failure: string } {
	if (result.matches.includes(id)) return { already: false };
	const error = result.errors.find(item => item.id === id)?.error ?? "";
	if (/already forgotten/i.test(error)) return { already: true };
	if (/not found/i.test(error)) return { failure: `Memory ${id} was not found ${location}.` };
	return {
		failure: `Memory ${id} was not forgotten ${location}: ${memoryNoticeErrorText(error) || "no reason given"}.`,
	};
}

const memoryEditSchema = type({
	op: type("'update' | 'forget' | 'invalidate'").describe("memory edit operation"),
	id: type("string").describe("memory id from recall output"),
	"content?": type("string").describe("replacement content for update"),
	"importance?": type("number").describe("replacement importance for update (0–1)"),
	"replacement_id?": type("string").describe("replacement memory id for invalidate"),
});

export type MemoryEditParams = typeof memoryEditSchema.infer;

export class MemoryEditTool implements AgentTool<typeof memoryEditSchema> {
	readonly name = "memory_edit";
	readonly approval = "read" as const;
	readonly label = "Memory Edit";
	get description(): string {
		return prompt.render(memoryEditDescription);
	}
	readonly parameters = memoryEditSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	get summary(): string {
		return cfgMemoryBackend.get(this.session.settings) === "supermemory"
			? "Update, forget, or invalidate Supermemory memories"
			: "Update, forget, or invalidate Mnemopi memories";
	}

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryEditTool | null {
		const backend = cfgMemoryBackend.get(session.settings);
		if (backend === "mnemopi") return new MemoryEditTool(session);
		return backend === "supermemory" && hasSupermemoryToolState(session) ? new MemoryEditTool(session) : null;
	}

	async execute(_id: string, params: MemoryEditParams, signal?: AbortSignal): Promise<AgentToolResult> {
		if (cfgMemoryBackend.get(this.session.settings) === "supermemory") return this.#editSupermemory(params, signal);
		const state = requireMnemopi(this.session);
		const { op, id, content, importance } = params;
		if (op === "update" && content === undefined && importance === undefined) {
			throw new Error("memory_edit update requires content or importance.");
		}
		const result = await state.editScopedMemory(op, id, {
			content,
			importance: importance === undefined ? undefined : Math.max(0, Math.min(1, importance)),
			replacementId: params.replacement_id,
		});
		const location = result.bank ? ` in bank ${result.bank}${result.store ? ` (${result.store})` : ""}` : "";
		let text = `Memory ${id} ${result.status}${location}.`;
		if (result.status === "not_found") text = `Memory ${id} was not found${location}.`;
		else if (result.status === "not_editable") {
			text = `Memory ${id} is a read-only fact${location}; it cannot be edited. Read it with memory://${id}.`;
		}
		return { content: [{ type: "text", text }], details: result };
	}

	/**
	 * `forget`/`invalidate` → soft forget by id (hidden from search, kept server-side); an already
	 * forgotten memory counts as done. Supermemory has no memory update, hard delete, importance, or
	 * forget reason: `update` stores the corrected text as a document with instant processing first,
	 * then forgets the old memory; Supermemory forms the new memory from the document asynchronously.
	 * Any other op is rejected before a request, so an unknown op can never forget anything.
	 */
	async #editSupermemory(params: MemoryEditParams, signal?: AbortSignal): Promise<AgentToolResult> {
		const state = requireSupermemory(this.session);
		const { namespace } = state;
		const location = `in namespace ${namespace}`;
		if (params.op !== "update" && params.op !== "forget" && params.op !== "invalidate") {
			throw new Error(`memory_edit does not support op ${String(params.op)}.`);
		}
		if (!params.id) throw new Error(`memory_edit ${params.op} requires id.`);
		if (params.op === "update" && !params.content) {
			throw new Error(
				params.importance === undefined
					? "memory_edit update requires content."
					: "memory_edit update requires content: Supermemory memories have no importance.",
			);
		}
		const { id } = params;
		if (params.op === "update") {
			const content = params.content ?? "";
			// Cancelled before the billed upload starts: nothing to finish.
			signal?.throwIfAborted();
			// A retry of the same correction (its reply lost) updates the same document instead of adding one.
			const documentId = `omp-edit-${new Bun.CryptoHasher("sha256").update(`${namespace}\u0000${id}\u0000${content}`).digest("hex")}`;
			const document = await state.save(
				content,
				{ source: "coding-agent-memory-edit", replaces: id },
				documentId,
				"instant",
			);
			const pending =
				"Supermemory forms the new memory from the document asynchronously (instant processing), so it may take a moment and may be worded differently.";
			let outcome: { already: boolean } | { failure: string };
			try {
				// No signal: the corrected document is stored, so finish the swap even if the call was
				// aborted; otherwise both the old and the new memory stay. Bounded by the client timeout.
				outcome = forgetOutcome(id, await state.forgetMemory(id), location);
			} catch (error) {
				outcome = { failure: errorMessage(error) };
			}
			if ("failure" in outcome) {
				throw new Error(
					`Stored the corrected text as document ${document.id} ${location}, but memory ${id} could not be forgotten. ${outcome.failure} ${pending}`,
				);
			}
			const forgot = outcome.already ? `memory ${id} was already forgotten` : `forgot memory ${id}`;
			const ignored =
				params.importance === undefined ? "" : " Supermemory memories have no importance; it was ignored.";
			return {
				content: [
					{
						type: "text",
						text: `Stored the corrected text as document ${document.id} ${location} and ${forgot}. ${pending}${ignored}`,
					},
				],
				details: { status: "updated", namespace, documentId: document.id },
			};
		}
		const outcome = forgetOutcome(id, await state.forgetMemory(id, signal), location);
		if ("failure" in outcome) throw new Error(outcome.failure);
		const status = params.op === "forget" ? "forgotten" : "invalidated";
		const text = outcome.already
			? `Memory ${id} was already forgotten ${location}.`
			: `Memory ${id} ${status} ${location}.`;
		return {
			content: [{ type: "text", text }],
			details: { status, namespace },
		};
	}
}
