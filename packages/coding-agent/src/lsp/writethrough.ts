import * as fs from "node:fs";
import { isEnoent, isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";
import { isPermissionDeniedError, writeFileWithFallback } from "../tools/file-write-fallback";
import {
	beginPendingDiskWrite,
	endPendingDiskWrite,
	getActiveOrPendingClient,
	getOrCreateClient,
	notifyWorkspaceWatchedFiles,
	reconcileOpenFilesFromDisk,
	sendRequest,
	workspaceDocumentPath,
} from "./client";
import {
	DEFAULT_LSP_SOURCE_POLICY,
	getConfig,
	getServersForFile,
	type LspRoot,
	type LspSourcePolicy,
	resolveLspRoot,
	UnsafeLspRootError,
} from "./config";
import {
	captureDiagnosticVersions,
	captureOpenFileVersions,
	DIAGNOSTICS_PIPELINE_GRACE_MS,
	deferredDiagnosticsWaitMs,
	formatContent,
	getDiagnosticsForFile,
	INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	limitDiagnosticMessages,
	type ServerVersionMap,
	unreportedSummary,
} from "./diagnostics";
import { type FileDiagnosticsResult, FileFormatResult } from "../tools/details/lsp";
import { notifyFileSaved, splitServers, syncFileContent } from "./servers";
import { FileChangeType, type LspClient, type ServerConfig } from "./types";
import { summarizeDiagnosticMessages } from "./utils";

const TSSERVER_REQUEST_COMMAND = "typescript.tsserverRequest";

function supportsTsserverRequest(capabilities: unknown): boolean {
	if (!isRecord(capabilities)) return false;
	const executeCommandProvider = capabilities.executeCommandProvider;
	if (!isRecord(executeCommandProvider)) return false;
	const commands = executeCommandProvider.commands;
	return Array.isArray(commands) && commands.includes(TSSERVER_REQUEST_COMMAND);
}

/**
 * Force tsserver to observe a created path before `didOpen` can pin a cached
 * missing-module resolution. The advertised command is specific to
 * typescript-language-server; every other server proceeds without a barrier.
 */
async function reloadTypeScriptProjectsAfterCreate(
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
	{ createMissing = true }: { createMissing?: boolean } = {},
): Promise<void> {
	await Promise.all(
		servers.map(async ([, serverConfig]) => {
			let client: LspClient | undefined;
			try {
				client = createMissing
					? await getOrCreateClient(serverConfig, cwd, undefined, signal)
					: await getActiveOrPendingClient(serverConfig, cwd, signal);
			} catch {
				signal?.throwIfAborted();
				return;
			}
			if (!client) return;
			if (!supportsTsserverRequest(client.serverCapabilities)) return;
			const response = await sendRequest(
				client,
				"workspace/executeCommand",
				{
					command: TSSERVER_REQUEST_COMMAND,
					arguments: [
						"reloadProjects",
						{},
						{ executionTarget: 0, expectsResult: true, isAsync: false, lowPriority: false },
					],
				},
				signal,
			);
			if (isRecord(response) && response.success === false) {
				throw new Error("typescript-language-server rejected reloadProjects after a file create");
			}
		}),
	);
}

/** Options for creating the LSP writethrough callback */
export interface WritethroughOptions {
	/** Whether to format the file using LSP after writing */
	enableFormat?: boolean;
	/** Whether to get LSP diagnostics after writing */
	enableDiagnostics?: boolean;
	/** Called when diagnostics arrive after the main timeout. */
	onDeferredDiagnostics?: (diagnostics: FileDiagnosticsResult) => void;
	/** Signal to cancel a pending deferred diagnostics fetch. */
	deferredSignal?: AbortSignal;
	/** Transform diagnostics before surfacing them after a successful fetch. */
	transformDiagnostics?: (absPath: string, result: FileDiagnosticsResult) => FileDiagnosticsResult;
	/** `lsp.requestTimeout` in seconds; raises the late-diagnostics wait for slow (cold-starting) servers. */
	requestTimeoutSec?: number;
	/** The writing session's operator LSP source policy (`cfgOperatorLspSources`); defaults to the settings' defaults. */
	sourcePolicy?: LspSourcePolicy;
}

/** Internal resolved form of {@link WritethroughOptions} that the writethrough machinery operates on. */
type ResolvedWritethroughOptions = {
	enableFormat: boolean;
	enableDiagnostics: boolean;
	transformDiagnostics?: (absPath: string, result: FileDiagnosticsResult) => FileDiagnosticsResult;
	/** Per-server wait budget (ms) for diagnostics delivered late through the deferred channel. */
	deferredWaitMs: number;
	sourcePolicy: LspSourcePolicy;
};

/** Per-file deferred LSP diagnostics wiring for {@link WritethroughCallback}. */
export type WritethroughDeferredHandle = {
	onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => void;
	signal: AbortSignal;
	finalize: (diagnostics: FileDiagnosticsResult | undefined) => void;
};

export interface WritethroughResult {
	diagnostics?: FileDiagnosticsResult;
	finalContent: string;
	/** True when formatting altered this call's target file before committing it. */
	formatted?: boolean;
}

/**
 * Runs at most once per writethrough call: after the call's final bytes reach disk, before
 * `didSave` reaches language servers and before diagnostics are collected for those bytes,
 * deferred fetches included. `write` sets a shebang's execute bits here, since linters read
 * them (Ruff's EXE001). Receives the final bytes.
 */
export type WritethroughCommitHook = (finalContent: string) => Promise<void>;

/** Callback type for the LSP writethrough */
export type WritethroughCallback = (
	dst: string,
	content: string,
	signal?: AbortSignal,
	file?: BunFile,
	batch?: LspWritethroughBatchRequest,
	getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
	onCommitted?: WritethroughCommitHook,
) => Promise<WritethroughResult>;

/** No-op writethrough callback */
export async function writethroughNoop(
	dst: string,
	content: string,
	_signal?: AbortSignal,
	file?: BunFile,
	_batch?: LspWritethroughBatchRequest,
	_getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
	onCommitted?: WritethroughCommitHook,
): Promise<WritethroughResult> {
	await writeFileWithFallback(dst, content, file);
	await onCommitted?.(content);
	return { finalContent: content };
}

interface PendingWritethrough {
	dst: string;
	file?: BunFile;
	changeType: FileChangeType;
	/**
	 * The bytes this entry committed. The flush prefers a fresh read of `dst` so
	 * post-processing sees whatever else in the batch touched the file, and falls
	 * back to these when that read is denied.
	 */
	content: string;
	/** The batch's {@link LspWritethroughBatchRequest.onFormatted} of the call that wrote this entry. */
	onFormatted?: WritethroughFormatHook;
}

interface RunLspWritethroughOptions {
	contentAlreadyWritten?: boolean;
	onCommitted?: WritethroughCommitHook;
}

/**
 * Reports a batch flush's formatting of a file whose call already returned the unformatted bytes, so the
 * rewrite can be journaled as that call's own (as a single formatted write journals its final bytes).
 * Receives the bytes the flush formatted and the bytes it committed.
 */
export type WritethroughFormatHook = (before: string, after: string) => void;

interface LspWritethroughBatchRequest {
	id: string;
	flush: boolean;
	/** Runs when a flush other than this call's own formats this call's file. */
	onFormatted?: WritethroughFormatHook;
}

interface LspWritethroughBatchState {
	entries: Map<string, PendingWritethrough>;
	options: ResolvedWritethroughOptions;
}

const writethroughBatches = new Map<string, LspWritethroughBatchState>();

function getOrCreateWritethroughBatch(id: string, options: ResolvedWritethroughOptions): LspWritethroughBatchState {
	const existing = writethroughBatches.get(id);
	if (existing) {
		existing.options.enableFormat ||= options.enableFormat;
		existing.options.enableDiagnostics ||= options.enableDiagnostics;
		existing.options.transformDiagnostics ??= options.transformDiagnostics;
		existing.options.deferredWaitMs = Math.max(existing.options.deferredWaitMs, options.deferredWaitMs);
		return existing;
	}
	const batch: LspWritethroughBatchState = {
		entries: new Map<string, PendingWritethrough>(),
		options: { ...options },
	};
	writethroughBatches.set(id, batch);
	return batch;
}

export async function flushLspWritethroughBatch(
	id: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<FileDiagnosticsResult | undefined> {
	const state = writethroughBatches.get(id);
	if (!state) {
		return undefined;
	}
	writethroughBatches.delete(id);
	return (await flushWritethroughBatch(Array.from(state.entries.values()), "", cwd, state.options, signal))
		.diagnostics;
}

function mergeDiagnostics(
	results: Array<FileDiagnosticsResult | undefined>,
	options: ResolvedWritethroughOptions,
): FileDiagnosticsResult | undefined {
	const messages: string[] = [];
	const servers = new Set<string>();
	let hasResults = false;
	let hasFormatter = false;
	let formatted = false;
	let hasFailed = false;
	let hasUnsupported = false;
	const unreported = new Set<string>();

	for (const result of results) {
		if (!result) continue;
		hasResults = true;
		if (result.server) {
			for (const server of result.server.split(",")) {
				const trimmed = server.trim();
				if (trimmed) {
					servers.add(trimmed);
				}
			}
		}
		if (result.messages.length > 0) {
			messages.push(...result.messages);
		}
		for (const server of result.unreported ?? []) unreported.add(server);
		if (result.formatter !== undefined) {
			hasFormatter = true;
			if (result.formatter === FileFormatResult.FORMATTED) {
				formatted = true;
			} else if (result.formatter === FileFormatResult.FAILED) {
				hasFailed = true;
			} else if (result.formatter === FileFormatResult.UNSUPPORTED) {
				hasUnsupported = true;
			}
		}
	}

	if (!hasResults && !hasFormatter) {
		return undefined;
	}

	let summary = options.enableDiagnostics ? "no issues" : "OK";
	let errored = false;
	let limitedMessages = messages;
	if (messages.length > 0) {
		const summaryInfo = summarizeDiagnosticMessages(messages);
		summary = summaryInfo.summary;
		errored = summaryInfo.errored;
		limitedMessages = limitDiagnosticMessages(messages);
	}
	if (unreported.size > 0) {
		summary = unreportedSummary(Array.from(unreported), messages.length > 0 ? summary : undefined);
	}
	// Priority: FAILED > FORMATTED > UNCHANGED > UNSUPPORTED
	const formatter = hasFormatter
		? hasFailed
			? FileFormatResult.FAILED
			: formatted
				? FileFormatResult.FORMATTED
				: hasUnsupported && !formatted
					? FileFormatResult.UNSUPPORTED
					: FileFormatResult.UNCHANGED
		: undefined;

	return {
		server: servers.size > 0 ? Array.from(servers).join(", ") : undefined,
		messages: limitedMessages,
		summary,
		errored,
		unreported: unreported.size > 0 ? Array.from(unreported) : undefined,
		formatter,
	};
}

/** A late result that adds nothing: no diagnostics, and some server still unanswered. */
function isUnverifiedOnly(diagnostics: FileDiagnosticsResult): boolean {
	return diagnostics.messages.length === 0 && diagnostics.unreported !== undefined;
}

async function scheduleDeferredDiagnosticsFetch(args: {
	documentPath: string;
	cwd: string;
	displayCwd: string;
	servers: Array<[string, ServerConfig]>;
	minVersions: ServerVersionMap | undefined;
	expectedDocumentVersions: ServerVersionMap | undefined;
	waitMs: number;
	signal: AbortSignal;
	callback: (diagnostics: FileDiagnosticsResult) => void;
}): Promise<void> {
	try {
		const deferredTimeout = AbortSignal.timeout(Math.max(25_000, args.waitMs + DIAGNOSTICS_PIPELINE_GRACE_MS));
		const combined = AbortSignal.any([args.signal, deferredTimeout]);
		const diagnostics = await getDiagnosticsForFile(args.documentPath, args.cwd, args.servers, {
			signal: combined,
			minVersions: args.minVersions,
			expectedDocumentVersions: args.expectedDocumentVersions,
			timeoutMs: args.waitMs,
			displayCwd: args.displayCwd,
		});
		if (args.signal.aborted || diagnostics === undefined || isUnverifiedOnly(diagnostics)) return;
		args.callback(diagnostics);
	} catch {
		// Cancelled or LSP gave up; silently discard.
	}
}

/**
 * Fetch post-write diagnostics without making the edit/write block on a slow
 * language server.
 *
 * Blocks inline only briefly ({@link INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS}) for a
 * fresh result. Freshness is enforced by the pre-edit `minVersions` baseline:
 * exact document-version matches return immediately, and unversioned/mismatched
 * publishes must settle with no newer publish before inline acceptance. If
 * nothing fresh arrives in the inline window and a deferred
 * channel is available, the in-flight fetch is handed off to deliver late via
 * `onDeferredDiagnostics`, and this returns `undefined` so the tool result
 * lands immediately. Without a deferred channel (direct/CI callers) it blocks
 * for the standard budget so the result is still returned inline.
 */
async function fetchDiagnosticsWithDeferral(args: {
	dst: string;
	documentPath: string;
	cwd: string;
	displayCwd: string;
	servers: Array<[string, ServerConfig]>;
	minVersions: ServerVersionMap | undefined;
	expectedDocumentVersions: ServerVersionMap | undefined;
	transformDiagnostics?: ResolvedWritethroughOptions["transformDiagnostics"];
	deferredWaitMs: number;
	deferred?: { onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => void; signal: AbortSignal };
	signal?: AbortSignal;
}): Promise<FileDiagnosticsResult | undefined> {
	const {
		dst,
		documentPath,
		cwd,
		displayCwd,
		servers,
		minVersions,
		expectedDocumentVersions,
		transformDiagnostics,
		deferredWaitMs,
		deferred,
		signal,
	} = args;
	const apply = (d: FileDiagnosticsResult | undefined) =>
		d && transformDiagnostics ? transformDiagnostics(dst, d) : d;

	if (!deferred) {
		// No late-injection channel: block for the standard budget and return inline.
		return apply(
			await getDiagnosticsForFile(documentPath, cwd, servers, {
				signal,
				minVersions,
				expectedDocumentVersions,
				displayCwd,
			}),
		);
	}

	// One background fetch with a generous inner budget; await it only briefly inline.
	const fetchPromise = getDiagnosticsForFile(documentPath, cwd, servers, {
		signal: deferred.signal,
		minVersions,
		expectedDocumentVersions,
		timeoutMs: deferredWaitMs,
		displayCwd,
	});
	const INLINE_TIMEOUT = Symbol("inline-diagnostics-timeout");
	const raced = await Promise.race([
		fetchPromise,
		Bun.sleep(INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS).then(() => INLINE_TIMEOUT),
	]);
	if (raced !== INLINE_TIMEOUT) {
		return apply(raced as FileDiagnosticsResult | undefined);
	}
	// Slow server: deliver late via the deferred channel; nothing inline. The
	// deferred sink (edit tool) applies its own dedup, so pass the raw result.
	void fetchPromise
		.then(diagnostics => {
			if (diagnostics && !isUnverifiedOnly(diagnostics) && !deferred.signal.aborted) {
				deferred.onDeferredDiagnostics(diagnostics);
			}
		})
		.catch(() => {});
	return undefined;
}

/**
 * The root whose servers handle a write to `dst`: the session cwd, or the file's own project when
 * that cwd is too broad to be a workspace. A file in no project keeps the cwd, where only
 * file-scoped linters apply.
 */
async function resolveWriteRoot(cwd: string, dst: string, policy: LspSourcePolicy): Promise<LspRoot> {
	try {
		return await resolveLspRoot(cwd, dst, policy);
	} catch (error) {
		if (error instanceof UnsafeLspRootError) return { root: cwd, policy };
		throw error;
	}
}

async function runLspWritethrough(
	dst: string,
	content: string,
	sessionCwd: string,
	options: ResolvedWritethroughOptions,
	changeType: FileChangeType,
	signal?: AbortSignal,
	file?: BunFile,
	deferred?: {
		onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => void;
		signal: AbortSignal;
	},
	runOptions?: RunLspWritethroughOptions,
): Promise<WritethroughResult> {
	const { enableFormat, enableDiagnostics } = options;
	const contentAlreadyWritten = runOptions?.contentAlreadyWritten ?? false;
	const { root: cwd, policy: sourcePolicy } =
		enableFormat || enableDiagnostics
			? await resolveWriteRoot(sessionCwd, dst, options.sourcePolicy)
			: { root: sessionCwd, policy: options.sourcePolicy };

	let finalContent = content;
	// Bytes this operation has committed to disk; `undefined` until they land
	// there (the caller already wrote `content` when `contentAlreadyWritten`).
	let diskContent = contentAlreadyWritten ? content : undefined;
	const writeContent = async (value: string) => {
		await writeFileWithFallback(dst, value, file);
		diskContent = value;
	};
	/** Commit {@link finalContent} unless those exact bytes are already on disk. */
	const commitWrite = async () => {
		if (diskContent !== finalContent) await writeContent(finalContent);
	};
	let committed: Promise<void> | undefined;
	/**
	 * Commit the final bytes, then run the caller's `onCommitted` hook on them, once. A budget
	 * timeout that interrupts the hook leaves the catch path awaiting this same run.
	 */
	const commitFinalWrite = async () => {
		await commitWrite();
		const onCommitted = runOptions?.onCommitted;
		if (onCommitted) await (committed ??= onCommitted(finalContent));
	};
	let writeNotified = false;
	const notifyWriteCommitted = async (notifySignal: AbortSignal | undefined = signal) => {
		if (writeNotified) return;
		writeNotified = true;
		try {
			// The session's cwd, not the resolved root: a client at an enclosing project serves the file too.
			await notifyWorkspaceWatchedFiles(sessionCwd, [{ filePath: dst, type: changeType }], notifySignal);
		} catch (error) {
			if (notifySignal?.aborted && !signal?.aborted) {
				// The operation budget died mid-notify while the caller is still
				// live: allow the post-write retry below to re-announce with the
				// caller's signal (didChangeWatchedFiles is idempotent).
				writeNotified = false;
				return;
			}
			throw error;
		}
	};
	if (!enableFormat && !enableDiagnostics) {
		await commitFinalWrite();
		await notifyWriteCommitted();
		return { finalContent, diagnostics: undefined };
	}

	const config = getConfig(cwd, sourcePolicy);
	// Match extensions and nested root markers on the input path, as the lsp tool does.
	const servers = getServersForFile(config, dst);

	if (servers.length === 0) {
		await commitFinalWrite();
		await notifyWriteCommitted();
		return { finalContent, diagnostics: undefined };
	}
	const documentPath = await workspaceDocumentPath(cwd, dst);
	const { lspServers, customLinterServers } = splitServers(servers);
	const useCustomFormatter = enableFormat && customLinterServers.length > 0;

	// Capture diagnostic versions BEFORE syncing to detect stale diagnostics
	// Bound client creation by the writethrough budget: a hung/broken server
	// must not add its full init wait (30s default) to every edit.
	const minVersionsPromise = enableDiagnostics ? captureDiagnosticVersions(cwd, servers, 5_000, signal) : undefined;
	let minVersions = useCustomFormatter ? undefined : await minVersionsPromise;
	let expectedDocumentVersions: ServerVersionMap | undefined;

	let formatter: FileFormatResult | undefined;
	let diagnostics: FileDiagnosticsResult | undefined;
	let timedOut = false;
	let synced = false;
	let operationSignal: AbortSignal | undefined;
	// The overlay leads disk from the first sync below until the write commits;
	// bar disk-reconciliation for the file so a concurrent semantic query cannot
	// revert the server to pre-write content.
	beginPendingDiskWrite(documentPath);
	try {
		const timeoutSignal = AbortSignal.timeout(5_000);
		timeoutSignal.addEventListener(
			"abort",
			() => {
				timedOut = true;
			},
			{ once: true },
		);
		operationSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		await untilAborted(operationSignal, async () => {
			if (enableDiagnostics) {
				// The target overlay leads disk until commit; reconcile only other
				// open documents before computing diagnostics for the new content.
				await Promise.all(
					lspServers.map(async ([, serverConfig]) => {
						const client = await getActiveOrPendingClient(serverConfig, cwd, operationSignal);
						if (client) await reconcileOpenFilesFromDisk(client, operationSignal);
					}),
				);
			}
			if (useCustomFormatter) {
				// Custom linters operate on on-disk input; the shared pre-write also
				// supports implementations that inspect the file before formatting.
				if (diskContent !== content) await writeContent(content);
				const [formattedContent, capturedVersions] = await Promise.all([
					formatContent(documentPath, content, cwd, customLinterServers, operationSignal),
					minVersionsPromise,
				]);
				finalContent = formattedContent.content;
				minVersions = capturedVersions;
				if (formattedContent.failed) {
					formatter = FileFormatResult.FAILED;
				} else if (formattedContent.unsupported) {
					formatter = FileFormatResult.UNSUPPORTED;
				} else {
					formatter = finalContent !== content ? FileFormatResult.FORMATTED : FileFormatResult.UNCHANGED;
				}
				await commitFinalWrite();
				await notifyWriteCommitted(operationSignal);
				if (changeType === FileChangeType.Created) {
					await reloadTypeScriptProjectsAfterCreate(cwd, lspServers, operationSignal, {
						createMissing: enableDiagnostics,
					});
				}
				await syncFileContent(documentPath, finalContent, cwd, lspServers, operationSignal, enableDiagnostics);
			} else {
				// Created paths must exist before their first `didOpen`. tsserver also
				// needs an acknowledged project reload: on delayed filesystem watchers
				// (notably macOS FSEvents), opening immediately after the write pins the
				// dependent's cached missing-module resolution indefinitely.
				if (changeType === FileChangeType.Created) {
					await commitWrite();
					await notifyWriteCommitted(operationSignal);
					await reloadTypeScriptProjectsAfterCreate(cwd, lspServers, operationSignal);
				}

				// 1. Sync original content to LSP servers
				await syncFileContent(documentPath, content, cwd, lspServers, operationSignal);

				// 2. Format in-memory via LSP
				if (enableFormat) {
					const formatted = await formatContent(documentPath, content, cwd, lspServers, operationSignal);
					finalContent = formatted.content;
					if (formatted.failed) {
						formatter = FileFormatResult.FAILED;
					} else if (formatted.unsupported) {
						formatter = FileFormatResult.UNSUPPORTED;
					} else {
						formatter = finalContent !== content ? FileFormatResult.FORMATTED : FileFormatResult.UNCHANGED;
					}
				}

				// 3. If formatted, sync formatted content to LSP servers
				if (finalContent !== content) {
					await syncFileContent(documentPath, finalContent, cwd, lspServers, operationSignal);
				}

				// 4. Write to disk. A formatter-altered body is the only thing left to
				// commit when the create already landed above; the hook runs either way.
				await commitFinalWrite();
				await notifyWriteCommitted(operationSignal);
			}

			if (enableDiagnostics) {
				expectedDocumentVersions = await captureOpenFileVersions(documentPath, cwd, lspServers, operationSignal);
			}

			// 5. Notify saved to LSP servers
			await notifyFileSaved(
				documentPath,
				cwd,
				lspServers,
				operationSignal,
				!useCustomFormatter || enableDiagnostics,
			);
		});
		synced = true;
	} catch {
		// The commit (and its hook) precedes the late fetch below, so that fetch
		// cannot lint the file before the bytes and their metadata are final.
		await commitFinalWrite();
		if (timedOut) {
			formatter = undefined;
			diagnostics = undefined;
			// Schedule background diagnostic fetch if caller wants deferred results
			if (deferred && !deferred.signal.aborted && enableDiagnostics) {
				void scheduleDeferredDiagnosticsFetch({
					documentPath,
					cwd,
					displayCwd: sessionCwd,
					servers,
					minVersions,
					expectedDocumentVersions,
					waitMs: options.deferredWaitMs,
					signal: deferred.signal,
					callback: deferred.onDeferredDiagnostics,
				});
			}
		}
		// The write above committed even though the operation budget elapsed:
		// announce it on the caller's signal — the dead `operationSignal` would
		// abort the notify before it ever reaches the server.
		await notifyWriteCommitted();
	} finally {
		endPendingDiskWrite(documentPath);
	}

	if (synced && enableDiagnostics) {
		diagnostics = await fetchDiagnosticsWithDeferral({
			dst,
			documentPath,
			cwd,
			displayCwd: sessionCwd,
			servers,
			minVersions,
			expectedDocumentVersions,
			transformDiagnostics: options.transformDiagnostics,
			deferredWaitMs: options.deferredWaitMs,
			deferred,
			signal,
		});
	}

	if (formatter !== undefined) {
		// Carries the formatter result. With diagnostics requested, none arrived in time
		// (or they come later through the deferred channel): do not vouch for the file.
		const unreported = enableDiagnostics ? servers.map(([name]) => name) : undefined;
		diagnostics ??= {
			server: servers.map(([name]) => name).join(", "),
			messages: [],
			summary: unreported ? unreportedSummary(unreported) : "OK",
			errored: false,
			unreported,
		};
		diagnostics.formatter = formatter;
	}

	return {
		finalContent,
		diagnostics,
		...(finalContent !== content ? { formatted: true } : {}),
	};
}

async function flushWritethroughBatch(
	batch: PendingWritethrough[],
	requestedDst: string | undefined,
	cwd: string,
	options: ResolvedWritethroughOptions,
	signal?: AbortSignal,
	getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
	onCommitted?: WritethroughCommitHook,
): Promise<WritethroughResult> {
	if (batch.length === 0) {
		return { finalContent: "" };
	}
	const results: Array<FileDiagnosticsResult | undefined> = [];
	const finalContents = new Map<string, string>();
	let requestedFormatted = false;
	for (const entry of batch) {
		const bundle = getDeferred?.(entry.dst);
		let content: string;
		try {
			content = await fs.promises.readFile(entry.dst, "utf8");
		} catch (error) {
			if (isEnoent(error)) {
				bundle?.finalize(undefined);
				continue;
			}
			// A brokered write may deny read-back even after the write succeeds.
			// Keep the committed request content as the source for diagnostics.
			if (!isPermissionDeniedError(error)) throw error;
			content = entry.content;
		}
		const deferredInner =
			bundle &&
			({
				onDeferredDiagnostics: bundle.onDeferredDiagnostics,
				signal: bundle.signal,
			} as const);
		const diag = await runLspWritethrough(
			entry.dst,
			content,
			cwd,
			options,
			entry.changeType,
			signal,
			entry.file,
			deferredInner,
			// Earlier entries ran their own calls' hooks when those calls wrote them.
			{ contentAlreadyWritten: true, onCommitted: entry.dst === requestedDst ? onCommitted : undefined },
		);
		finalContents.set(entry.dst, diag.finalContent);
		if (diag.formatted) {
			// The requested entry's caller journals its own final bytes from the returned result.
			if (entry.dst === requestedDst) requestedFormatted = true;
			else entry.onFormatted?.(content, diag.finalContent);
		}
		bundle?.finalize(diag.diagnostics);
		results.push(diag.diagnostics);
	}
	const finalContent = requestedDst
		? (finalContents.get(requestedDst) ?? batch.find(entry => entry.dst === requestedDst)?.content ?? "")
		: "";
	return {
		finalContent,
		diagnostics: mergeDiagnostics(results, options),
		...(requestedFormatted ? { formatted: true } : {}),
	};
}

/** Create a writethrough callback for LSP aware write operations */
export function createLspWritethrough(cwd: string, options?: WritethroughOptions): WritethroughCallback {
	const resolvedOptions: ResolvedWritethroughOptions = {
		enableFormat: options?.enableFormat ?? false,
		enableDiagnostics: options?.enableDiagnostics ?? false,
		transformDiagnostics: options?.transformDiagnostics,
		deferredWaitMs: deferredDiagnosticsWaitMs(options?.requestTimeoutSec),
		sourcePolicy: options?.sourcePolicy ?? DEFAULT_LSP_SOURCE_POLICY,
	};
	return async (
		dst: string,
		content: string,
		signal?: AbortSignal,
		file?: BunFile,
		batch?: LspWritethroughBatchRequest,
		getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
		onCommitted?: WritethroughCommitHook,
	) => {
		const changeType = (await Bun.file(dst).exists()) ? FileChangeType.Changed : FileChangeType.Created;
		if (!batch) {
			const bundle = getDeferred?.(dst);
			const deferredInner =
				bundle &&
				({
					onDeferredDiagnostics: bundle.onDeferredDiagnostics,
					signal: bundle.signal,
				} as const);
			const diagnostics = await runLspWritethrough(
				dst,
				content,
				cwd,
				resolvedOptions,
				changeType,
				signal,
				file,
				deferredInner,
				{ onCommitted },
			);
			bundle?.finalize(diagnostics.diagnostics);
			return diagnostics;
		}

		// File commits are never deferred: the batch owns only LSP post-processing,
		// so a later flush cannot replay an obsolete whole-file snapshot.
		try {
			await writethroughNoop(dst, content, signal, file);
		} catch (error) {
			if (batch.flush) {
				const pending = writethroughBatches.get(batch.id);
				if (pending) {
					writethroughBatches.delete(batch.id);
					try {
						await flushWritethroughBatch(
							Array.from(pending.entries.values()),
							"",
							cwd,
							pending.options,
							signal,
							getDeferred,
						);
					} catch (flushError) {
						logger.warn("Failed to flush pending LSP batch after final write failure", {
							batchId: batch.id,
							error: flushError instanceof Error ? flushError.message : String(flushError),
						});
					}
				}
			}
			throw error;
		}

		const state = getOrCreateWritethroughBatch(batch.id, resolvedOptions);
		state.entries.set(dst, { dst, file, changeType, content, onFormatted: batch.onFormatted });
		if (!batch.flush) {
			// The flush formats and diagnoses this entry after this call returns, so
			// these bytes are the call's result: run its hook on them now.
			await onCommitted?.(content);
			return { finalContent: content };
		}
		writethroughBatches.delete(batch.id);
		const result = await flushWritethroughBatch(
			Array.from(state.entries.values()),
			dst,
			cwd,
			state.options,
			signal,
			getDeferred,
			onCommitted,
		);
		return result;
	};
}
