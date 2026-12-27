import { type } from "@oh-my-pi/omptype";
import { TOOL_TIMEOUTS } from "../tools/tool-timeouts";
import type { LspIdentitySplit } from "./mux/protocol";
import type { WatchedFilesForwarder } from "./watched-files";

// =============================================================================
// Tool Schema
// =============================================================================

export const lspSchema = type({
	action:
		"'diagnostics' | 'definition' | 'references' | 'hover' | 'symbols' | 'rename' | 'rename_file' | 'code_actions' | 'type_definition' | 'implementation' | 'status' | 'reload' | 'capabilities' | 'request'",
	file: "string?",
	line: "number?",
	symbol: "string?",
	query: "string?",
	new_name: "string?",
	apply: "boolean?",
	"timeout?": type.number
		.atLeast(TOOL_TIMEOUTS.lsp.min)
		.atMost(TOOL_TIMEOUTS.lsp.max)
		.describe("Timeout in seconds; raises or lowers the default (range 5–300)."),
	payload: "string?",
});

// =============================================================================
// Core LSP Protocol Types
// =============================================================================

export interface Position {
	line: number;
	character: number;
}

export interface Range {
	start: Position;
	end: Position;
}

export interface Location {
	uri: string;
	range: Range;
}

export interface LocationLink {
	originSelectionRange?: Range;
	targetUri: string;
	targetRange: Range;
	targetSelectionRange: Range;
}

// =============================================================================
// Diagnostics
// =============================================================================

export type DiagnosticSeverity = 1 | 2 | 3 | 4; // error, warning, info, hint

export interface DiagnosticRelatedInformation {
	location: Location;
	message: string;
}

export interface Diagnostic {
	range: Range;
	severity?: DiagnosticSeverity;
	code?: string | number;
	codeDescription?: { href: string };
	source?: string;
	message: string;
	tags?: number[];
	relatedInformation?: DiagnosticRelatedInformation[];
	data?: unknown;
}

export interface PublishedDiagnostics {
	diagnostics: Diagnostic[];
	version: number | null;
}

export interface PublishDiagnosticsParams {
	uri: string;
	diagnostics: Diagnostic[];
	version?: number | null;
}

// =============================================================================
// Text Edits
// =============================================================================

export interface TextEdit {
	range: Range;
	newText: string;
	insertTextFormat?: 1 | 2;
}

export interface AnnotatedTextEdit extends TextEdit {
	annotationId?: string;
}

export interface TextDocumentIdentifier {
	uri: string;
}

export interface VersionedTextDocumentIdentifier extends TextDocumentIdentifier {
	version: number | null;
}

export interface OptionalVersionedTextDocumentIdentifier extends TextDocumentIdentifier {
	version?: number | null;
}

export interface TextDocumentEdit {
	textDocument: OptionalVersionedTextDocumentIdentifier;
	edits: (TextEdit | AnnotatedTextEdit)[];
}

// =============================================================================
// Resource Operations
// =============================================================================

export interface CreateFileOptions {
	overwrite?: boolean;
	ignoreIfExists?: boolean;
}

export interface CreateFile {
	kind: "create";
	uri: string;
	options?: CreateFileOptions;
}

export interface RenameFileOptions {
	overwrite?: boolean;
	ignoreIfExists?: boolean;
}

export interface RenameFile {
	kind: "rename";
	oldUri: string;
	newUri: string;
	options?: RenameFileOptions;
}

export interface DeleteFileOptions {
	recursive?: boolean;
	ignoreIfNotExists?: boolean;
}

export interface DeleteFile {
	kind: "delete";
	uri: string;
	options?: DeleteFileOptions;
}

export type DocumentChange = TextDocumentEdit | CreateFile | RenameFile | DeleteFile;

export interface WorkspaceEdit {
	changes?: Record<string, TextEdit[]>;
	documentChanges?: DocumentChange[];
	changeAnnotations?: Record<string, { label: string; needsConfirmation?: boolean; description?: string }>;
}

// =============================================================================
// Code Actions
// =============================================================================

export type CodeActionKind =
	| "quickfix"
	| "refactor"
	| "refactor.extract"
	| "refactor.inline"
	| "refactor.rewrite"
	| "source"
	| "source.organizeImports"
	| "source.fixAll"
	| string;

export interface Command {
	title: string;
	command: string;
	arguments?: unknown[];
}

export interface CodeAction {
	title: string;
	kind?: CodeActionKind;
	diagnostics?: Diagnostic[];
	isPreferred?: boolean;
	disabled?: { reason: string };
	edit?: WorkspaceEdit;
	command?: Command;
	data?: unknown;
}

export interface CodeActionContext {
	diagnostics: Diagnostic[];
	only?: CodeActionKind[];
	triggerKind?: 1 | 2; // Invoked = 1, Automatic = 2
}

// =============================================================================
// Symbols
// =============================================================================

export type SymbolKind =
	| 1 // File
	| 2 // Module
	| 3 // Namespace
	| 4 // Package
	| 5 // Class
	| 6 // Method
	| 7 // Property
	| 8 // Field
	| 9 // Constructor
	| 10 // Enum
	| 11 // Interface
	| 12 // Function
	| 13 // Variable
	| 14 // Constant
	| 15 // String
	| 16 // Number
	| 17 // Boolean
	| 18 // Array
	| 19 // Object
	| 20 // Key
	| 21 // Null
	| 22 // EnumMember
	| 23 // Struct
	| 24 // Event
	| 25 // Operator
	| 26; // TypeParameter

export interface DocumentSymbol {
	name: string;
	detail?: string;
	kind: SymbolKind;
	tags?: number[];
	deprecated?: boolean;
	range: Range;
	selectionRange: Range;
	children?: DocumentSymbol[];
}

export interface SymbolInformation {
	name: string;
	kind: SymbolKind;
	tags?: number[];
	deprecated?: boolean;
	location: Location;
	containerName?: string;
}

// =============================================================================
// Hover
// =============================================================================

export interface MarkupContent {
	kind: "plaintext" | "markdown";
	value: string;
}

export type MarkedString = string | { language: string; value: string };

export interface Hover {
	contents: MarkupContent | MarkedString | MarkedString[];
	range?: Range;
}

// =============================================================================
// Linter Client Interface
// =============================================================================

/**
 * Interface for linter/formatter clients.
 * Can be implemented using LSP protocol or CLI tools.
 */
export interface LinterClient {
	/** Format file content. Returns formatted content. An abort of `signal` ends the formatter and rejects. */
	format(filePath: string, content: string, signal?: AbortSignal): Promise<string>;

	/**
	 * Get diagnostics for a file. Content should already be written to disk. `budgetMs` is how long the caller waits
	 * for the result: a client that bounds its own runs must not end one sooner. A run the client ends at a bound of
	 * its own rejects, so that the caller does not read the file as clean. Resolves to null when the file is in no
	 * project this server lints, and the caller skips the server for that file.
	 */
	lint(filePath: string, signal?: AbortSignal, budgetMs?: number): Promise<Diagnostic[] | null>;

	/**
	 * Whether this client lints `filePath`: false when the file is in no project it lints, as {@link lint} resolving to
	 * null says. A client without it lints every file it is given.
	 */
	claims?(filePath: string): boolean;

	/** Dispose of any resources (e.g., LSP connection) */
	dispose?(): void;
}

/** Factory function to create a LinterClient */
export type LinterClientFactory = (config: ServerConfig, cwd: string) => LinterClient;

// =============================================================================
// Server Configuration
// =============================================================================

export interface ServerCapabilities {
	flycheck?: boolean;
	ssr?: boolean;
	expandMacro?: boolean;
	runnables?: boolean;
	relatedTests?: boolean;
}

export interface ServerConfig {
	command: string;
	args?: string[];
	fileTypes: string[];
	/** LSP language identifier sent in didOpen; inferred from the file path when omitted. */
	languageId?: string;
	rootMarkers: string[];
	initOptions?: Record<string, unknown>;
	settings?: Record<string, unknown>;
	disabled?: boolean;
	/** Per-server warmup timeout in milliseconds. Overrides the global WARMUP_TIMEOUT_MS for this server during startup. */
	warmupTimeoutMs?: number;
	/**
	 * Per-server overrides for rust-analyzer workspace-ready polling. When omitted, the module
	 * defaults are used. Primarily a tuning/test seam to bound the multi-second settle window.
	 */
	workspaceReadyTimings?: {
		timeoutMs?: number;
		pollMs?: number;
		settleMs?: number;
		statusRequestTimeoutMs?: number;
	};
	capabilities?: ServerCapabilities;
	/**
	 * Marks a dedicated linter/formatter server (e.g. Biome, efm-langserver, ruff).
	 * Ranked after other matching servers for single-server actions (definition, hover,
	 * references, …), so it serves them only when no non-linter server claims the file; such
	 * requests then fail with the server's own error if it does not implement the method.
	 * Preferred over type-checkers when selecting the `formatOnWrite` formatter, so a
	 * configured external formatter wins for file types a type-checker also claims.
	 */
	isLinter?: boolean;
	/**
	 * Advertise `workspace/didChangeWatchedFiles` dynamic registration, so the
	 * server hands file watching to omp instead of running its own watcher.
	 * On unless `false`.
	 */
	watchFiles?: boolean;
	/** Resolved absolute path to the command binary (set during config loading) */
	resolvedCommand?: string;
	/**
	 * Custom linter client factory. If provided, creates a custom client instead of using LSP.
	 * The client handles format/lint operations. Useful for tools with buggy LSP implementations.
	 */
	createClient?: LinterClientFactory;
}

// =============================================================================
// Transport
// =============================================================================

/** Minimal write sink for the server-bound byte stream (satisfied by `Bun.FileSink` and the mux link adapter). */
export interface LspWriteSink {
	write(data: string | Uint8Array): number | Promise<number>;
	flush(): number | void | Promise<number | void>;
}

/**
 * Byte transport carrying one LSP JSON-RPC link. Structurally satisfied by
 * `ptree.ChildProcess<"pipe">` (local server spawn) and by the daemon `lsp` unit
 * tunnel adapter in `client.ts` (daemon-shared server). `exited` may reject (ptree kill).
 */
export interface LspTransport {
	readonly stdin: LspWriteSink;
	readonly stdout: ReadableStream<Uint8Array>;
	readonly exited: Promise<number>;
	readonly exitCode: number | null;
	readonly pid?: number;
	/** Present and true on daemon-shared links; `lsp reload` uses it to request a shared-server restart. */
	readonly sharedMux?: boolean;
	/** Daemon-shared links only: why the daemon started a new identity next to a unit of the same command. */
	readonly identitySplit?: LspIdentitySplit;
	kill(): void;
	peekStderr(): string;
}

// =============================================================================
// Client State
// =============================================================================

export interface OpenFile {
	version: number;
	languageId: string;
	/**
	 * Hash of the document text last sent to the server, used to detect external
	 * disk edits. Absent means the last-synced text is unknown, so the next
	 * reconcile treats the document as dirty and resyncs from disk.
	 */
	syncedHash?: number | bigint;
	/**
	 * The disk text a reconcile last read: its stat stamp and text hash. While the stamp is
	 * unchanged and `hash` equals `syncedHash`, the server already holds the disk text.
	 */
	disk?: { stamp: string; hash: number | bigint };
	/** When an OMP operation last used this document; long-unused documents close before the next open. */
	lastUsedAt: number;
	/** When OMP last reopened this document (an idle close, or a diagnostics reopen); absent for a first open. */
	reopenedAt?: number;
}

export interface PendingRequest {
	resolve: (result: unknown) => void;
	reject: (error: Error) => void;
	method: string;
}

export interface LspServerCapabilities {
	renameProvider?: boolean | { prepareProvider?: boolean };
	codeActionProvider?: boolean | { resolveProvider?: boolean };
	hoverProvider?: boolean;
	definitionProvider?: boolean;
	referencesProvider?: boolean;
	documentSymbolProvider?: boolean;
	workspaceSymbolProvider?: boolean;
	diagnosticProvider?: boolean | Record<string, unknown>;
	workspace?: { workspaceFolders?: { supported?: boolean; changeNotifications?: boolean | string } };
	[key: string]: unknown;
}

/** Last busy and idle build-status notifications for a document, as client-wide sequence numbers. */
export interface DocumentBuildStatus {
	busySeq: number;
	idleSeq: number;
}

export interface LspClient {
	name: string;
	cwd: string;
	config: ServerConfig;
	proc: LspTransport;
	requestId: number;
	diagnostics: Map<string, PublishedDiagnostics>;
	/** Diagnostics delivered via `textDocument/publishDiagnostics` notifications. */
	publishedDiagnostics: Map<string, PublishedDiagnostics>;
	/** Diagnostics delivered via `textDocument/diagnostic` pull requests. */
	pulledDiagnostics: Map<string, PublishedDiagnostics>;
	diagnosticsVersion: number;
	/** Set once a publish echoes a document version, so a wait can identify the report for a reopen. */
	publishesDocumentVersions?: boolean;
	/**
	 * Build state per document from clangd's `textDocument/clangd.fileStatus`, present once the
	 * server sent one. Lets a diagnostics wait tell a finished rebuild from one still running.
	 */
	buildStatus?: Map<string, DocumentBuildStatus>;
	/** Orders build-status notifications across documents. */
	buildStatusSeq?: number;
	/** Dynamic capability registrations keyed by the server-provided registration ID. */
	dynamicCapabilityRegistrations?: Map<string, string>;
	/** Reports changes to the files the server registered to watch; absent on mux-shared servers, whose mux owns it. */
	watchedFiles?: WatchedFilesForwarder;
	openFiles: Map<string, OpenFile>;
	/**
	 * Documents OMP closed and will reopen (for idleness, or mid diagnostics reopen),
	 * with the last version the server saw. A reopen resumes past that version; absent
	 * until the client closes one.
	 */
	idleClosedFiles?: Map<string, number>;
	pendingRequests: Map<number | string, PendingRequest>;
	isReading: boolean;
	/** rust-analyzer only: the crate manifests present at initialize ({@link listCargoManifests}). */
	cargoManifests?: Promise<string | undefined>;
	/** Lifecycle state: "connecting" until initialize completes, then "ready"; "error" on init failure or reader death. */
	status: "connecting" | "ready" | "error";
	serverCapabilities?: LspServerCapabilities;
	lastActivity: number;
	/** Wall-clock time when this server process started; absent only on external test doubles. */
	startedAt?: number;
	/** Serializes outbound JSON-RPC writes to the server process. */
	writeQueue: Promise<void>;
	/** Open work-done progress tasks from the server (`$/progress` begun, not yet ended), by token. */
	activeProgressTokens: Map<string | number, LspWorkProgress>;
	/** Resolves when the server's initial project loading completes (or after timeout) */
	projectLoaded: Promise<void>;
	/** Call to signal that project loading has completed */
	resolveProjectLoaded: () => void;
}

/** A work-done progress task a server has begun and not yet ended (e.g. project import, indexing). */
export interface LspWorkProgress {
	title: string;
	message?: string;
	percentage?: number;
}

/** LSP `FileChangeType` values for workspace/didChangeWatchedFiles notifications. */
export enum FileChangeType {
	Created = 1,
	Changed = 2,
	Deleted = 3,
}

/** One entry of a workspace/didChangeWatchedFiles notification. */
export interface FileEvent {
	uri: string;
	type: FileChangeType;
}

// =============================================================================
// JSON-RPC Protocol Types
// =============================================================================

/** JSON-RPC request/response identifier accepted by LSP peers. */
export type LspJsonRpcId = number | string;

export interface LspJsonRpcRequest {
	jsonrpc: "2.0";
	id: LspJsonRpcId;
	method: string;
	params: unknown;
}

export interface LspJsonRpcResponse {
	jsonrpc: "2.0";
	id?: LspJsonRpcId;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
}

export interface LspJsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}
