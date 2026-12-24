import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { prompt } from "@oh-my-pi/pi-utils";
import contextNotesDescription from "../prompts/tools/context-notes.md" with { type: "text" };
import contextNotesTextDescription from "../prompts/tools/context-notes-text.md" with { type: "text" };
import newContextDescription from "../prompts/tools/new-context.md" with { type: "text" };
import {
	CONTEXT_NOTES_ENTRY_TYPE,
	type ContextNotesEntry,
	getContextNotes,
	MAX_CONTEXT_NOTES_BYTES,
} from "../session/context-notes";
import { cfgCompactionExperimentalContextManagement } from "../session/context-settings";
import type { SessionEntry } from "../session/session-entries";
import type { ToolSession } from ".";
import { ToolError, throwIfAborted } from "./tool-errors";

const contextNotesSchema = type({
	"text?": type("string").describe(prompt.render(contextNotesTextDescription, { maxBytes: MAX_CONTEXT_NOTES_BYTES })),
});

const newContextSchema = type({});

interface ContextNotesToolDetails {
	entryId?: string;
	text: string;
	bytes?: number;
}

type ExperimentalContextSessionManager = NonNullable<ToolSession["sessionManager"]>;

/**
 * The branch entries {@link getContextNotes} decides on, reset markers and notebook revisions, matched on
 * metadata where the journal can, so the branch's other payloads are not read.
 */
function notebookEntries(manager: ExperimentalContextSessionManager): readonly SessionEntry[] {
	return manager.getBranchMatching
		? manager.getBranchMatching(
				metadata => metadata.type === "reset_boundary" || metadata.customType === CONTEXT_NOTES_ENTRY_TYPE,
			)
		: manager.getBranch();
}

function branchLeafId(manager: ExperimentalContextSessionManager): string | null | undefined {
	return manager.getLeafId ? manager.getLeafId() : manager.getBranch().at(-1)?.id;
}

function leafOnBranch(manager: ExperimentalContextSessionManager, leafId: string): boolean {
	return manager.getBranchMatching
		? manager.getBranchMatching(metadata => metadata.id === leafId).length > 0
		: manager.getBranch().some(entry => entry.id === leafId);
}

/** The session journal when experimental context management may use it, else why not. */
function resolveExperimentalContextSession(session: ToolSession): ExperimentalContextSessionManager | string {
	if (cfgCompactionExperimentalContextManagement.get(session.settings) !== true) {
		return "Experimental context management is disabled.";
	}
	if (session.isDisposed?.()) {
		return "Experimental context management is unavailable because this session is disposed.";
	}
	const manager = session.sessionManager;
	const ownerId = session.getSessionId?.();
	if (!manager || !ownerId || manager.getSessionId?.() !== ownerId) {
		return "Experimental context management is unavailable for this session.";
	}
	return manager;
}

/**
 * Resolves the live session journal only when experimental context management is enabled and owned
 * by this ToolSession; the identity check keeps advisor tools out of the parent agent's notebook and history.
 */
export function getExperimentalContextSession(session: ToolSession): ExperimentalContextSessionManager {
	const manager = resolveExperimentalContextSession(session);
	if (typeof manager === "string") throw new ToolError(manager);
	return manager;
}

/** Reads or replaces the current branch's durable experimental notebook. */
export class ContextNotesTool implements AgentTool<typeof contextNotesSchema, ContextNotesToolDetails> {
	readonly name = "context_notes";
	readonly approval = (args: unknown): ToolApprovalDecision =>
		args !== null && typeof args === "object" && Object.hasOwn(args, "text") ? "write" : "read";
	readonly label = "Context Notes";
	readonly description = contextNotesDescription;
	readonly parameters = contextNotesSchema;
	// Strict mode marks every property required, forcing `text: ""` (a clear) just to read.
	readonly strict = false;
	readonly loadMode = "essential" as const;
	readonly summary = "Read or replace persistent experimental context notes";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): ContextNotesTool | null {
		return typeof resolveExperimentalContextSession(session) === "string" ? null : new ContextNotesTool(session);
	}

	async execute(
		_id: string,
		params: typeof contextNotesSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ContextNotesToolDetails>> {
		const manager = getExperimentalContextSession(this.session);
		throwIfAborted(signal);
		if (params.text === undefined) {
			const notes = getContextNotes(notebookEntries(manager));
			return {
				content: [{ type: "text", text: notes?.text ?? "No context notes are stored for this session branch." }],
				details: notes ? { entryId: notes.entryId, text: notes.text } : { entryId: undefined, text: "" },
			};
		}

		if (typeof params.text !== "string") throw new ToolError("context_notes text must be a string.");
		const bytes = Buffer.byteLength(params.text, "utf8");
		if (bytes > MAX_CONTEXT_NOTES_BYTES) {
			throw new ToolError(
				`Context notes are ${bytes} bytes; the limit is ${MAX_CONTEXT_NOTES_BYTES} UTF-8 bytes. Shorten the notebook and use history://current/full to recover raw detail.`,
			);
		}

		const ownerId = this.session.getSessionId?.();
		const navigationRevision = manager.branchNavigationRevision;
		if (navigationRevision === undefined) {
			throw new ToolError("Saving experimental context notes requires a journal that tracks branch navigation.");
		}
		const leafId = branchLeafId(manager);
		await manager.ensureOnDisk();
		throwIfAborted(signal);
		// Re-resolving also rejects a disposed session or a journal that changed owner while saving.
		if (
			getExperimentalContextSession(this.session) !== manager ||
			this.session.getSessionId?.() !== ownerId ||
			manager.getSessionId?.() !== ownerId ||
			manager.branchNavigationRevision !== navigationRevision ||
			(leafId != null && !leafOnBranch(manager, leafId))
		) {
			throw new ToolError("Experimental context notes were not saved because the session branch changed.");
		}

		const data: ContextNotesEntry = { version: 1, text: params.text };
		const entryId = manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, data);
		await manager.flush();
		return {
			content: [{ type: "text", text: "Context notes saved." }],
			details: { entryId, text: params.text, bytes },
		};
	}
}

/** Requests a fresh context window; the owning lifecycle consumes this turn-local signal. */
export class NewContextTool implements AgentTool<typeof newContextSchema, { requested: true }> {
	readonly name = "new_context";
	readonly approval = "write" as const;
	readonly label = "New Context";
	readonly description = newContextDescription;
	readonly parameters = newContextSchema;
	readonly strict = true;
	readonly loadMode = "essential" as const;
	readonly summary = "Request a fresh context window";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): NewContextTool | null {
		return typeof resolveExperimentalContextSession(session) === "string" ? null : new NewContextTool(session);
	}

	async execute(_id: string, _params: unknown, signal?: AbortSignal): Promise<AgentToolResult<{ requested: true }>> {
		getExperimentalContextSession(this.session);
		throwIfAborted(signal);
		return {
			content: [{ type: "text", text: "New context window requested." }],
			details: { requested: true },
		};
	}
}
