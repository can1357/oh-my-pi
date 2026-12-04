import * as fs from "node:fs";
import { isEnoent, isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { BunFile } from "bun";
import { isPermissionDeniedError, writeFileWithFallback } from "../tools/file-write-fallback";
import { throwIfAborted } from "../tools/tool-errors";
import {
	beginPendingDiskWrite,
	endPendingDiskWrite,
	getActiveOrPendingClient,
	getOrCreateClient,
	hasPendingDiskWrite,
	notifySaved,
	notifyWorkspaceWatchedFiles,
	reconcileFileFromDisk,
	reconcileOpenFilesFromDisk,
	sendRequest,
	syncContent,
	workspaceDocumentPath,
} from "./client";
import {
	DEFAULT_LSP_SOURCE_POLICY,
	getCachedConfig,
	getConfigAsync,
	getServersForFile,
	type LspConfig,
	type LspSourcePolicy,
} from "./config";
import {
	captureDiagnosticVersions,
	captureOpenFileVersions,
	DIAGNOSTICS_PIPELINE_GRACE_MS,
	deferredDiagnosticsWaitMs,
	formatContent,
	getDiagnosticsForFile,
	INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
	isUnverifiedOnly,
	limitDiagnosticMessages,
	type ServerVersionMap,
	unreportedSummary,
} from "./diagnostics";
import { type FileDiagnosticsResult, FileFormatResult } from "../tools/details/lsp";
import { notifyFileSaved, splitServers } from "./servers";
import { FileChangeType, type LspClient, type OpenFile, type ServerConfig } from "./types";
import { fileToUri } from "./uri";
import { readTextFromDisk, summarizeDiagnosticMessages } from "./utils";

const TSSERVER_REQUEST_COMMAND = "typescript.tsserverRequest";
const WRITETHROUGH_BUDGET_MS = 5_000;

interface WritethroughBudget {
	remainingMs: () => number;
	timeout: AbortSignal;
	signal: AbortSignal;
}

function createWritethroughBudget(signal?: AbortSignal): WritethroughBudget {
	const deadline = Date.now() + WRITETHROUGH_BUDGET_MS;
	const remainingMs = () => Math.max(0, deadline - Date.now());
	const timeout = AbortSignal.timeout(remainingMs());
	return { remainingMs, timeout, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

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

/** Reconcile every open overlay on the active-or-pending clients before a write's diagnostics. */
async function reconcileOpenOverlays(
	cwd: string,
	servers: Array<[string, ServerConfig]>,
	signal?: AbortSignal,
	excludeUri?: string,
	settle = false,
): Promise<Set<string>> {
	const failed = new Set<string>();
	await Promise.all(
		servers.map(async ([serverName, serverConfig]) => {
			throwIfAborted(signal);
			try {
				const client = await getActiveOrPendingClient(serverConfig, cwd, signal);
				if (client) await reconcileOpenFilesFromDisk(client, signal, excludeUri);
			} catch (error) {
				if (!settle) throw error;
				failed.add(serverName);
			}
		}),
	);
	throwIfAborted(signal);
	return failed;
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
	signal?: AbortSignal,
	file?: BunFile,
	_batch?: LspWritethroughBatchRequest,
	_getDeferred?: (dst: string) => WritethroughDeferredHandle | undefined,
	onCommitted?: WritethroughCommitHook,
): Promise<WritethroughResult> {
	throwIfAborted(signal);
	await writeFileWithFallback(dst, content, file);
	await onCommitted?.(content);
	throwIfAborted(signal);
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
}

interface RunLspWritethroughOptions {
	contentAlreadyWritten?: boolean;
	onCommitted?: WritethroughCommitHook;
	preloadedConfig?: LspConfig;
}

interface LspWritethroughBatchRequest {
	id: string;
	flush: boolean;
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

async function scheduleDeferredDiagnosticsFetch(args: {
	documentPath: string;
	cwd: string;
	servers: Array<[string, ServerConfig]>;
	minVersions: ServerVersionMap | undefined;
	expectedDocumentVersions: ServerVersionMap | undefined;
	waitMs: number;
	signal: AbortSignal;
	callback: (diagnostics: FileDiagnosticsResult) => void;
	/** Work the early-exit path skipped before diagnostics can be read; returns the baselines. */
	prepare?: (signal: AbortSignal) => Promise<
		| {
				minVersions?: ServerVersionMap;
				expectedDocumentVersions?: ServerVersionMap;
				unreportedServers?: ReadonlySet<string>;
		  }
		| undefined
	>;
}): Promise<void> {
	try {
		const deferredTimeout = AbortSignal.timeout(Math.max(25_000, args.waitMs + DIAGNOSTICS_PIPELINE_GRACE_MS));
		const combined = AbortSignal.any([args.signal, deferredTimeout]);
		const prepared = args.prepare ? await args.prepare(combined) : undefined;
		const unreportedServers = prepared?.unreportedServers;
		const fetchServers = unreportedServers?.size
			? args.servers.filter(([name]) => !unreportedServers.has(name))
			: args.servers;
		if (fetchServers.length === 0) return;
		const diagnostics = await getDiagnosticsForFile(args.documentPath, args.cwd, fetchServers, {
			signal: combined,
			minVersions: prepared ? prepared.minVersions : args.minVersions,
			expectedDocumentVersions: prepared ? prepared.expectedDocumentVersions : args.expectedDocumentVersions,
			timeoutMs: args.waitMs,
		});
		if (
			args.signal.aborted ||
			hasPendingDiskWrite(args.documentPath) ||
			diagnostics === undefined ||
			isUnverifiedOnly(diagnostics)
		) {
			return;
		}
		if (unreportedServers?.size) {
			const unreported = Array.from(new Set([...(diagnostics.unreported ?? []), ...unreportedServers]));
			const serverNames = Array.from(
				new Set([
					...(diagnostics.server
						?.split(",")
						.map(name => name.trim())
						.filter(Boolean) ?? []),
					...unreportedServers,
				]),
			);
			const baseSummary = diagnostics.unreported
				? summarizeDiagnosticMessages(diagnostics.messages).summary
				: diagnostics.summary;
			const merged: FileDiagnosticsResult = {
				...diagnostics,
				server: serverNames.join(", "),
				unreported,
				summary: unreportedSummary(unreported, diagnostics.messages.length > 0 ? baseSummary : undefined),
			};
			if (isUnverifiedOnly(merged)) return;
			args.callback(merged);
			return;
		}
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
 * for the remaining writethrough budget so the result is still returned inline.
 */
async function fetchDiagnosticsWithDeferral(args: {
	dst: string;
	documentPath: string;
	cwd: string;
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
			}),
		);
	}

	// One background fetch with a generous inner budget; await it only briefly inline.
	const fetchPromise = getDiagnosticsForFile(documentPath, cwd, servers, {
		signal: deferred.signal,
		minVersions,
		expectedDocumentVersions,
		timeoutMs: deferredWaitMs,
	});
	const INLINE_TIMEOUT = Symbol("inline-diagnostics-timeout");
	const raced = await untilAborted(
		signal,
		Promise.race([fetchPromise, Bun.sleep(INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS).then(() => INLINE_TIMEOUT)]),
	).catch(error => {
		if (!signal?.aborted) throw error;
		return INLINE_TIMEOUT;
	});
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

async function runLspWritethrough(
	dst: string,
	content: string,
	cwd: string,
	options: ResolvedWritethroughOptions,
	changeType: FileChangeType,
	budget: WritethroughBudget,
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
	throwIfAborted(signal);
	const documentPath = await workspaceDocumentPath(cwd, dst);
	throwIfAborted(signal);

	let finalContent = content;
	// Bytes this operation has committed to disk; `undefined` until they land
	// there (the caller already wrote `content` when `contentAlreadyWritten`).
	let diskContent = contentAlreadyWritten ? content : undefined;
	let pendingWrite: Promise<void> | undefined;
	const writeContent = async (value: string) => {
		throwIfAborted(signal);
		pendingWrite = writeFileWithFallback(dst, value, file).then(() => {
			diskContent = value;
		});
		try {
			await pendingWrite;
		} finally {
			pendingWrite = undefined;
		}
	};
	/** Commit {@link finalContent} unless those exact bytes are already on disk. */
	const commitWrite = async () => {
		if (diskContent !== finalContent) await writeContent(finalContent);
	};
	let committed: Promise<void> | undefined;
	const runCommitHook = async () => {
		const onCommitted = runOptions?.onCommitted;
		const bytes = diskContent;
		if (onCommitted && bytes !== undefined) {
			await (committed ??= Promise.resolve().then(() => onCommitted(bytes)));
		}
	};
	/**
	 * Commit the final bytes, then run the caller's `onCommitted` hook on them, once. A budget
	 * timeout that interrupts the hook leaves the catch path awaiting this same run.
	 */
	const commitFinalWrite = async () => {
		await commitWrite();
		await runCommitHook();
	};
	let writeNotified = false;
	const notifyWriteCommitted = async (notifySignal: AbortSignal | undefined = signal) => {
		if (writeNotified) return;
		writeNotified = true;
		try {
			await notifyWorkspaceWatchedFiles(cwd, [{ filePath: documentPath, type: changeType }], notifySignal);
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
	const budgetExpired = () => budget.timeout.aborted || budget.remainingMs() === 0;
	const skippedDiagnostics = (servers?: Array<[string, ServerConfig]>): FileDiagnosticsResult | undefined => {
		if (!enableDiagnostics || servers?.length === 0) return undefined;
		const unreported = servers?.map(([name]) => name) ?? ["LSP config discovery (timed out)"];
		return {
			server: unreported.join(", "),
			messages: [],
			summary: unreportedSummary(unreported),
			errored: false,
			unreported,
		};
	};
	let minVersions: ServerVersionMap | undefined;
	/** Open document snapshots synced inline per server, even if a slower peer timed out the batch. */
	const inlineSyncedDocs = new Map<string, { info: OpenFile; version: number; minDiagnosticsVersion: number }>();
	/** Sync/save/version work the normal path does before a deferred diagnostics read. */
	const prepareDeferredDiagnostics = async (
		diagnosticsServers: Array<[string, ServerConfig]>,
		prepareSignal: AbortSignal,
	): Promise<
		| {
				minVersions?: ServerVersionMap;
				expectedDocumentVersions?: ServerVersionMap;
				unreportedServers?: ReadonlySet<string>;
		  }
		| undefined
	> => {
		const documentUri = fileToUri(documentPath);
		// If another OMP write has advanced the overlay ahead of disk, it owns diagnostics.
		const standDownForPendingWrite = () => {
			if (hasPendingDiskWrite(documentPath)) {
				throw new Error(`Deferred diagnostics skipped for ${documentPath}: write pending.`);
			}
		};
		const readTargetOrClose = async (): Promise<string> => {
			standDownForPendingWrite();
			try {
				return await readTextFromDisk(documentPath);
			} catch (err) {
				if (isEnoent(err)) {
					// Close only already-open overlays without opening a recreated file past the reload barrier.
					await Promise.allSettled(
						diagnosticsServers.map(async ([, serverConfig]) => {
							const client = await getActiveOrPendingClient(serverConfig, cwd, prepareSignal);
							if (client?.openFiles.has(documentUri)) {
								await reconcileFileFromDisk(client, documentPath, prepareSignal, false);
							}
						}),
					);
				}
				throw err;
			}
		};
		// Check for deletion before starting or waiting on other clients.
		await readTargetOrClose();
		// The created-file barrier must precede didOpen, as in the normal path.
		if (changeType === FileChangeType.Created) {
			await reloadTypeScriptProjectsAfterCreate(cwd, diagnosticsServers, prepareSignal);
		}
		// Other overlays may hold dependencies changed on disk by another tool.
		// Exclude the target so its reconciliation happens once, after the diagnostic baseline is captured.
		const failedSweepServers = await reconcileOpenOverlays(cwd, diagnosticsServers, prepareSignal, documentUri, true);
		const healthyServers = failedSweepServers.size
			? diagnosticsServers.filter(([serverName]) => !failedSweepServers.has(serverName))
			: diagnosticsServers;
		// Re-read after awaiting peers: a later write may replace or remove the target.
		await readTargetOrClose();
		if (healthyServers.length === 0) {
			return { unreportedServers: failedSweepServers };
		}
		// Capture a fresh baseline before reconciling the target on each healthy server.
		const prepareMinVersions = await captureDiagnosticVersions(cwd, healthyServers, undefined, prepareSignal);
		standDownForPendingWrite();
		const syncedSnapshots = new Map<string, { info: OpenFile; version: number }>();
		await Promise.allSettled(
			healthyServers.map(async ([serverName, serverConfig]) => {
				throwIfAborted(prepareSignal);
				standDownForPendingWrite();
				const client = await getOrCreateClient(serverConfig, cwd, undefined, prepareSignal);
				const wasOpen = client.openFiles.has(documentUri);
				const reconciled = await reconcileFileFromDisk(client, documentPath, prepareSignal);
				standDownForPendingWrite();
				const openInfo = client.openFiles.get(documentUri);
				if (openInfo) syncedSnapshots.set(serverName, { info: openInfo, version: openInfo.version });
				// Reconcile under the document lock first so any external edit during baseline
				// capture invalidates the inline snapshot; reuse the pre-sync baseline only when
				// the exact inline-synced document and version survived reconciliation unchanged.
				const inlineSnapshot = inlineSyncedDocs.get(serverName);
				if (
					wasOpen &&
					!reconciled &&
					inlineSnapshot !== undefined &&
					openInfo === inlineSnapshot.info &&
					openInfo.version === inlineSnapshot.version
				) {
					prepareMinVersions.set(serverName, inlineSnapshot.minDiagnosticsVersion);
				}
			}),
		);
		throwIfAborted(prepareSignal);
		standDownForPendingWrite();
		const expectedDocumentVersions = await captureOpenFileVersions(documentPath, cwd, healthyServers, prepareSignal);
		standDownForPendingWrite();
		await Promise.allSettled(
			healthyServers.map(async ([serverName, serverConfig]) => {
				throwIfAborted(prepareSignal);
				const snapshot = syncedSnapshots.get(serverName);
				if (!snapshot) return;
				const client = await getOrCreateClient(serverConfig, cwd, undefined, prepareSignal);
				const currentInfo = client.openFiles.get(documentUri);
				if (
					hasPendingDiskWrite(documentPath) ||
					currentInfo !== snapshot.info ||
					currentInfo.version !== snapshot.version
				) {
					return;
				}
				await notifySaved(client, documentPath, prepareSignal, true);
			}),
		);
		throwIfAborted(prepareSignal);
		standDownForPendingWrite();
		return {
			minVersions: prepareMinVersions,
			expectedDocumentVersions,
			...(failedSweepServers.size ? { unreportedServers: failedSweepServers } : {}),
		};
	};
	const commitWithoutLsp = async (servers?: Array<[string, ServerConfig]>) => {
		await commitFinalWrite();
		await notifyWriteCommitted();
		// The inline budget can expire while a shared initializer is still finishing.
		// The bytes are committed, so let the deferred channel verify them once LSP is up.
		if (deferred && enableDiagnostics && servers?.length && !deferred.signal.aborted) {
			const { lspServers } = splitServers(servers);
			void scheduleDeferredDiagnosticsFetch({
				documentPath,
				cwd,
				servers,
				minVersions,
				expectedDocumentVersions: undefined,
				waitMs: options.deferredWaitMs,
				signal: deferred.signal,
				callback: deferred.onDeferredDiagnostics,
				// This exit never reached the normal sync/save, so the delayed read needs it.
				prepare: signal => prepareDeferredDiagnostics(lspServers, signal),
			});
		}
		return { finalContent, diagnostics: skippedDiagnostics(servers) };
	};
	if (!enableFormat && !enableDiagnostics) return commitWithoutLsp();

	let config = runOptions?.preloadedConfig ?? getCachedConfig(cwd, options.sourcePolicy);
	if (!config) {
		if (budgetExpired()) return commitWithoutLsp();
		try {
			config = await getConfigAsync(cwd, budget.signal, options.sourcePolicy);
		} catch (error) {
			throwIfAborted(signal);
			if (!budget.timeout.aborted) throw error;
			return commitWithoutLsp();
		}
	}
	// Match extensions and nested root markers on the input path, as the lsp tool does.
	const servers = getServersForFile(config, dst);

	const remainingMs = budget.remainingMs();
	if (servers.length === 0 || budget.timeout.aborted || remainingMs === 0) return commitWithoutLsp(servers);
	const { lspServers, customLinterServers } = splitServers(servers);
	const useCustomFormatter = enableFormat && customLinterServers.length > 0;

	// Capture diagnostic versions BEFORE syncing to detect stale diagnostics
	// Bound client creation by the writethrough budget: a hung/broken server
	// must not add its full init wait (30s default) to every edit.
	const minVersionsPromise = enableDiagnostics
		? captureDiagnosticVersions(cwd, servers, remainingMs, budget.signal)
		: undefined;
	if (!useCustomFormatter && minVersionsPromise) {
		try {
			// Joining an existing initializer must not cancel its owner or outlive this write.
			minVersions = await untilAborted(budget.signal, minVersionsPromise);
		} catch (error) {
			throwIfAborted(signal);
			if (!budget.timeout.aborted) throw error;
			return commitWithoutLsp(servers);
		}
	}
	throwIfAborted(signal);
	if (budgetExpired()) return commitWithoutLsp(servers);
	let expectedDocumentVersions: ServerVersionMap | undefined;

	let formatter: FileFormatResult | undefined;
	let diagnostics: FileDiagnosticsResult | undefined;
	let synced = false;
	const operationSignal = budget.signal;
	const syncInlineContent = async (body: string, createMissing = true) => {
		const documentUri = fileToUri(documentPath);
		await Promise.allSettled(
			lspServers.map(async ([serverName, serverConfig]) => {
				inlineSyncedDocs.delete(serverName);
				throwIfAborted(operationSignal);
				const client = createMissing
					? await getOrCreateClient(serverConfig, cwd, undefined, operationSignal)
					: await getActiveOrPendingClient(serverConfig, cwd, operationSignal);
				if (!client) return;
				const minDiagnosticsVersion = client.diagnosticsVersion;
				await syncContent(client, documentPath, body, operationSignal);
				const info = client.openFiles.get(documentUri);
				if (info) {
					inlineSyncedDocs.set(serverName, {
						info,
						version: info.version,
						minDiagnosticsVersion,
					});
				}
			}),
		);
		throwIfAborted(operationSignal);
	};
	// The overlay leads disk from the first sync below until the write commits;
	// bar disk-reconciliation for the file so a concurrent semantic query cannot
	// revert the server to pre-write content.
	beginPendingDiskWrite(documentPath);
	try {
		await untilAborted(operationSignal, async () => {
			if (enableDiagnostics) {
				// The target overlay leads disk until commit; reconcile only other
				// open documents before computing diagnostics for the new content.
				await reconcileOpenOverlays(cwd, lspServers, operationSignal);
			}
			operationSignal.throwIfAborted();
			if (useCustomFormatter) {
				// Custom linters operate on on-disk input; the shared pre-write also
				// supports implementations that inspect the file before formatting.
				if (diskContent !== content) await writeContent(content);
				const [formattedContent, capturedVersions] = await Promise.all([
					formatContent(documentPath, content, cwd, customLinterServers, operationSignal),
					minVersionsPromise,
				]);
				operationSignal.throwIfAborted();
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
				await syncInlineContent(finalContent, enableDiagnostics);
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
				await syncInlineContent(content);

				// 2. Format in-memory via LSP
				if (enableFormat) {
					const formatted = await formatContent(documentPath, content, cwd, lspServers, operationSignal);
					operationSignal.throwIfAborted();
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
					await syncInlineContent(finalContent);
				}

				operationSignal.throwIfAborted();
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
		// Abort races the LSP task, not the disk write it may already have started.
		// Wait for that write's outcome before deciding whether the hook is owed.
		if (pendingWrite) await pendingWrite.catch(() => {});
		if (signal?.aborted) {
			try {
				await runCommitHook();
			} finally {
				throwIfAborted(signal);
			}
		}
		// The commit (and its hook) precedes the late fetch below, so that fetch
		// cannot lint the file before the bytes and their metadata are final.
		await commitFinalWrite();
		if (budget.timeout.aborted) formatter = undefined;
		// The write above committed even though the operation budget elapsed:
		// announce it on the caller's signal — the dead `operationSignal` would
		// abort the notify before it ever reaches the server.
		await notifyWriteCommitted();
	} finally {
		endPendingDiskWrite(documentPath);
	}

	// Retry only after releasing this write's own mark; another write may still own the overlay.
	if (!synced && budget.timeout.aborted && deferred && !deferred.signal.aborted && enableDiagnostics) {
		void scheduleDeferredDiagnosticsFetch({
			documentPath,
			cwd,
			servers,
			minVersions,
			expectedDocumentVersions,
			waitMs: options.deferredWaitMs,
			signal: deferred.signal,
			callback: deferred.onDeferredDiagnostics,
			// The timeout interrupted the normal sync/save; finish it for the late read.
			prepare: signal => prepareDeferredDiagnostics(lspServers, signal),
		});
	}

	if (synced && enableDiagnostics && !budgetExpired()) {
		diagnostics = await fetchDiagnosticsWithDeferral({
			dst,
			documentPath,
			cwd,
			servers,
			minVersions,
			expectedDocumentVersions,
			transformDiagnostics: options.transformDiagnostics,
			deferredWaitMs: options.deferredWaitMs,
			deferred,
			signal: operationSignal,
		});
		throwIfAborted(signal);
	}
	if (!diagnostics && budgetExpired()) diagnostics = skippedDiagnostics(servers);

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
	// Share one discovery attempt across the flush so a slow provider never multiplies
	// the timeout by batch size, while giving each entry its own formatting/diagnostics budget.
	let preloadedConfig: LspConfig | undefined;
	let discoveryBudget: WritethroughBudget | undefined;
	if (options.enableFormat || options.enableDiagnostics) {
		preloadedConfig = getCachedConfig(cwd, options.sourcePolicy);
		if (!preloadedConfig) {
			discoveryBudget = createWritethroughBudget(signal);
			try {
				preloadedConfig = await getConfigAsync(cwd, discoveryBudget.signal, options.sourcePolicy);
			} catch (error) {
				throwIfAborted(signal);
				if (!discoveryBudget.timeout.aborted) throw error;
			}
		}
	}
	const discoveryTimedOut = !preloadedConfig && discoveryBudget?.timeout.aborted === true;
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
		const entryBudget = discoveryTimedOut && discoveryBudget ? discoveryBudget : createWritethroughBudget(signal);
		const diag = await runLspWritethrough(
			entry.dst,
			content,
			cwd,
			options,
			entry.changeType,
			entryBudget,
			signal,
			entry.file,
			deferredInner,
			// Earlier entries ran their own calls' hooks when those calls wrote them.
			{
				contentAlreadyWritten: true,
				onCommitted: entry.dst === requestedDst ? onCommitted : undefined,
				preloadedConfig,
			},
		);
		finalContents.set(entry.dst, diag.finalContent);
		if (entry.dst === requestedDst && diag.formatted) {
			requestedFormatted = true;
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
				createWritethroughBudget(signal),
				signal,
				file,
				deferredInner,
				{ onCommitted },
			);
			bundle?.finalize(diagnostics.diagnostics);
			throwIfAborted(signal);
			return diagnostics;
		}

		// File commits are never deferred: the batch owns only LSP post-processing,
		// so a later flush cannot replay an obsolete whole-file snapshot.
		try {
			throwIfAborted(signal);
			await writeFileWithFallback(dst, content, file);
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
		state.entries.set(dst, { dst, file, changeType, content });
		if (!batch.flush) {
			// The flush formats and diagnoses this entry after this call returns, so
			// these bytes are the call's result: run its hook on them now.
			await onCommitted?.(content);
			throwIfAborted(signal);
			return { finalContent: content };
		}
		writethroughBatches.delete(batch.id);
		let committed: Promise<void> | undefined;
		const commit = onCommitted
			? (bytes: string) => (committed ??= Promise.resolve().then(() => onCommitted(bytes)))
			: undefined;
		try {
			const result = await flushWritethroughBatch(
				Array.from(state.entries.values()),
				dst,
				cwd,
				state.options,
				signal,
				getDeferred,
				commit,
			);
			throwIfAborted(signal);
			return result;
		} catch (error) {
			// The requested file is already on disk even if the flush never reached it.
			if (signal?.aborted) {
				try {
					await commit?.(content);
				} finally {
					throwIfAborted(signal);
				}
			}
			throw error;
		}
	};
}
