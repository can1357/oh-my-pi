/**
 * ClientBridge — abstraction over capabilities provided by an external client
 * (e.g. ACP editor host) that the agent can route through instead of operating
 * directly on the local filesystem / spawning local subprocesses.
 *
 * When `undefined`, tools fall back to local IO. When populated (currently
 * only by `AcpAgent`), tools route requests through the client so it can
 * surface unsaved buffer state, show live command output in the IDE, or gate
 * destructive operations behind user permission prompts.
 */

export interface ClientBridgeCapabilities {
	/** Client implements `fs/read_text_file`. */
	readTextFile?: boolean;
	/** Client implements `fs/write_text_file`. */
	writeTextFile?: boolean;
	/** Client implements `session/request_permission`. */
	requestPermission?: boolean;
}

export interface ClientBridgePermissionToolCall {
	toolCallId: string;
	toolName?: string;
	title?: string;
	kind?: string;
	status?: "pending" | "in_progress" | "completed" | "failed";
	rawInput?: unknown;
	content?: unknown[];
	locations?: { path: string; line?: number }[];
}

export type ClientBridgePermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface ClientBridgePermissionOption {
	optionId: string;
	name: string;
	kind: ClientBridgePermissionOptionKind;
}

export type ClientBridgePermissionOutcome =
	| { outcome: "cancelled" }
	| { outcome: "selected"; optionId: string; kind?: ClientBridgePermissionOptionKind };

export interface ClientBridge {
	readonly capabilities: ClientBridgeCapabilities;
	/** ACP v1 clients cannot show server-initiated turns as busy after prompt response. */
	readonly deferAgentInitiatedTurns?: boolean;
	/** Whether this tool call start was delivered to the ACP client in the current turn. */
	isToolCallPublished?(
		toolCallId: string,
		toolName: string,
		customWireName?: string,
		emittedName?: string,
	): boolean | Promise<boolean>;
	/** Finish a permission-only tool call without exposing tool output. */
	finishPermissionToolCall?(toolCallId: string, status: "completed" | "failed"): Promise<void>;
	/**
	 * Whether the client's file calls reach the files omp sees. An editor that started omp on another
	 * machine (`ssh host omp acp`) serves its own disk, where the same path names a different file.
	 * Absent: they do.
	 */
	sharesFilesystem?(): Promise<boolean>;
	readTextFile?(params: { path: string; line?: number; limit?: number }): Promise<string>;
	writeTextFile?(params: { path: string; content: string }): Promise<void>;
	/**
	 * Writer for a tool call's raw output, shown live by the client. `undefined` when it cannot.
	 * The command itself always runs in omp: a client's own terminal lacks the embedded shell.
	 */
	openToolOutput?(toolCallId: string): ((chunk: string) => void) | undefined;
	requestPermission?(
		toolCall: ClientBridgePermissionToolCall,
		options: ClientBridgePermissionOption[],
		/**
		 * Aborts on a hard turn abort or when a user steer supersedes the dialog: the
		 * implementation cancels the pending client dialog and resolves cancelled. An
		 * already-aborted signal resolves cancelled without opening a dialog.
		 */
		signal?: AbortSignal,
	): Promise<ClientBridgePermissionOutcome>;
}
