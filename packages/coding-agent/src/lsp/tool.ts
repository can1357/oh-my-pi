import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
} from "@oh-my-pi/pi-agent-core";
import { isEnoent, isFsError, logger, prompt, ptree, untilAborted } from "@oh-my-pi/pi-utils";
import { earlierCalls, OBSERVED_BY } from "../tools/earlier-calls";
import { findRepoRoot } from "../capability/fs";
import lspDescription from "../prompts/tools/lsp.md" with { type: "text" };
import type { ToolSession } from "../tools";
import { truncateForPrompt } from "../tools/approval";
import { formatPathRelativeToCwd, resolveSyscallTarget, resolveToCwd } from "../tools/path-utils";
import { replaceTabs } from "../utils/text-width";
import { shortenPath } from "../utils/render-utils";
import { ToolAbortError, throwIfAborted } from "../tools/tool-errors";
import { ToolError } from "../tools/tool-errors";
import { clampTimeout, resolveLspTimeouts, TOOL_TIMEOUTS } from "../tools/tool-timeouts";
import {
	applyWorkspaceEditWithLsp,
	clearInitializationFailure,
	describeActiveProgress,
	ensureWorkspaceFolders,
	executeCommand,
	getActiveClients,
	getClientForFile,
	getOrCreateClient,
	isRustAnalyzerClient,
	lacksRustCrate,
	type LspServerStatus,
	openEditedDocuments,
	realPathOf,
	reconcileFileFromDisk,
	reconcileIdleChecker,
	reconcileOpenFilesFromDisk,
	rebuildFile,
	refreshFile,
	reopenFile,
	sendNotification,
	sendRequest,
	shutdownStaleClients,
	supportsDocumentDiagnostics,
	supportsMethod,
	unservedCheckout,
	waitForProjectLoaded,
	workspaceDocumentPath,
} from "./client";
import { getLinterClient } from "./clients";
import { locationsNotMentioning, missingOccurrencesNote } from "./completeness";
import { describeMissingServers, getConfig, getServersForFile, refreshConfig, resolvedServerConfigs } from "./config";
import {
	formatLocationWithContext,
	hasRustWorkspaceAncestor,
	isOnlyQueriedDeclaration,
	MAX_GLOB_DIAGNOSTIC_TARGETS,
	normalizeLocationResult,
	PROJECT_INDEXED_ACTIONS,
	REFERENCE_CONTEXT_LIMIT,
	REFERENCES_RETRY_COUNT,
	REFERENCES_RETRY_DELAY_MS,
	SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	WORKSPACE_SYMBOL_LIMIT,
	waitForDiagnostics,
	waitForRebuiltDiagnostics,
} from "./diagnostics";
import {
	applyEditsThenRename,
	flattenWorkspaceTextEdits,
	type RenameReferenceEdit,
	rangesOverlap,
	sortAndValidateTextEdits,
} from "./edits";
import { detectLspmux } from "./lspmux";
import {
	getLspServerForFile,
	getLspServers,
	getLspServersForFile,
	isMethodNotFoundError,
	isProjectAwareLspServer,
	LSP_READONLY_ACTIONS,
	reloadServer,
} from "./servers";
import {
	type CodeAction,
	type CodeActionContext,
	type Command,
	type Diagnostic,
	type DocumentSymbol,
	type Hover,
	type Location,
	type LocationLink,
	type LspClient,
	lspSchema,
	type ServerConfig,
	type SymbolInformation,
	type TextEdit,
	type WorkspaceEdit,
} from "./types";
import type { LspIdentitySplit } from "./mux/protocol";
import { type LspParams, type LspToolDetails } from "../tools/details/lsp";
import {
	applyCodeAction,
	codeActionDiagnostics,
	dedupeWorkspaceSymbols,
	extractHoverText,
	filterWorkspaceSymbols,
	findSymbolInFile,
	formatCodeAction,
	formatDiagnostic,
	formatDiagnosticsSummary,
	formatDocumentSymbol,
	formatLocation,
	formatMatchingDocumentSymbols,
	formatSymbolInformation,
	formatWorkspaceEdit,
	mergeCodeActions,
	parseSymbolSpec,
	readLineBounds,
	resolveDiagnosticTargets,
	resolveSymbolColumn,
	symbolKindToIcon,
	uniqueSortedDiagnostics,
} from "./utils";
import { formatGroupedDiagnosticMessages } from "../tools/output-meta-format";
import { fileToUri, uriToFile } from "./uri";
import { runWorkspaceDiagnostics } from "./workspace-diagnostics";

import { cfgToolsMaxTimeout } from "../tools/settings";
import { cfgLspRequestTimeout, cfgOperatorLspSources, cfgOperatorLspWorkspaceDiagnostics } from "./settings";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { type Theme } from "@oh-my-pi/pi-tui/theme/contract";

const MAX_RENAME_PAIRS = 1000;
/** Minimum remaining call budget kept for `textDocument/codeAction` after an optional diagnostics wait. */
const CODE_ACTION_REQUEST_RESERVE_MS = 1_000;

function isStaleDiagnosticsVersion(version: number | null | undefined, expectedVersion: number | undefined): boolean {
	return version !== undefined && version !== null && expectedVersion !== undefined && version < expectedVersion;
}

interface FileRenamePair {
	oldUri: string;
	newUri: string;
}

/**
 * Enumerate the {oldUri, newUri} pairs needed for an LSP willRenameFiles/didRenameFiles request.
 * For files this is a single pair. For directories this walks every regular file underneath
 * and produces a parallel pair anchored at the new directory root.
 */
async function enumerateRenamePairs(
	rename: { source: string; dest: string },
	resolved: { source: string; dest: string },
	directory: boolean,
	cwd: string,
): Promise<{ pairs: FileRenamePair[]; workspaceProbes: string[]; exceeded: boolean }> {
	// URIs use the spelling open documents use (`workspaceDocumentPath` of the path as
	// supplied), so `openFiles` lookups and the server's documents match. The final entry
	// is never followed.
	const [documentSource, documentDest] = await Promise.all(
		[rename.source, rename.dest].map(async filePath =>
			path.join(await workspaceDocumentPath(cwd, path.dirname(filePath)), path.basename(filePath)),
		),
	);
	const { source, dest } = resolved;
	// Resolved files for workspace-folder discovery, one per directory.
	const probes = new Map<string, string>();
	const probe = (filePath: string) => {
		if (!probes.has(path.dirname(filePath))) probes.set(path.dirname(filePath), filePath);
	};
	const pairs: FileRenamePair[] = [];
	const add = (rel: string) => {
		probe(path.join(source, rel));
		probe(path.join(dest, rel));
		pairs.push({
			oldUri: fileToUri(path.join(documentSource, rel)),
			newUri: fileToUri(path.join(documentDest, rel)),
		});
	};
	if (!directory) {
		add("");
		return { pairs, workspaceProbes: [...probes.values()], exceeded: false };
	}
	const entries = await fs.promises.readdir(source, { recursive: true, withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile()) continue;
		if (pairs.length >= MAX_RENAME_PAIRS) {
			return { pairs, workspaceProbes: [...probes.values()], exceeded: true };
		}
		const parent = entry.parentPath ?? source;
		add(path.relative(source, path.join(parent, entry.name)));
	}
	return { pairs, workspaceProbes: [...probes.values()], exceeded: false };
}

function formatRenameStatPath(filePath: string, cwd: string): string {
	const relative = formatPathRelativeToCwd(filePath, cwd);
	// formatPathRelativeToCwd normalizes Windows separators. Shorten the
	// original native path first when it stayed absolute so home matching uses
	// the same separator form as os.homedir().
	return replaceTabs(path.isAbsolute(relative) ? shortenPath(filePath) : relative);
}

/** Filesystem error detail safe for model/TUI output: never echo raw paths. */
function formatRenameStatError(error: unknown): string {
	if (!isFsError(error)) return "unknown filesystem error";
	const syscall = error.syscall ? ` during ${replaceTabs(error.syscall)}` : "";
	return `${replaceTabs(error.code)}${syscall}`;
}

/**
 * `shared server split from sha256:afc2…: initializationOptions.tsserver.maxTsServerMemory`:
 * the identity inputs that kept this daemon-shared server from joining one of the same command.
 */
function describeIdentitySplit(split: LspIdentitySplit): string {
	const fieldsWithKeys = new Set(split.keys.map(key => key.slice(0, key.indexOf("."))));
	const inputs = [...split.fields.filter(field => !fieldsWithKeys.has(field)), ...split.keys];
	const from = split.differsFrom.length > 15 ? `${split.differsFrom.slice(0, 15)}…` : split.differsFrom;
	return `shared server split from ${from}: ${inputs.join(", ")}`;
}

/**
 * LSP tool for language server protocol operations.
 */
/** Status glyph for result text. */
function statusSymbol(kind: "success" | "warning" | "error"): string {
	return currentTheme().symbols.symbol(`status.${kind}`);
}

/** The server capability and request method each single-server action needs. */
const ACTION_PROVIDERS: Readonly<Record<string, { capability: string; method: string }>> = {
	definition: { capability: "definitionProvider", method: "textDocument/definition" },
	type_definition: { capability: "typeDefinitionProvider", method: "textDocument/typeDefinition" },
	implementation: { capability: "implementationProvider", method: "textDocument/implementation" },
	references: { capability: "referencesProvider", method: "textDocument/references" },
	hover: { capability: "hoverProvider", method: "textDocument/hover" },
	code_actions: { capability: "codeActionProvider", method: "textDocument/codeAction" },
	symbols: { capability: "documentSymbolProvider", method: "textDocument/documentSymbol" },
	rename: { capability: "renameProvider", method: "textDocument/rename" },
};

/** Whether a started client can serve `provider`; a client with no initialize result is assumed to. */
function clientServes(client: LspClient, provider: { capability: string; method: string } | undefined): boolean {
	if (!provider || client.serverCapabilities === undefined) return true;
	return supportsMethod(client, provider.capability, provider.method);
}

interface SelectedClient {
	name: string;
	config: ServerConfig;
	client: LspClient;
	/** Why each better-ranked candidate was passed over. */
	skipped: string[];
	/** Those of `skipped` that failed to start, so whether they serve the action is unknown. */
	failed: string[];
}

/**
 * Pick the first server for the file that advertises the action, starting each
 * candidate in rank order. A lint-only server (e.g. ruff) ranked first for a
 * file would otherwise get definition/references and answer "-32601 Unknown
 * request". When none advertises it, the first that started still gets the
 * request (servers may implement methods they do not advertise). A sole
 * candidate's startup error propagates; with several, each failure becomes a
 * note, and an `unsupported` answer when none started.
 */
async function selectClientForAction(
	candidates: Array<[string, ServerConfig]>,
	action: string,
	cwd: string,
	filePath: string,
	signal: AbortSignal | undefined,
): Promise<SelectedClient | { unsupported: string[] }> {
	const provider = ACTION_PROVIDERS[action];
	const notes: string[] = [];
	const failed: string[] = [];
	let fallback: Omit<SelectedClient, "skipped" | "failed"> | undefined;
	for (const [name, config] of candidates) {
		let client: LspClient;
		try {
			client = await getClientForFile(config, cwd, filePath, signal);
		} catch (err) {
			if (candidates.length === 1 || err instanceof ToolAbortError || signal?.aborted) throw err;
			const note = `${name}: failed to start (${err instanceof Error ? err.message : String(err)})`;
			notes.push(note);
			failed.push(note);
			continue;
		}
		if (clientServes(client, provider)) return { name, config, client, skipped: notes, failed };
		fallback ??= { name, config, client };
		notes.push(`${name}: does not implement ${provider!.method}`);
	}
	return fallback ? { ...fallback, skipped: notes, failed } : { unsupported: notes };
}

/**
 * A note listing returned locations whose line does not mention the queried
 * symbol, with clangd's usual cause when it applies; empty when all do.
 */
async function offTargetNote(
	locations: readonly Location[],
	symbolName: string | undefined,
	serverName: string,
	cwd: string,
): Promise<string> {
	if (!symbolName) return "";
	const misses = await locationsNotMentioning(locations, symbolName);
	if (misses.length === 0) return "";
	const examples = misses
		.slice(0, 3)
		.map(location => formatLocation(location, cwd))
		.join(", ");
	const hasCompileDb = ["compile_commands.json", path.join("build", "compile_commands.json")].some(file =>
		fs.existsSync(path.join(cwd, file)),
	);
	const clangdHint =
		serverName === "clangd" && !hasCompileDb
			? "; clangd has no compile_commands.json and is parsing with fallback flags"
			: "";
	return `\n⚠ ${misses.length} location(s) do not mention ${symbolName} (${examples})${clangdHint}`;
}

type CheckoutAnswer = Location[] | WorkspaceEdit | (CodeAction | Command)[];

function* answerFileUris(answer: CheckoutAnswer): Iterable<string> {
	if (Array.isArray(answer)) {
		for (const item of answer) {
			if ("uri" in item) yield item.uri;
			else if ("edit" in item && item.edit) yield* answerFileUris(item.edit);
		}
		return;
	}
	if (answer.changes) {
		for (const uri in answer.changes) {
			if (answer.changes[uri].length > 0) yield uri;
		}
	}
	if (answer.documentChanges) {
		for (const change of answer.documentChanges) {
			if ("textDocument" in change && change.edits.length > 0) yield change.textDocument.uri;
		}
	}
}

/** Opening one document is not evidence of indexing the checkout; answering from another file is. */
async function answerShowsCheckout(answer: CheckoutAnswer, targetFile: string, checkout: string): Promise<boolean> {
	const queriedFile = await realPathOf(targetFile);
	const seen = new Set([targetFile, queriedFile]);
	for (const uri of answerFileUris(answer)) {
		const file = uriToFile(uri);
		if (!path.isAbsolute(file) || seen.has(file)) continue;
		seen.add(file);
		const resolved = await realPathOf(file);
		if (resolved !== queriedFile && (await findRepoRoot(path.dirname(resolved))) === checkout) return true;
	}
	return false;
}

const RUSTUP_PROXY_PROBE_MS = 5_000;

/**
 * A rustup proxy (`$CARGO_HOME/bin/rust-analyzer`) resolves on PATH even when the
 * active toolchain lacks the component, and then exits at startup. Run it once
 * and return its error, or undefined when it works or is not a rustup proxy.
 */
async function probeRustupProxy(command: string, signal: AbortSignal | undefined): Promise<string | undefined> {
	const cargoBin = path.join(process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo"), "bin");
	if (path.dirname(command) !== cargoBin) return undefined;
	const timeout = AbortSignal.timeout(RUSTUP_PROXY_PROBE_MS);
	try {
		const result = await ptree.exec([command, "--version"], {
			stderr: "full",
			allowNonZero: true,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (result.ok) return undefined;
		return (
			(result.stderr || result.stdout).trim().split("\n").slice(0, 2).join(" ") || `exit code ${result.exitCode}`
		);
	} catch {
		return undefined;
	}
}

export class LspTool implements AgentTool<typeof lspSchema, LspToolDetails, Theme> {
	readonly name = "lsp";
	readonly approval = (args: unknown): ToolApprovalDecision => {
		const rawAction = (args as Partial<LspParams>).action;
		const action = typeof rawAction === "string" ? rawAction.toLowerCase() : "";
		return LSP_READONLY_ACTIONS.has(action) ? "read" : "write";
	};
	readonly formatApprovalDetails = (args: unknown): string[] => {
		const params = args as Partial<LspParams>;
		const lines = [`Action: ${typeof params.action === "string" ? params.action : "(missing)"}`];
		if (typeof params.file === "string" && params.file.length > 0) {
			lines.push(`File: ${truncateForPrompt(params.file)}`);
		}
		return lines;
	};
	readonly label = "LSP";
	readonly loadMode = "discoverable";
	readonly summary = "Query LSP (language server) for diagnostics, hover info, and references";
	readonly parameters = lspSchema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	get description(): string {
		const maxTimeout = cfgToolsMaxTimeout.get(this.session.settings);
		const defaults = resolveLspTimeouts(undefined, cfgLspRequestTimeout.get(this.session.settings), maxTimeout);
		return prompt.render(lspDescription, {
			defaultTimeoutSec: defaults.call,
			defaultWaitSec: defaults.wait,
			maxTimeoutSec: clampTimeout("lsp", TOOL_TIMEOUTS.lsp.max, maxTimeout),
		});
	}

	static createIf(session: ToolSession): LspTool | null {
		return session.enableLsp === false ? null : new LspTool(session);
	}

	async execute(
		_toolCallId: string,
		params: LspParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<LspToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<LspToolDetails>> {
		// Diagnostics, hovers and renames see the files as the batch's earlier calls left them.
		const earlier = earlierCalls(context, signal, OBSERVED_BY.read);
		if (earlier) await earlier;
		const result = await this.#run(params, signal);
		if (result.details?.success === false) result.isError = true;
		return result;
	}

	async #run(params: LspParams, signal?: AbortSignal): Promise<AgentToolResult<LspToolDetails>> {
		const { action, file, line, symbol, query, new_name, apply, timeout } = params;
		if (this.session.lspReadOnly && !LSP_READONLY_ACTIONS.has(action)) {
			throw new ToolError(`LSP action ${action} is disabled in this read-only session`);
		}
		const budget = resolveLspTimeouts(
			timeout,
			cfgLspRequestTimeout.get(this.session.settings),
			cfgToolsMaxTimeout.get(this.session.settings),
		);
		const timeoutSec = budget.call;
		const waitMs = budget.wait * 1000;
		const callDeadline = Date.now() + timeoutSec * 1000;
		const timeoutSignal = AbortSignal.timeout(timeoutSec * 1000);
		const callerSignal = signal;
		signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
		throwIfAborted(signal);
		/**
		 * Rethrow an abort; return for any other error. A caller cancel stays a
		 * ToolAbortError, while the call's own deadline becomes a ToolError naming the
		 * budget and server instead of an opaque "Operation aborted".
		 */
		const rethrowAbort = (err: unknown, serverName?: string): void => {
			if (!(err instanceof ToolAbortError) && !signal?.aborted) return;
			if (timeoutSignal.aborted && !callerSignal?.aborted) {
				if (err instanceof ToolError) throw err;
				const server = serverName ? ` on ${serverName}` : "";
				throw new ToolError(
					`LSP ${action} timed out after ${timeoutSec}s${server}. The server may still be indexing; try again or pass timeout=<larger>.`,
				);
			}
			throw new ToolAbortError();
		};

		const sourcePolicy = cfgOperatorLspSources.get(this.session.settings);
		const config =
			action === "reload"
				? refreshConfig(this.session.cwd, sourcePolicy)
				: getConfig(this.session.cwd, sourcePolicy);

		// Status action doesn't need a file
		if (action === "status") {
			const configuredNames = Object.keys(config.servers);
			const lspmuxState = await detectLspmux();
			const lspmuxStatus = lspmuxState.available
				? lspmuxState.running
					? "lspmux: active (multiplexing enabled)"
					: "lspmux: installed but server not running"
				: "";

			// `Object.keys(config.servers)` reflects what is *configured & resolvable
			// on PATH* — it does NOT prove the server actually starts. A wrapper
			// binary that exits immediately (e.g. rustup without the rust-analyzer
			// component) still appears here. Distinguish "configured" from
			// "started" (have a live in-process client) so callers cannot mistake
			// presence-on-PATH for a working server.
			const startedClients = getActiveClients();
			const startedByConfigName = new Map<string, LspServerStatus>();
			// getActiveClients() reports `name = client.config.command` (the
			// unresolved binary name from defaults.json), so match against
			// `serverConfig.command`, not the resolved path.
			for (const [name, serverConfig] of Object.entries(config.servers)) {
				const matched = startedClients.find(c => c.name === serverConfig.command);
				if (matched) startedByConfigName.set(name, matched);
			}

			const lines: string[] = [];
			if (configuredNames.length === 0) {
				lines.push("No language servers configured for this project");
			} else {
				const labelled = await Promise.all(
					configuredNames.map(async name => {
						const started = startedByConfigName.get(name);
						if (started) {
							const state =
								started.status === "ready" && started.progress
									? `indexing: ${started.progress}`
									: started.status;
							const split = started.identitySplit ? `; ${describeIdentitySplit(started.identitySplit)}` : "";
							return `${name} (${state}${split})`;
						}
						const serverConfig = config.servers[name]!;
						const command = serverConfig.resolvedCommand ?? serverConfig.command;
						const proxyError = await probeRustupProxy(command, signal);
						return proxyError ? `${name} (unusable: ${proxyError})` : `${name} (configured, not started)`;
					}),
				);
				lines.push(`Language servers: ${labelled.join(", ")}`);
				lines.push(
					"  note: 'configured, not started' means the binary resolves on PATH but no request has spawned it yet; 'ready' means a client process is live for this cwd; 'indexing' means it is live but still importing or indexing the project, so its diagnostics may be missing.",
				);
			}
			if (lspmuxStatus) lines.push(lspmuxStatus);

			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { action, success: true, request: params },
			};
		}

		// Diagnostics can be batch or single-file - queries all applicable servers
		if (action === "diagnostics") {
			if (file === "*") {
				if (!cfgOperatorLspWorkspaceDiagnostics.get(this.session.settings)) {
					return {
						content: [
							{
								type: "text",
								text: 'Workspace diagnostics are disabled (lsp.workspaceDiagnostics). Pass a file path or glob instead of "*".',
							},
						],
						details: { action, success: false, request: params },
					};
				}
				// `*` => run workspace diagnostics across all configured servers
				const result = await runWorkspaceDiagnostics(this.session.cwd, signal).catch(err => {
					rethrowAbort(err);
					throw err;
				});
				return {
					content: [
						{
							type: "text",
							text: `Workspace diagnostics (${result.projectType.description}):\n${result.output}`,
						},
					],
					details: { action, success: true, request: params },
				};
			}

			if (!file) {
				return {
					content: [
						{
							type: "text",
							text: "Error: file parameter required. Use `*` for workspace-wide diagnostics or a path/glob for specific files.",
						},
					],
					details: { action, success: false, request: params },
				};
			}

			let truncatedGlobTargets = false;
			const resolvedTargets = await resolveDiagnosticTargets(file, this.session.cwd, MAX_GLOB_DIAGNOSTIC_TARGETS);
			const targets = resolvedTargets.matches;
			truncatedGlobTargets = resolvedTargets.truncated;

			if (targets.length === 0) {
				return {
					content: [{ type: "text", text: `No files matched pattern: ${file}` }],
					details: { action, success: true, request: params },
				};
			}

			const detailed = targets.length > 1 || truncatedGlobTargets;
			const results: string[] = [];
			const allServerNames = new Set<string>();
			let totalServerAttempts = 0;
			let totalServerFailures = 0;
			let targetsWithoutServer = 0;
			if (truncatedGlobTargets) {
				results.push(
					`${statusSymbol("warning")} Pattern matched more than ${MAX_GLOB_DIAGNOSTIC_TARGETS} files; showing first ${MAX_GLOB_DIAGNOSTIC_TARGETS}. Narrow the glob or use workspace diagnostics.`,
				);
			}

			for (const [index, target] of targets.entries()) {
				if (detailed && timeoutSignal.aborted && !callerSignal?.aborted) {
					results.push(
						`${statusSymbol("warning")} Deadline reached; unverified: ${targets.slice(index).join(", ")}`,
					);
					break;
				}
				throwIfAborted(signal);
				const resolved = resolveToCwd(target, this.session.cwd);
				const servers = getServersForFile(config, resolved);
				if (servers.length === 0) {
					targetsWithoutServer++;
					results.push(`${statusSymbol("error")} ${target}: ${describeMissingServers(config, resolved)}`);
					continue;
				}

				const documentPath = await workspaceDocumentPath(this.session.cwd, resolved);
				const uri = fileToUri(documentPath);
				const relPath = formatPathRelativeToCwd(resolved, this.session.cwd);
				const allDiagnostics: Diagnostic[] = [];
				const failedServers: string[] = [];
				const reportedServers: string[] = [];
				let succeededServers = 0;
				// Servers with no fresh report within the wait: the file is unverified, not clean.
				const unreportedServers: string[] = [];
				// Servers still importing/indexing the project when they answered, with their progress.
				const indexingServers = new Map<string, string>();

				// Query all applicable servers for this file
				for (const [index, [serverName, serverConfig]] of servers.entries()) {
					allServerNames.add(serverName);
					totalServerAttempts++;
					try {
						throwIfAborted(signal);
						if (serverConfig.createClient) {
							const linterClient = getLinterClient(serverName, serverConfig, this.session.cwd);
							const diagnostics = await linterClient.lint(documentPath, signal);
							allDiagnostics.push(...diagnostics);
							succeededServers++;
							reportedServers.push(serverName);
							continue;
						}
						const client = await getClientForFile(serverConfig, this.session.cwd, resolved, signal);
						// Sync open dependencies, then make the server compute the target's
						// diagnostics against current disk state. A report cached from an earlier
						// call cannot be trusted: a dependency OMP never opened may have changed.
						await reconcileOpenFilesFromDisk(client, signal, uri);
						const minVersion = client.diagnosticsVersion;
						// Set when clangd was asked to rebuild: its report is final only once its
						// build status settles.
						let rebuildStatusSeq: number | undefined;
						if (supportsDocumentDiagnostics(client)) {
							await reconcileFileFromDisk(client, documentPath, signal);
						} else if (client.buildStatus) {
							// clangd with build status: rebuild the main file in place, keeping the
							// headers it can reuse, rather than paying a full rebuild on reopen.
							const sinceSeq = client.buildStatusSeq ?? 0;
							if (await rebuildFile(client, documentPath, signal)) rebuildStatusSeq = sinceSeq;
						} else if (client.publishesDocumentVersions) {
							// A push server need not republish unchanged text (clangd does not), but
							// it does on open, and the echoed version identifies that report at once.
							await reopenFile(client, documentPath, signal);
						} else {
							// Without echoed versions a reopen's report cannot be told apart from the
							// empty one its close may publish; resend the text instead.
							await refreshFile(client, documentPath, signal);
						}
						const expectedDocumentVersion = client.openFiles.get(uri)?.version;
						// Project-aware servers (Roslyn, tsserver, …) compute pull diagnostics
						// on demand; their first response routinely overruns the 3s single-file
						// budget, which would otherwise surface as a false "OK". An explicit
						// diagnostics request can afford to wait: `lsp.requestTimeout`, or the
						// call's `timeout`, bounded by the tool timeout.
						const waitCapMs = isProjectAwareLspServer(serverConfig) ? waitMs : SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS;
						const timeoutMs = Math.min(waitCapMs, timeoutSec * 1000);
						const diagnostics =
							rebuildStatusSeq !== undefined && expectedDocumentVersion !== undefined
								? await waitForRebuiltDiagnostics(client, uri, {
										version: expectedDocumentVersion,
										sinceSeq: rebuildStatusSeq,
										timeoutMs,
										signal,
									})
								: await waitForDiagnostics(client, uri, {
										timeoutMs,
										signal,
										minVersion,
										expectedDocumentVersion,
										// Decided per pull, not above: a server can register pulls after this call began.
										afterProjectLoad: isProjectAwareLspServer(serverConfig),
									});
						if (diagnostics === undefined) {
							unreportedServers.push(serverName);
							continue;
						}
						// A server mid-import has not analyzed the file yet: an empty report is
						// unverified, not clean, and a non-empty one may be incomplete.
						const progress = describeActiveProgress(client);
						if (progress !== undefined) {
							indexingServers.set(serverName, progress);
							if (diagnostics.length === 0) {
								unreportedServers.push(serverName);
								continue;
							}
						}
						allDiagnostics.push(...diagnostics);
						succeededServers++;
						reportedServers.push(serverName);
					} catch (err) {
						if (detailed && timeoutSignal.aborted && !callerSignal?.aborted) {
							unreportedServers.push(...servers.slice(index).map(([name]) => name));
							break;
						}
						rethrowAbort(err, serverName);
						// Server failed; record it so a total failure is not reported as clean.
						failedServers.push(serverName);
						totalServerFailures++;
						logger.debug("LSP diagnostics server failed", {
							server: serverName,
							file: relPath,
							error: err instanceof Error ? err.message : String(err),
						});
					}
				}

				const uniqueDiagnostics = uniqueSortedDiagnostics(allDiagnostics);

				const notes: string[] = [];
				const silentServers = unreportedServers.filter(name => !indexingServers.has(name));
				if (silentServers.length > 0) {
					const hint = "retry once it finishes analyzing";
					notes.push(
						`${statusSymbol("warning")} ${relPath}: no diagnostics report yet from ${silentServers.join(", ")}; ${hint}`,
					);
				}
				for (const [name, progress] of indexingServers) {
					const effect = unreportedServers.includes(name)
						? "diagnostics not available yet"
						: "diagnostics may be incomplete";
					notes.push(
						`${statusSymbol("warning")} ${relPath}: ${name} is still indexing (${progress}); ${effect}, retry once it finishes`,
					);
				}
				if (failedServers.length > 0 && (succeededServers > 0 || unreportedServers.length > 0)) {
					notes.push(`${statusSymbol("warning")} ${relPath}: some servers failed (${failedServers.join(", ")})`);
				}
				const lines: string[] = [];
				if (succeededServers === 0 && unreportedServers.length === 0) {
					lines.push(
						`${statusSymbol("error")} ${relPath}: all language servers failed (${failedServers.join(", ")})`,
					);
				} else if (uniqueDiagnostics.length > 0) {
					const summary = formatDiagnosticsSummary(uniqueDiagnostics);
					lines.push(detailed ? `${statusSymbol("error")} ${relPath}: ${summary}` : `${summary}:`);
					lines.push(formatGroupedDiagnosticMessages(uniqueDiagnostics.map(d => formatDiagnostic(d, relPath))));
				} else if (succeededServers > 0 && unreportedServers.length > 0) {
					// Clean so far, but not verified until the pending servers report.
					const partial = `no issues from ${reportedServers.join(", ")}`;
					lines.push(detailed ? `${statusSymbol("warning")} ${relPath}: ${partial}` : partial);
				} else if (succeededServers > 0) {
					lines.push(detailed ? `${statusSymbol("success")} ${relPath}: no issues` : "OK");
				}
				lines.push(...notes);

				if (!detailed) {
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						// Unverified is not failed: success unless every server errored.
						details: {
							action,
							serverName: Array.from(allServerNames).join(", "),
							success: succeededServers > 0 || unreportedServers.length > 0,
						},
					};
				}
				results.push(...lines);
			}

			const allServersFailed = totalServerAttempts > 0 && totalServerFailures === totalServerAttempts;
			// No attempts alone is not a failure: the deadline can expire before the first target.
			const nothingToCheckWith = targetsWithoutServer === targets.length;
			return {
				content: [{ type: "text", text: results.join("\n") }],
				details: {
					action,
					serverName: Array.from(allServerNames).join(", "),
					success: !allServersFailed && !nothingToCheckWith,
				},
			};
		}

		if (action === "rename_file") {
			if (!file || !new_name) {
				return {
					content: [
						{
							type: "text",
							text: "Error: rename_file requires both `file` (source path) and `new_name` (destination path)",
						},
					],
					details: { action, success: false, request: params },
				};
			}

			const source = resolveToCwd(file, this.session.cwd);
			// A bare name renames in place: it stays next to the source.
			const dest = /[\\/]/.test(new_name)
				? resolveToCwd(new_name, this.session.cwd)
				: path.join(path.dirname(source), new_name);

			if (source === dest) {
				return {
					content: [{ type: "text", text: "Error: source and destination paths are identical" }],
					details: { action, success: false, request: params },
				};
			}

			let sourceStat: fs.Stats;
			try {
				sourceStat = await fs.promises.lstat(source);
			} catch (err) {
				// Only ENOENT means "missing". Reporting EACCES/ELOOP/EIO as a
				// missing path sends the caller hunting the wrong problem — and
				// silently invites them to recreate a file that is already there.
				const relSource = formatRenameStatPath(source, this.session.cwd);
				return {
					content: [
						{
							type: "text",
							text: isEnoent(err)
								? `Error: source path does not exist: ${relSource}`
								: `Error: cannot read source path ${relSource}: ${formatRenameStatError(err)}`,
						},
					],
					details: { action, success: false, request: params },
				};
			}

			try {
				await fs.promises.lstat(dest);
				return {
					content: [
						{
							type: "text",
							text: `Error: destination already exists: ${formatRenameStatPath(dest, this.session.cwd)}`,
						},
					],
					details: { action, success: false, request: params },
				};
			} catch (err) {
				// ENOENT is the success case: the destination is free. Any other
				// failure means we never established that, so renaming onto it
				// could clobber a file we simply could not see.
				if (!isEnoent(err)) {
					return {
						content: [
							{
								type: "text",
								text: `Error: cannot read destination path ${formatRenameStatPath(dest, this.session.cwd)}: ${formatRenameStatError(err)}`,
							},
						],
						details: { action, success: false, request: params },
					};
				}
			}

			// Rename follows ancestors, but moves the final directory entry, even a dangling symlink.
			const [renameSource, renameDest] = await Promise.all([
				resolveSyscallTarget(source, false),
				resolveSyscallTarget(dest, false),
			]);
			if (renameSource === null || renameDest === null) {
				throw new ToolError("Cannot resolve the parent directory of the rename source or destination");
			}
			const enumerated = await enumerateRenamePairs(
				{ source, dest },
				{ source: renameSource, dest: renameDest },
				sourceStat.isDirectory(),
				this.session.cwd,
			);
			if (enumerated.exceeded) {
				return {
					content: [
						{
							type: "text",
							text: `Error: directory contains more than ${MAX_RENAME_PAIRS} files; rename in smaller batches to keep LSP edits accurate`,
						},
					],
					details: { action, success: false, request: params },
				};
			}
			const { pairs, workspaceProbes } = enumerated;
			if (pairs.length === 0) {
				return {
					content: [{ type: "text", text: "Error: no files to rename" }],
					details: { action, success: false, request: params },
				};
			}

			const lspParams = { files: pairs };
			// Filter to servers whose fileTypes match either the source or any
			// destination path. Asking every configured server about a .md/.sql/.txt
			// rename used to stack up willRenameFiles requests against irrelevant
			// language servers and hit the wall-clock timeout. A server only has
			// something useful to say about a rename if it understands one of the
			// affected file extensions.
			const allLspServers = getLspServers(config);
			const relevantNames = new Set<string>();
			const collectRelevant = (filePath: string) => {
				for (const [name] of getLspServersForFile(config, filePath)) {
					relevantNames.add(name);
				}
			};
			collectRelevant(source);
			collectRelevant(dest);
			for (const pair of pairs) {
				collectRelevant(uriToFile(pair.oldUri));
				collectRelevant(uriToFile(pair.newUri));
			}
			const servers = allLspServers.filter(([name]) => relevantNames.has(name));
			const respondingServers = new Set<string>();
			const perServerEdits: Array<{ serverName: string; edit: WorkspaceEdit }> = [];
			const serverNotes: string[] = [];
			// Servers that support workspace/willRenameFiles (i.e. did not reply
			// method-not-found) but failed the request. Their semantic edits are
			// owed but missing, so on apply the rename MUST NOT mutate the workspace
			// — moving the path without those edits leaves dangling references
			// (issue #8380).
			const hardFailures: string[] = [];
			// Relevant servers that do not implement workspace/willRenameFiles: they rewrite no imports.
			const nonRenamingServers: string[] = [];

			for (const [serverName, serverConfig] of servers) {
				throwIfAborted(signal);
				let client: LspClient;
				// A server that never received the rename's checkouts answers without them.
				let folderError: unknown;
				try {
					client = await getOrCreateClient(serverConfig, this.session.cwd, undefined, signal);
					// Per renamed file, both sides, not per directory: a rename can span checkouts.
					// One file per directory is enough, and one notification adds them all.
					try {
						await ensureWorkspaceFolders(client, workspaceProbes, signal, { canonical: true });
					} catch (err) {
						if (err instanceof ToolAbortError || signal?.aborted) throw err;
						folderError = err;
					}
					if (isProjectAwareLspServer(serverConfig)) {
						await waitForProjectLoaded(client, signal);
					}
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					// Could not reach the server at all; note it but don't block —
					// this is not a willRenameFiles failure.
					const msg = err instanceof Error ? err.message : String(err);
					serverNotes.push(`  ${serverName}: ${msg}`);
					continue;
				}
				try {
					// Edits are computed against the server's documents: sync any changed on disk first.
					await reconcileOpenFilesFromDisk(client, signal, undefined, "throw");
					const result = (await sendRequest(
						client,
						"workspace/willRenameFiles",
						lspParams,
						signal,
					)) as WorkspaceEdit | null;
					respondingServers.add(serverName);
					if (folderError !== undefined) {
						// Its edits leave out the checkout it never loaded; method-not-found
						// (below) means it has no rename edits to miss.
						const msg = folderError instanceof Error ? folderError.message : String(folderError);
						serverNotes.push(`  ${serverName}: could not add the rename's checkout to its workspace: ${msg}`);
						hardFailures.push(serverName);
					} else if (result && (result.changes || result.documentChanges)) {
						perServerEdits.push({ serverName, edit: result });
					}
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					// method-not-found means the server doesn't implement the request.
					// Any other error is a genuine failure from a server that supports
					// willRenameFiles.
					if (isMethodNotFoundError(err)) {
						nonRenamingServers.push(serverName);
					} else {
						const msg = err instanceof Error ? err.message : String(err);
						serverNotes.push(`  ${serverName}: ${msg}`);
						hardFailures.push(serverName);
					}
				}
			}

			const sourceLabel = formatPathRelativeToCwd(source, this.session.cwd);
			const destLabel = formatPathRelativeToCwd(dest, this.session.cwd);
			const fileCountLabel = sourceStat.isDirectory()
				? `${pairs.length} file${pairs.length !== 1 ? "s" : ""} under ${sourceLabel}`
				: sourceLabel;

			// Nothing will update imports when no relevant server implements willRenameFiles.
			const importsNote =
				respondingServers.size === 0
					? `imports NOT rewritten: ${
							nonRenamingServers.length > 0
								? `${nonRenamingServers.join(", ")} ${nonRenamingServers.length === 1 ? "does" : "do"} not implement workspace/willRenameFiles`
								: "no language server handles these files"
						}`
					: undefined;

			const shouldApply = apply !== false;
			if (!shouldApply) {
				const lines: string[] = [];
				lines.push(`Rename preview: ${fileCountLabel} → ${destLabel}${importsNote ? `; ${importsNote}` : ""}`);
				if (perServerEdits.length === 0) {
					lines.push("  No LSP edits would be applied");
				} else {
					for (const { serverName, edit } of perServerEdits) {
						const edits = formatWorkspaceEdit(edit, this.session.cwd);
						if (edits.length === 0) continue;
						lines.push(`  ${serverName}:`);
						for (const e of edits) {
							lines.push(`    ${e}`);
						}
					}
				}
				if (serverNotes.length > 0) {
					lines.push("  Server notes:");
					lines.push(...serverNotes);
				}
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						action,
						serverName: Array.from(respondingServers).join(", "),
						success: true,
						request: params,
					},
				};
			}

			// A relevant server that supports willRenameFiles failed. Applying
			// partial edits and moving the path would leave references dangling,
			// so abort before any mutation and surface the failure (issue #8380).
			if (hardFailures.length > 0) {
				const lines: string[] = [
					`Error: aborted rename; workspace/willRenameFiles failed on ${hardFailures.join(", ")}, so semantic references would not be updated. No files were moved.`,
				];
				lines.push("  Server notes:");
				lines.push(...serverNotes);
				return {
					content: [{ type: "text", text: lines.join("\n") }],
					details: {
						action,
						serverName: Array.from(respondingServers).join(", "),
						success: false,
						request: params,
					},
				};
			}

			const summary: string[] = [];

			// Coalesce per-URI edits across servers before applying. Each server
			// computed positions against the pre-edit file content, so applying
			// server A then re-reading for server B yields stale positions and
			// produces malformed imports. Group all text edits by URI, prefer the
			// project-primary (project-aware) server on overlap, and apply once
			// per URI from a single snapshot.
			const serverConfigByName = new Map(servers);
			interface AcceptedBucket {
				primaryServer: string;
				edits: TextEdit[];
				discarded: number;
				conflictServers: Set<string>;
			}
			const acceptedByUri = new Map<string, AcceptedBucket>();
			for (const { serverName, edit } of perServerEdits) {
				const cfg = serverConfigByName.get(serverName);
				const incomingPrimary = cfg ? isProjectAwareLspServer(cfg) : false;
				const flat = flattenWorkspaceTextEdits(edit);
				for (const [uri, edits] of flat) {
					const existing = acceptedByUri.get(uri);
					if (!existing) {
						acceptedByUri.set(uri, {
							primaryServer: serverName,
							edits: [...edits],
							discarded: 0,
							conflictServers: new Set(),
						});
						continue;
					}
					const existingCfg = serverConfigByName.get(existing.primaryServer);
					const existingIsPrimary = existingCfg ? isProjectAwareLspServer(existingCfg) : false;
					if (incomingPrimary && !existingIsPrimary) {
						// Promote incoming to primary; keep existing edits that don't overlap.
						const keptOld: TextEdit[] = [];
						let discardedOld = 0;
						for (const oe of existing.edits) {
							if (edits.some(ne => rangesOverlap(ne.range, oe.range))) discardedOld++;
							else keptOld.push(oe);
						}
						if (discardedOld > 0) existing.conflictServers.add(existing.primaryServer);
						existing.discarded += discardedOld;
						existing.primaryServer = serverName;
						existing.edits = [...edits, ...keptOld];
					} else {
						// Existing wins; discard incoming edits that overlap any accepted edit.
						let discardedNew = 0;
						for (const ne of edits) {
							if (existing.edits.some(ae => rangesOverlap(ae.range, ne.range))) {
								discardedNew++;
							} else {
								existing.edits.push(ne);
							}
						}
						if (discardedNew > 0) {
							existing.conflictServers.add(serverName);
							existing.discarded += discardedNew;
						}
					}
				}
			}

			// Validate every accepted bucket (overlap + snippet-format rejection)
			// before writing any file, so a snippet edit in a later URI cannot
			// leave earlier files half-applied.
			for (const bucket of acceptedByUri.values()) {
				sortAndValidateTextEdits(bucket.edits);
			}

			const referenceEdits: RenameReferenceEdit[] = [];
			for (const [uri, bucket] of acceptedByUri) {
				const filePath = uriToFile(uri);
				referenceEdits.push({ filePath, edits: bucket.edits });
				const rel = formatPathRelativeToCwd(filePath, this.session.cwd);
				summary.push(`  ${bucket.primaryServer}: applied ${bucket.edits.length} edit(s) to ${rel}`);
				if (bucket.discarded > 0) {
					const others = Array.from(bucket.conflictServers).join(", ");
					summary.push(
						`    note: discarded ${bucket.discarded} overlapping edit(s) from ${others} (kept ${bucket.primaryServer})`,
					);
					logger.warn(
						`lsp rename_file: discarded ${bucket.discarded} overlapping edit(s) from ${others} on ${rel}; kept ${bucket.primaryServer}`,
					);
				}
			}

			// Apply the reference edits and move as one unit: a failed move rolls
			// the reference edits back so the source, destination, and every
			// reference file are left unchanged.
			await applyEditsThenRename(referenceEdits, renameSource, renameDest, this.session.recordFileChange);
			summary.push(`  Renamed ${sourceLabel} → ${destLabel}`);

			for (const [serverName, serverConfig] of servers) {
				try {
					const client = await getOrCreateClient(serverConfig, this.session.cwd, undefined, signal);
					for (const { oldUri } of pairs) {
						if (client.openFiles.has(oldUri)) {
							await sendNotification(client, "textDocument/didClose", { textDocument: { uri: oldUri } }, signal);
							client.openFiles.delete(oldUri);
						}
					}
					await sendNotification(client, "workspace/didRenameFiles", lspParams, signal);
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					const msg = err instanceof Error ? err.message : String(err);
					serverNotes.push(`  ${serverName}: ${msg}`);
				}
			}

			if (serverNotes.length > 0) {
				summary.push("  Server notes:");
				summary.push(...serverNotes);
			}

			const header = `Renamed ${fileCountLabel} → ${destLabel}${importsNote ? `; ${importsNote}` : ""}`;
			return {
				content: [{ type: "text", text: `${header}\n${summary.join("\n")}` }],
				details: {
					action,
					serverName: Array.from(respondingServers).join(", "),
					success: true,
					request: params,
				},
			};
		}

		if (action === "capabilities") {
			let serverList: Array<[string, ServerConfig]>;
			if (file && file !== "*") {
				const resolved = resolveToCwd(file, this.session.cwd);
				serverList = getLspServersForFile(config, resolved);
				if (serverList.length === 0) {
					return {
						content: [{ type: "text", text: "No language server found for this file" }],
						details: { action, success: false, request: params },
					};
				}
			} else {
				serverList = getLspServers(config);
			}

			if (serverList.length === 0) {
				return {
					content: [{ type: "text", text: "No language servers configured" }],
					details: { action, success: false, request: params },
				};
			}

			const sections: string[] = [];
			const respondingServers = new Set<string>();
			for (const [serverName, serverConfig] of serverList) {
				throwIfAborted(signal);
				try {
					const client = await getOrCreateClient(serverConfig, this.session.cwd, undefined, signal);
					respondingServers.add(serverName);
					const caps = client.serverCapabilities ?? {};
					sections.push(`${serverName}:`);
					sections.push(`  capabilities: ${JSON.stringify(caps, null, 2).split("\n").join("\n  ")}`);
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					const msg = err instanceof Error ? err.message : String(err);
					sections.push(`${serverName}: failed to start (${msg})`);
				}
			}

			return {
				content: [{ type: "text", text: sections.join("\n") }],
				details: {
					action,
					serverName: Array.from(respondingServers).join(", "),
					success: respondingServers.size > 0,
					request: params,
				},
			};
		}

		if (action === "request") {
			const method = query?.trim();
			if (!method) {
				return {
					content: [
						{
							type: "text",
							text: "Error: action=request requires `query` to specify the LSP method name (e.g., 'rust-analyzer/expandMacro')",
						},
					],
					details: { action, success: false, request: params },
				};
			}

			let chosenServer: [string, ServerConfig] | null = null;
			let resolvedTarget: string | null = null;
			if (file && file !== "*") {
				resolvedTarget = resolveToCwd(file, this.session.cwd);
				chosenServer = getLspServerForFile(config, resolvedTarget);
				if (!chosenServer) {
					return {
						content: [{ type: "text", text: "No language server found for this file" }],
						details: { action, success: false, request: params },
					};
				}
			} else {
				const all = getLspServers(config);
				if (all.length === 0) {
					return {
						content: [{ type: "text", text: "No language servers configured" }],
						details: { action, success: false, request: params },
					};
				}
				chosenServer = all[0];
			}

			const [chosenName, chosenConfig] = chosenServer;
			const documentPath = resolvedTarget ? await workspaceDocumentPath(this.session.cwd, resolvedTarget) : null;
			let requestParams: unknown;
			if (params.payload !== undefined) {
				try {
					requestParams = JSON.parse(params.payload);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					return {
						content: [{ type: "text", text: `Error: invalid JSON in payload: ${msg}` }],
						details: { action, serverName: chosenName, success: false, request: params },
					};
				}
			} else if (documentPath) {
				const uri = fileToUri(documentPath);
				if (line !== undefined) {
					const character = await resolveSymbolColumn(documentPath, line, symbol);
					requestParams = { textDocument: { uri }, position: { line: line - 1, character } };
				} else {
					requestParams = { textDocument: { uri } };
				}
			} else {
				requestParams = {};
			}

			try {
				const client = resolvedTarget
					? await getClientForFile(chosenConfig, this.session.cwd, resolvedTarget, signal)
					: await getOrCreateClient(chosenConfig, this.session.cwd, undefined, signal);
				if (documentPath) {
					await reconcileFileFromDisk(client, documentPath, signal);
				}
				const result =
					method === "workspace/executeCommand"
						? await executeCommand(client, requestParams, {
								signal,
								recordFileChange: this.session.recordFileChange,
							})
						: await sendRequest(client, method, requestParams, signal);
				const formatted =
					result === null || result === undefined
						? "null"
						: typeof result === "string"
							? result
							: JSON.stringify(result, null, 2);
				return {
					content: [{ type: "text", text: `${chosenName} ← ${method}:\n${formatted}` }],
					details: { action, serverName: chosenName, success: true, request: params },
				};
			} catch (err) {
				if (err instanceof ToolAbortError || signal?.aborted) {
					throw new ToolAbortError();
				}
				const msg = err instanceof Error ? err.message : String(err);
				// Echo a (truncated) preview of the params we sent so the caller can
				// tell parse / shape errors (e.g. nested args dropped, missing field)
				// apart from genuine server errors without spinning up another debug call.
				const previewRaw = JSON.stringify(requestParams ?? null);
				const preview = previewRaw.length > 400 ? `${previewRaw.slice(0, 397)}...` : previewRaw;
				return {
					content: [
						{ type: "text", text: `LSP error from ${chosenName} on ${method}: ${msg}\n  params: ${preview}` },
					],
					details: { action, serverName: chosenName, success: false, request: params },
				};
			}
		}

		// `*` means workspace scope for symbols/reload; other actions need a concrete file.
		const isWorkspace = file === "*";
		const requiresFile = !file && action !== "reload";

		if (requiresFile) {
			return {
				content: [
					{
						type: "text",
						text: "Error: file parameter required. Use `*` for workspace scope where supported.",
					},
				],
				details: { action, success: false },
			};
		}

		const resolvedFile = file && !isWorkspace ? resolveToCwd(file, this.session.cwd) : null;
		if (action === "symbols" && (isWorkspace || !resolvedFile)) {
			const normalizedQuery = query?.trim();
			if (!normalizedQuery) {
				return {
					content: [{ type: "text", text: "Error: query parameter required for workspace symbol search" }],
					details: { action, success: false, request: params },
				};
			}
			const servers = getLspServers(config);
			if (servers.length === 0) {
				return {
					content: [{ type: "text", text: "No language server found for this action" }],
					details: { action, success: false, request: params },
				};
			}
			const aggregatedSymbols: SymbolInformation[] = [];
			const respondingServers = new Set<string>();
			const serverFailures: string[] = [];
			const workspaceSymbolProvider = { capability: "workspaceSymbolProvider", method: "workspace/symbol" };
			const nonProviders: string[] = [];
			for (const [workspaceServerName, workspaceServerConfig] of servers) {
				throwIfAborted(signal);
				try {
					const workspaceClient = await getOrCreateClient(
						workspaceServerConfig,
						this.session.cwd,
						undefined,
						signal,
					);
					if (!clientServes(workspaceClient, workspaceSymbolProvider)) {
						nonProviders.push(workspaceServerName);
						continue;
					}
					// Results point into every open document, so sync those edited outside OMP first.
					await reconcileOpenFilesFromDisk(workspaceClient, signal, undefined, "close");
					const workspaceResult = (await sendRequest(
						workspaceClient,
						"workspace/symbol",
						{ query: normalizedQuery },
						signal,
					)) as SymbolInformation[] | null;
					respondingServers.add(workspaceServerName);
					if (workspaceResult && workspaceResult.length > 0) {
						aggregatedSymbols.push(...filterWorkspaceSymbols(workspaceResult, normalizedQuery));
					}
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					const message = replaceTabs(err instanceof Error ? err.message : String(err));
					serverFailures.push(`  ${workspaceServerName}: ${message}`);
				}
			}
			const serverFailureSection =
				serverFailures.length > 0 ? `\nServer failures:\n${serverFailures.join("\n")}` : "";
			if (respondingServers.size === 0) {
				const reason =
					serverFailures.length === 0
						? `no configured language server implements workspace/symbol (${nonProviders.join(", ")})`
						: "all language servers failed";
				return {
					content: [
						{
							type: "text",
							text: `Workspace symbol search failed: ${reason}${serverFailureSection}`,
						},
					],
					details: { action, serverName: "", success: false, request: params },
				};
			}
			const dedupedSymbols = dedupeWorkspaceSymbols(aggregatedSymbols);
			if (dedupedSymbols.length === 0) {
				return {
					content: [
						{
							type: "text",
							text: `No symbols matching "${normalizedQuery}"${serverFailureSection}`,
						},
					],
					details: {
						action,
						serverName: Array.from(respondingServers).join(", "),
						success: true,
						request: params,
					},
				};
			}
			const limitedSymbols = dedupedSymbols.slice(0, WORKSPACE_SYMBOL_LIMIT);
			const lines = limitedSymbols.map(s => formatSymbolInformation(s, this.session.cwd));
			const truncationLine =
				dedupedSymbols.length > WORKSPACE_SYMBOL_LIMIT
					? `\n[…${dedupedSymbols.length - WORKSPACE_SYMBOL_LIMIT} symbols elided…]`
					: "";
			return {
				content: [
					{
						type: "text",
						text:
							"Found " +
							dedupedSymbols.length +
							' symbol(s) matching "' +
							normalizedQuery +
							'":\n' +
							lines.map(line => `  ${line}`).join("\n") +
							truncationLine +
							serverFailureSection,
					},
				],
				details: {
					action,
					serverName: Array.from(respondingServers).join(", "),
					success: true,
					request: params,
				},
			};
		}

		// File routing can discover a project absent from the workspace config.
		// Resolve it before deciding which client identities are stale.
		const candidates = resolvedFile ? getLspServersForFile(config, resolvedFile) : [];
		let stopped: string[] | undefined;
		if (action === "reload") {
			reconcileIdleChecker();
			stopped = await shutdownStaleClients(this.session.cwd, resolvedServerConfigs(config), signal);
		}
		if (stopped && !resolvedFile) {
			const servers = getLspServers(config);
			if (servers.length === 0 && stopped.length === 0) {
				return {
					content: [{ type: "text", text: "No language server found for this action" }],
					details: { action, success: false, request: params },
				};
			}
			const outputs: string[] = [];
			// With no server left in the config, stopping the old ones was the whole reload.
			let reloaded = servers.length === 0;
			if (stopped.length > 0) {
				outputs.push(`Stopped ${stopped.length} server(s) with superseded configuration: ${stopped.join(", ")}`);
			}
			for (const [workspaceServerName, workspaceServerConfig] of servers) {
				throwIfAborted(signal);
				clearInitializationFailure(workspaceServerConfig, this.session.cwd);
				try {
					const workspaceClient = await getOrCreateClient(
						workspaceServerConfig,
						this.session.cwd,
						undefined,
						signal,
					);
					outputs.push(await reloadServer(workspaceClient, workspaceServerName, signal));
					reloaded = true;
				} catch (err) {
					if (err instanceof ToolAbortError || signal?.aborted) {
						throw err;
					}
					const errorMessage = err instanceof Error ? err.message : String(err);
					outputs.push(`Failed to reload ${workspaceServerName}: ${errorMessage}`);
				}
			}
			return {
				content: [{ type: "text", text: outputs.join("\n") }],
				details: {
					action,
					serverName: servers.map(([name]) => name).join(", "),
					success: reloaded,
					request: params,
				},
			};
		}

		if (candidates.length === 0) {
			return {
				content: [
					{
						type: "text",
						text: resolvedFile
							? describeMissingServers(config, resolvedFile)
							: "No language server found for this action",
					},
				],
				details: { action, success: false },
			};
		}

		let [serverName, serverConfig] = candidates[0]!;
		// Candidates passed over for not advertising the action; reported if the one used lacks it too.
		let unsupportedNotes: string[] = [];

		if (action === "reload") clearInitializationFailure(serverConfig, this.session.cwd);

		try {
			const selected = await selectClientForAction(candidates, action, this.session.cwd, resolvedFile!, signal);
			if ("unsupported" in selected) {
				const ext = path.extname(resolvedFile!) || path.basename(resolvedFile!);
				const notes = selected.unsupported.map(note => `  ${note}`).join("\n");
				return {
					content: [
						{ type: "text", text: `No configured language server for ${ext} supports ${action}:\n${notes}` },
					],
					details: {
						action,
						serverName: candidates.map(([name]) => name).join(", "),
						success: false,
						request: params,
					},
				};
			}
			[serverName, serverConfig] = [selected.name, selected.config];
			let { client } = selected;
			unsupportedNotes = selected.skipped;
			const targetFile = resolvedFile ? await workspaceDocumentPath(client.cwd, resolvedFile) : null;
			const isRustAnalyzerServer = isRustAnalyzerClient(client) || serverName === "rust-analyzer";
			const isProjectIndexed = PROJECT_INDEXED_ACTIONS.has(action);
			const isCrossFile = isProjectIndexed || action === "code_actions";
			const needsProjectIndex = targetFile !== null && isProjectIndexed && isProjectAwareLspServer(serverConfig);
			const rustWorkspaceWait =
				needsProjectIndex && isRustAnalyzerServer && targetFile !== null && hasRustWorkspaceAncestor(targetFile);

			let reconciledFromDisk = false;
			if (targetFile) {
				reconciledFromDisk = await reconcileFileFromDisk(client, targetFile, signal);
			}
			if (rustWorkspaceWait) {
				await waitForProjectLoaded(client, signal);
			}

			// For project-aware servers, references/rename/definition without a `symbol`
			// silently falls back to the first non-whitespace column on the line, which
			// frequently points at the wrong identifier (decorator, keyword, parameter)
			// and the server returns plausible-looking but unrelated results. Require
			// `symbol` explicitly so callers cannot accidentally trigger that fallback.
			if (
				targetFile &&
				line !== undefined &&
				!symbol &&
				(action === "references" || action === "rename" || action === "definition") &&
				isProjectAwareLspServer(serverConfig)
			) {
				throw new ToolError(
					`symbol is required for project-aware ${action}; pass symbol=<name>, optionally symbol#N for repeated occurrences`,
				);
			}
			const uri = targetFile ? fileToUri(targetFile) : "";
			// A symbol without a line names its first (or #Nth) occurrence in the file.
			const usesPosition = action !== "symbols" && action !== "reload";
			const located =
				usesPosition && targetFile && line === undefined && symbol
					? await findSymbolInFile(targetFile, symbol)
					: undefined;
			const resolvedLine = located?.line ?? line ?? 1;
			const lineBounds =
				action === "code_actions" && line !== undefined && !symbol && targetFile
					? await readLineBounds(targetFile, resolvedLine)
					: undefined;
			const resolvedCharacter =
				located?.character ??
				lineBounds?.start ??
				(targetFile ? await resolveSymbolColumn(targetFile, resolvedLine, symbol) : 0);
			const position = { line: resolvedLine - 1, character: resolvedCharacter };
			const symbolName = symbol ? parseSymbolSpec(symbol).symbol : undefined;

			let output: string;
			let answer: CheckoutAnswer | undefined;
			// Set on bare empty-lookup outcomes (no definition/references/…): the
			// result carries no information once consumed, so compaction may elide
			// it. Clean diagnostics runs are NOT useless — they are verification
			// evidence.
			let useless = false;
			// A symbol lookup found nothing, whether or not a note explains it.
			let emptyLookup = false;
			// Cleared when a requested code action was not applied.
			let success = true;
			// Servers a code action query got no answer from, each with its reason.
			let unanswered: string[] = [];

			if (needsProjectIndex && !isRustAnalyzerServer) {
				await waitForProjectLoaded(client, signal);
			}

			// Answers that span files are computed from every open document, and one
			// edited outside OMP still holds its stale overlay: references and
			// definitions then point at old lines, and a rename or code action
			// writes its edits onto them. Sync them all after the waits, right
			// before the request. An action that writes edits fails on an open file
			// it cannot read; a read-only query closes that file and goes on.
			if (isCrossFile) {
				const writesEdits = action === "rename" || (action === "code_actions" && apply === true);
				await reconcileOpenFilesFromDisk(client, signal, undefined, writesEdits ? "throw" : "close");
			}

			switch (action) {
				// =====================================================================
				// Standard LSP Operations
				// =====================================================================

				case "definition": {
					const result = (await sendRequest(
						client,
						"textDocument/definition",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Location | Location[] | LocationLink | LocationLink[] | null;

					const locations = normalizeLocationResult(result);

					if (locations.length === 0) {
						output = "No definition found";
						useless = emptyLookup = true;
					} else {
						answer = locations;
						const lines = await Promise.all(
							locations.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						output = `Found ${locations.length} definition(s):\n${lines.join("\n")}`;
						output += await offTargetNote(locations, symbolName, serverName, this.session.cwd);
					}
					break;
				}

				case "type_definition": {
					const result = (await sendRequest(
						client,
						"textDocument/typeDefinition",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Location | Location[] | LocationLink | LocationLink[] | null;

					const locations = normalizeLocationResult(result);

					if (locations.length === 0) {
						output = "No type definition found";
						useless = emptyLookup = true;
					} else {
						answer = locations;
						const lines = await Promise.all(
							locations.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						output = `Found ${locations.length} type definition(s):\n${lines.join("\n")}`;
					}
					break;
				}

				case "implementation": {
					const result = (await sendRequest(
						client,
						"textDocument/implementation",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Location | Location[] | LocationLink | LocationLink[] | null;

					const locations = normalizeLocationResult(result);

					if (locations.length === 0) {
						output = "No implementation found";
						useless = emptyLookup = true;
					} else {
						answer = locations;
						const lines = await Promise.all(
							locations.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						output = `Found ${locations.length} implementation(s):\n${lines.join("\n")}`;
					}
					break;
				}
				case "references": {
					let result: Location[] | null = null;
					for (let attempt = 0; attempt <= REFERENCES_RETRY_COUNT; attempt++) {
						result = (await sendRequest(
							client,
							"textDocument/references",
							{
								textDocument: { uri },
								position,
								context: { includeDeclaration: true },
							},
							signal,
						)) as Location[] | null;

						const locations = result ?? [];
						if (!isProjectAwareLspServer(serverConfig) || attempt === REFERENCES_RETRY_COUNT) {
							break;
						}
						if (locations.length > 0 && !isOnlyQueriedDeclaration(locations, uri, position)) {
							break;
						}

						await waitForProjectLoaded(client, signal);
						throwIfAborted(signal);
						await untilAborted(signal, () => Bun.sleep(REFERENCES_RETRY_DELAY_MS));
					}

					if (!result || result.length === 0) {
						output = "No references found";
						emptyLookup = true;
						const missing = symbolName
							? await missingOccurrencesNote(symbolName, client, targetFile!, [], this.session.cwd, signal)
							: undefined;
						if (missing) output += `\n${missing}`;
						else useless = true;
					} else {
						answer = result;
						const contextualReferences = result.slice(0, REFERENCE_CONTEXT_LIMIT);
						const plainReferences = result.slice(REFERENCE_CONTEXT_LIMIT);
						const contextualLines = await Promise.all(
							contextualReferences.map(location => formatLocationWithContext(location, this.session.cwd)),
						);
						const plainLines = plainReferences.map(location => `  ${formatLocation(location, this.session.cwd)}`);
						const lines = plainLines.length
							? [
									...contextualLines,
									`  ... ${plainLines.length} additional reference(s) shown without context`,
									...plainLines,
								]
							: contextualLines;
						output = `Found ${result.length} reference(s):\n${lines.join("\n")}`;
						output += await offTargetNote(result, symbolName, serverName, this.session.cwd);
						const missing = symbolName
							? await missingOccurrencesNote(symbolName, client, targetFile!, result, this.session.cwd, signal)
							: undefined;
						if (missing) output += `\n${missing}`;
					}
					break;
				}

				case "hover": {
					const result = (await sendRequest(
						client,
						"textDocument/hover",
						{
							textDocument: { uri },
							position,
						},
						signal,
					)) as Hover | null;

					if (!result?.contents) {
						output = "No hover information";
					} else {
						output = extractHoverText(result.contents);
					}
					break;
				}

				case "code_actions": {
					// Diagnostics come from every server of the file, a fix only from the server that reported it (Ruff
					// beside ty, ESLint beside tsserver). So each one is asked, and applies what it offered.
					const others = candidates.slice(candidates.findIndex(([name]) => name === serverName) + 1);
					// With several servers, one that hangs leaves time to use what the others offer.
					const expired = AbortSignal.timeout(
						Math.max(0, callDeadline - Date.now() - CODE_ACTION_REQUEST_RESERVE_MS),
					);
					const limit = others.length > 0 ? AbortSignal.any([signal, expired]) : signal;
					const ask = async (
						serverName: string,
						serverConfig: ServerConfig,
						client: LspClient,
						uri: string,
						reconciledFromDisk: boolean,
					) => {
						const openVersion = client.openFiles.get(uri)?.version;
						const cachedDiagnostics = client.diagnostics.get(uri);
						const hasStaleVersion = isStaleDiagnosticsVersion(cachedDiagnostics?.version, openVersion);
						const missingDiagnostics =
							cachedDiagnostics === undefined &&
							(supportsDocumentDiagnostics(client) || client.publishedDiagnostics.has(uri));
						let diagnostics = hasStaleVersion ? [] : (cachedDiagnostics?.diagnostics ?? []);
						// A reconcile, refresh (such as after apply=true), or reopen drops cached
						// diagnostics and pushes a didChange (or reopens a document closed for
						// idleness); the server re-publishes (or a pull answers) asynchronously,
						// so reading the map now hands quick-fix providers an empty
						// context.diagnostics. Wait when reconciled, when cached diagnostics are
						// older than the open document version, or when missing on a pull server
						// or a URI that has previously published diagnostics.
						// Non-diagnostic actions (refactors, source actions) still return if the
						// wait cannot complete, so leave part of the call deadline for codeAction.
						if (reconciledFromDisk || hasStaleVersion || missingDiagnostics) {
							const remainingCallMs = callDeadline - Date.now();
							const diagnosticsWaitMs = Math.min(
								isProjectAwareLspServer(serverConfig) ? waitMs : SINGLE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
								remainingCallMs - CODE_ACTION_REQUEST_RESERVE_MS,
								Math.floor(remainingCallMs / 2),
							);
							if (diagnosticsWaitMs > 0) {
								try {
									const reported = await waitForDiagnostics(client, uri, {
										timeoutMs: diagnosticsWaitMs,
										signal: limit,
										expectedDocumentVersion: client.openFiles.get(uri)?.version,
									});
									// No fresh report: the cached one belongs to an older document version.
									diagnostics = reported ?? [];
								} catch (err) {
									if (err instanceof ToolAbortError || limit.aborted) throw err;
									const fallback = client.diagnostics.get(uri);
									diagnostics = isStaleDiagnosticsVersion(
										fallback?.version,
										client.openFiles.get(uri)?.version,
									)
										? []
										: (fallback?.diagnostics ?? []);
								}
							}
						}
						const contextDiagnostics = codeActionDiagnostics(
							diagnostics,
							line === undefined && !symbol ? undefined : symbol ? position : { line: position.line },
						);
						const requestRange =
							lineBounds !== undefined
								? {
										start: { line: position.line, character: lineBounds.start },
										end: { line: position.line, character: lineBounds.end },
									}
								: { start: position, end: position };
						const requestActions = async (only: string[] | undefined) => {
							const context: CodeActionContext = { diagnostics: contextDiagnostics, only, triggerKind: 1 };
							return (await sendRequest(
								client,
								"textDocument/codeAction",
								{
									textDocument: { uri },
									range: requestRange,
									context,
								},
								limit,
							)) as (CodeAction | Command)[] | null;
						};
						// Servers like typescript-language-server return source actions (organize
						// imports, fix all) only when `context.only` asks for them, as VS Code does.
						// The unfiltered set backs both listing and apply (by title or index), so it
						// also requests `source` kinds; a kind query narrows listing to that kind.
						const actions =
							!apply && query
								? ((await requestActions([query])) ?? [])
								: mergeCodeActions(
										...(await Promise.all([requestActions(undefined), requestActions(["source"])])),
									);
						return { serverName, client, actions };
					};
					const replies = await Promise.allSettled([
						untilAborted(limit, () => ask(serverName, serverConfig, client, uri, reconciledFromDisk)),
						...others.map(([name, config]) =>
							untilAborted(limit, async () => {
								const other = await getClientForFile(config, this.session.cwd, resolvedFile!, limit);
								if (!clientServes(other, ACTION_PROVIDERS[action])) return undefined;
								const document = await workspaceDocumentPath(other.cwd, resolvedFile!);
								const reconciled = await reconcileFileFromDisk(other, document, limit);
								await reconcileOpenFilesFromDisk(other, limit, undefined, apply === true ? "throw" : "close");
								return ask(name, config, other, fileToUri(document), reconciled);
							}),
						),
					]);
					throwIfAborted(signal);
					const answers = replies.flatMap(reply =>
						reply.status === "fulfilled" && reply.value ? [reply.value] : [],
					);
					unanswered = selected.failed.map(note => `  ${replaceTabs(note)}`);
					for (const [index, reply] of replies.entries()) {
						if (reply.status === "fulfilled") continue;
						const { reason } = reply;
						const timedOut = expired.aborted && reason instanceof Error && reason.cause === expired.reason;
						if (answers.length === 0 && !timedOut) throw reason;
						const name = index === 0 ? serverName : others[index - 1]![0];
						const message = timedOut ? "timed out" : reason instanceof Error ? reason.message : String(reason);
						unanswered.push(`  ${name}: ${replaceTabs(message)}`);
					}
					if (answers.length === 0) {
						throw new ToolError(
							`No server answered ${action}; try again or pass timeout=<larger>.\n${unanswered.join("\n")}`,
						);
					}
					const result = answers.flatMap(answer => answer.actions);

					if (result.length === 0) {
						output = "No code actions available";
						success = apply !== true;
						break;
					}

					if (apply === true) {
						const normalizedQuery = query?.trim() ?? "";
						const parsedIndex = /^\d+$/.test(normalizedQuery) ? Number.parseInt(normalizedQuery, 10) : null;
						// Without a query, apply the one action there is, or the server's one preferred action.
						const preferred = result.filter(actionItem => "isPreferred" in actionItem && actionItem.isPreferred);
						// An index, or "the only action", can name another action while a server's actions are missing.
						const needsTitle = unanswered.length > 0 && (normalizedQuery.length === 0 || parsedIndex !== null);
						const selectedAction = needsTitle
							? undefined
							: normalizedQuery.length === 0
								? result.length === 1
									? result[0]
									: preferred.length === 1
										? preferred[0]
										: undefined
								: parsedIndex !== null
									? result[parsedIndex]
									: result.find(actionItem =>
											actionItem.title.toLowerCase().includes(normalizedQuery.toLowerCase()),
										);

						if (!selectedAction) {
							const actionLines = result.map((actionItem, index) => `  ${formatCodeAction(actionItem, index)}`);
							const reason = needsTitle
								? "Not every server answered, so apply=true needs query to be an action's title. Available actions:"
								: normalizedQuery.length === 0
									? "apply=true needs query (an action's title or index) to choose among"
									: `No code action matches "${normalizedQuery}". Available actions:`;
							output = `${reason}\n${actionLines.join("\n")}`;
							success = false;
							break;
						}

						({ serverName, client } = answers.find(({ actions }) => actions.includes(selectedAction))!);
						const appliedAction = await applyCodeAction(selectedAction, {
							resolveCodeAction: async actionItem =>
								(await sendRequest(client, "codeAction/resolve", actionItem, signal)) as CodeAction,
							applyWorkspaceEdit: edit => {
								answer = edit;
								return applyWorkspaceEditWithLsp(edit, this.session.cwd, {
									signal,
									recordFileChange: this.session.recordFileChange,
								});
							},
							executeCommand: async commandItem => {
								await executeCommand(
									client,
									{
										command: commandItem.command,
										arguments: commandItem.arguments ?? [],
									},
									{ signal, recordFileChange: this.session.recordFileChange },
								);
							},
						});

						if (!appliedAction) {
							output = `Action "${selectedAction.title}" has no workspace edit or command to apply`;
							success = false;
							break;
						}

						const summaryLines: string[] = [];
						if (appliedAction.edits.length > 0) {
							summaryLines.push("  Workspace edit:");
							summaryLines.push(...appliedAction.edits.map(item => `    ${item}`));
						}
						if (appliedAction.executedCommands.length > 0) {
							summaryLines.push("  Executed command(s):");
							summaryLines.push(...appliedAction.executedCommands.map(commandName => `    ${commandName}`));
						}

						output = `Applied "${appliedAction.title}":\n${summaryLines.join("\n")}`;
						break;
					}

					// The checkout note below judges a server by its own actions.
					({ serverName, client, actions: answer } = answers[0]!);
					const actionLines = result.map((actionItem, index) => `  ${formatCodeAction(actionItem, index)}`);
					output = `${result.length} code action(s):\n${actionLines.join("\n")}`;
					break;
				}
				case "symbols": {
					if (!targetFile) {
						output = "Error: file parameter required for document symbols";
						break;
					}
					// File-based document symbols
					const result = (await sendRequest(
						client,
						"textDocument/documentSymbol",
						{
							textDocument: { uri },
						},
						signal,
					)) as (DocumentSymbol | SymbolInformation)[] | null;

					if (!result || result.length === 0) {
						output = "No symbols found";
						useless = true;
					} else {
						const relPath = formatPathRelativeToCwd(targetFile, this.session.cwd);
						const needle = query?.trim().toLowerCase();
						let lines: string[];
						if ("selectionRange" in result[0]) {
							const symbols = result as DocumentSymbol[];
							lines = needle
								? formatMatchingDocumentSymbols(symbols, needle)
								: symbols.flatMap(s => formatDocumentSymbol(s));
						} else {
							lines = (result as SymbolInformation[])
								.filter(
									s =>
										!needle ||
										s.name.toLowerCase().includes(needle) ||
										(s.containerName ?? "").toLowerCase().includes(needle),
								)
								.map(s => {
									const line = s.location.range.start.line + 1;
									const icon = symbolKindToIcon(s.kind);
									return `${icon} ${s.name} @ line ${line}`;
								});
						}
						if (lines.length === 0) {
							output = `No symbols matching "${query?.trim()}" in ${relPath}`;
							useless = true;
						} else {
							const matching = needle ? ` matching "${query?.trim()}"` : "";
							output = `Symbols${matching} in ${relPath}:\n${lines.join("\n")}`;
						}
					}
					break;
				}

				case "rename": {
					if (!new_name) {
						return {
							content: [{ type: "text", text: "Error: new_name parameter required for rename" }],
							details: { action, serverName, success: false },
						};
					}

					// Ranges for a file the server does not have open come from its index, which
					// may predate an edit made outside OMP. Open those files and ask again until
					// every edited file's ranges are computed against its disk text.
					let result: WorkspaceEdit | null;
					do {
						result = (await sendRequest(
							client,
							"textDocument/rename",
							{
								textDocument: { uri },
								position,
								newName: new_name,
							},
							signal,
						)) as WorkspaceEdit | null;
					} while (result && (await openEditedDocuments(client, result, signal)));

					if (!result) {
						output = "Rename returned no edits";
					} else {
						answer = result;
						const shouldApply = apply !== false;
						if (shouldApply) {
							const applied = await applyWorkspaceEditWithLsp(result, this.session.cwd, {
								signal,
								recordFileChange: this.session.recordFileChange,
							});
							output = `Applied rename:\n${applied.map(a => `  ${a}`).join("\n")}`;
							// Whatever still names the old symbol was not renamed.
							const leftover = symbolName
								? await missingOccurrencesNote(symbolName, client, targetFile!, [], this.session.cwd, signal, {
										where: "remain after the rename",
									})
								: undefined;
							if (leftover) output += `\n${leftover}`;
						} else {
							const preview = formatWorkspaceEdit(result, this.session.cwd);
							output = `Rename preview:\n${preview.map(p => `  ${p}`).join("\n")}`;
						}
					}
					break;
				}

				case "reload": {
					output = await reloadServer(client, serverName, signal);
					break;
				}

				default:
					output = `Unknown action: ${action}`;
			}

			if (located) output = `${symbol} at line ${located.line}:\n${output}`;
			if (isCrossFile && client.activeProgressTokens.size > 0) {
				output += `\nnote: ${serverName} is still indexing; results may be incomplete`;
			} else if (isRustAnalyzerServer && emptyLookup) {
				if (await lacksRustCrate(client, uri, signal)) {
					output +=
						"\nnote: rust-analyzer loaded no crate that contains this file, so it cannot resolve its symbols; check `cargo metadata` in its checkout and whether a `mod` declares the file";
					useless = false;
				}
				// The call's own deadline only costs the note: the lookup is already done.
				throwIfAborted(callerSignal);
			}
			if (targetFile && isCrossFile) {
				const checkout = await unservedCheckout(client, targetFile);
				if (checkout && (!answer || !(await answerShowsCheckout(answer, targetFile, checkout)))) {
					output += `\nnote: ${serverName} indexes ${client.cwd} only and cannot load the checkout ${checkout}; these results may describe ${client.cwd}'s copy of the code`;
				}
			}
			if (unanswered.length > 0 && !(apply === true && success))
				output += `\nServer failures:\n${unanswered.join("\n")}`;
			return {
				content: [{ type: "text", text: output }],
				details: { serverName, action, success, request: params },
				...(useless ? { useless: true } : {}),
			};
		} catch (err) {
			if (err instanceof ToolError) throw err;
			rethrowAbort(err, serverName);
			// An applied code action also sends resolve/executeCommand, whose method-not-found is not the action's.
			const provider = action === "code_actions" && apply === true ? undefined : ACTION_PROVIDERS[action];
			if (provider && isMethodNotFoundError(err)) {
				const ext = path.extname(resolvedFile!) || path.basename(resolvedFile!);
				const notes = [...unsupportedNotes, `${serverName}: does not implement ${provider.method}`];
				const uniqueNotes = [...new Set(notes)].map(note => `  ${note}`).join("\n");
				return {
					content: [
						{
							type: "text",
							text: `No configured language server for ${ext} supports ${action}:\n${uniqueNotes}`,
						},
					],
					details: { serverName, action, success: false, request: params },
				};
			}
			const errorMessage = err instanceof Error ? err.message : String(err);
			return {
				content: [{ type: "text", text: `LSP error: ${errorMessage}` }],
				details: { serverName, action, success: false, request: params },
			};
		}
	}
}
