import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { $, type BunFile } from "bun";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { createLspWritethrough } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import * as lspDiagnostics from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import * as lspUtils from "@oh-my-pi/pi-coding-agent/lsp/utils";
import {
	formatContent,
	getDiagnosticsForFile,
	INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS,
} from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import {
	type Diagnostic,
	FileChangeType,
	type LinterClient,
	type LspClient,
	type ServerConfig,
} from "@oh-my-pi/pi-coding-agent/lsp/types";
import { EquivalentUriMap, fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { DeferredDiagnosticsEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { type FileDiagnosticsResult, FileFormatResult } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { type ptree, TempDir } from "@oh-my-pi/pi-utils";

const TEST_SERVER: ServerConfig = { command: "test-lsp", fileTypes: ["ts"], rootMarkers: [] };
const FORMATTED = "export const value = 1;\n";
const UNFORMATTED = "export const value=1\n";
const TYPE_ERROR = "export const value: number = 'x';\n";

function createFormatter(format: LinterClient["format"], lint: LinterClient["lint"] = async () => []): ServerConfig {
	return {
		command: "test-formatter",
		fileTypes: ["ts"],
		rootMarkers: [],
		createClient: () => ({ format, lint }),
	};
}

function createDiagnostic(message: string, code?: number): Diagnostic {
	const diagnostic: Diagnostic = {
		message,
		severity: 1,
		range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
	};
	if (code !== undefined) diagnostic.code = code;
	return diagnostic;
}

function createClient(cwd: string, config: ServerConfig): LspClient {
	return {
		name: "test-lsp",
		cwd,
		config,
		proc: {} as ptree.ChildProcess<"pipe">,
		requestId: 0,
		diagnostics: new EquivalentUriMap(),
		publishedDiagnostics: new Map(),
		pulledDiagnostics: new Map(),
		diagnosticsVersion: 0,
		openFiles: new Map(),
		pendingRequests: new Map(),
		isReading: false,
		status: "ready",
		lastActivity: Date.now(),
		startedAt: Date.now(),
		writeQueue: Promise.resolve(),
		activeProgressTokens: new Map(),
		projectLoaded: Promise.resolve(),
		resolveProjectLoaded: () => {},
	};
}

function publishDiagnostics(client: LspClient, uri: string, diagnostics: Diagnostic[], version: number | null): void {
	client.diagnostics.set(uri, { diagnostics, version });
	client.diagnosticsVersion += 1;
}

function openFile(client: LspClient, uri: string): void {
	client.openFiles.set(uri, { version: 1, languageId: "typescript", lastUsedAt: Date.now() });
}

/**
 * Deterministic virtual clock that drives the production diagnostics poll/settle
 * loop and the inline-vs-deferred race without any real wall-clock waiting.
 *
 * The writethrough's only time sources are `Bun.sleep` (100ms poll interval,
 * 500ms inline budget) and `Date.now()` (poll-loop deadline + settle window).
 * {@link installVirtualTime} routes both through this clock: each `Bun.sleep(ms)`
 * advances virtual time by `ms` (firing any publish callbacks that come due) and
 * resolves on the microtask queue, so the loop spins to completion instantly and
 * `Date.now()` math stays consistent with the same advancing time. Server
 * publishes are scheduled on the clock via {@link VirtualClock.in}, so the loop's
 * own advancing drives exactly when fresh/stale diagnostics become visible.
 */
class VirtualClock {
	now = Date.now();
	#seq = 0;
	#events: Array<{ at: number; seq: number; fn: () => void }> = [];
	/** Schedule `fn` to fire `delay` ms from the current virtual time. */
	in(delay: number, fn: () => void): void {
		this.#events.push({ at: this.now + delay, seq: this.#seq++, fn });
	}
	/** Advance virtual time by `ms`, firing every due callback in scheduled order. */
	advance(ms: number): void {
		const target = this.now + ms;
		this.#events.sort((a, b) => a.at - b.at || a.seq - b.seq);
		while (this.#events.length > 0 && this.#events[0]!.at <= target) {
			const ev = this.#events.shift()!;
			this.now = Math.max(this.now, ev.at);
			ev.fn();
		}
		this.now = target;
	}
}

/** Replace real time with a virtual clock for the test; `vi.restoreAllMocks()` in afterEach restores it. */
function installVirtualTime(): VirtualClock {
	const clock = new VirtualClock();
	vi.spyOn(Date, "now").mockImplementation(() => clock.now);
	vi.spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
		clock.advance(ms);
		return Promise.resolve();
	}) as typeof Bun.sleep);
	return clock;
}

/** Points file lookup at `servers` and stubs workspace watched-file notifications. */
function mockServers(servers: Array<[string, ServerConfig]>) {
	vi.spyOn(lspConfig, "loadConfigAsync").mockResolvedValue({ servers: {}, idleTimeoutMs: undefined });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue(servers);
	return vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
}

/** A ready test-lsp client for every file, whose sync opens the document (version 1) or, with `bump`, re-versions it. */
function mockLspServer(cwd: string, onSave: (client: LspClient, uri: string) => void, bump = false): LspClient {
	const client = createClient(cwd, TEST_SERVER);
	mockServers([["test-lsp", TEST_SERVER]]);
	vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
	vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, filePath, content) => {
		const uri = fileToUri(filePath);
		const open = mockClient.openFiles.get(uri);
		if (bump) mockClient.diagnostics.delete(uri);
		if (bump && open) {
			open.version += 1;
			open.syncedHash = Bun.hash(content);
		} else {
			openFile(mockClient, uri);
			const opened = mockClient.openFiles.get(uri);
			if (opened) opened.syncedHash = Bun.hash(content);
		}
	});
	// Deferred preparation reconciles from disk; route it through the mocked sync.
	vi.spyOn(lspClient, "reconcileFileFromDisk").mockImplementation(async (mockClient, filePath) => {
		if (lspClient.hasPendingDiskWrite(filePath)) return false;
		const uri = fileToUri(filePath);
		const open = mockClient.openFiles.get(uri);
		const content = await Bun.file(filePath).text();
		if (lspClient.hasPendingDiskWrite(filePath)) return false;
		if (open && open.syncedHash === Bun.hash(content)) return false;
		await lspClient.syncContent(mockClient, filePath, content);
		return open !== undefined;
	});
	vi.spyOn(lspClient, "notifySaved").mockImplementation(async (mockClient, filePath) => {
		onSave(mockClient, fileToUri(filePath));
	});
	return client;
}

/** A deferred-diagnostics handle whose late delivery resolves `late`. */
function deferred() {
	const late = Promise.withResolvers<FileDiagnosticsResult>();
	const handle = {
		onDeferredDiagnostics: (diagnostics: FileDiagnosticsResult) => late.resolve(diagnostics),
		signal: new AbortController().signal,
		finalize: () => {},
	};
	return { late: late.promise, start: () => handle };
}

/** Expire the writethrough's 5s budget while the initializer capture is pending; returns a real timeout helper. */
function expireBudgetDuringCapture() {
	const budgetTimeout = new AbortController();
	const realTimeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) =>
		ms === 5_000 ? budgetTimeout.signal : realTimeout(ms)) as typeof AbortSignal.timeout);
	const stalled = Promise.withResolvers<never>();
	const realCapture = lspDiagnostics.captureDiagnosticVersions;
	let calls = 0;
	vi.spyOn(lspDiagnostics, "captureDiagnosticVersions").mockImplementation((...args) => {
		calls += 1;
		if (calls === 1) {
			budgetTimeout.abort();
			return stalled.promise;
		}
		return realCapture(...args);
	});
	return realTimeout;
}

/** Await a deferred delivery, failing instead of hanging when it never arrives. */
function awaitDeferred(late: Promise<FileDiagnosticsResult>, realTimeout: typeof AbortSignal.timeout) {
	const watchdog = Promise.withResolvers<never>();
	realTimeout(1_000).addEventListener("abort", () => watchdog.reject(new Error("no deferred diagnostics")), {
		once: true,
	});
	return Promise.race([late, watchdog.promise]);
}

const hasMessage = (messages: string[] | undefined, part: string) => messages?.some(m => m.includes(part)) ?? false;

describe("LSP diagnostics freshness", () => {
	let tempDir: TempDir;
	let cwd: string;
	const file = (name: string) => path.join(cwd, name);

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-lsp-freshness-");
		cwd = tempDir.path();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	const writethroughOf = (enableFormat: boolean, enableDiagnostics: boolean) =>
		createLspWritethrough(cwd, { enableFormat, enableDiagnostics });

	it("reports a server cut off by the writethrough deadline even if another reports clean", async () => {
		const hung = Promise.withResolvers<Diagnostic[]>();
		const clean = vi.fn(async () => []);
		const slow = vi.fn(() => hung.promise);
		mockServers([
			["clean", createFormatter(async (_file, content) => content, clean)],
			["slow", createFormatter(async (_file, content) => content, slow)],
		]);
		const dst = file("partially-verified.ts");
		try {
			const result = await writethroughOf(false, true)(dst, FORMATTED);
			expect(clean).toHaveBeenCalledTimes(1);
			expect(slow).toHaveBeenCalledTimes(1);
			expect(await Bun.file(dst).text()).toBe(FORMATTED);
			expect(result.diagnostics).toMatchObject({
				server: "clean, slow",
				messages: [],
				unreported: ["slow"],
				summary: "no diagnostics report yet from slow",
			});
		} finally {
			hung.resolve([]);
		}
	}, 8_000);

	it("does not report a batch as clean when the second file's server cannot initialize before the deadline", async () => {
		const clean = vi.fn(async () => []);
		const slowServer = { ...TEST_SERVER, command: "slow-lsp" };
		mockServers([]);
		vi.spyOn(lspConfig, "getServersForFile").mockImplementation((_config, dst) =>
			dst === file("first.ts")
				? [["clean", createFormatter(async (_file, content) => content, clean)]]
				: [["slow-lsp", slowServer]],
		);
		const budget = new AbortController();
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async (_config, _cwd, _timeout, signal) => {
			budget.abort(new DOMException("Writethrough deadline", "TimeoutError"));
			signal?.throwIfAborted();
			throw new Error("Expected the batch's deadline to abort server initialization");
		});

		const write = writethroughOf(false, true);
		const id = crypto.randomUUID();
		const first = file("first.ts");
		const second = file("second.ts");
		await write(first, FORMATTED, undefined, undefined, { id, flush: false });
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(budget.signal);
		const result = await write(second, TYPE_ERROR, undefined, undefined, { id, flush: true });

		expect(clean).toHaveBeenCalledWith(first, expect.any(AbortSignal));
		expect(await Bun.file(second).text()).toBe(TYPE_ERROR);
		expect(result.diagnostics).toMatchObject({
			server: "clean, slow-lsp",
			messages: [],
			unreported: ["slow-lsp"],
			summary: "no diagnostics report yet from slow-lsp",
		});
	});

	it("announces watched-file creates without starting a server when write-time features are disabled", async () => {
		const cases: Array<[name: string, servers: Array<[string, ServerConfig]>]> = [
			["probe.module.scss", []],
			["plain.ts", [["test-lsp", TEST_SERVER]]],
		];
		for (const [name, servers] of cases) {
			const notify = mockServers(servers);
			const getOrCreate = vi
				.spyOn(lspClient, "getOrCreateClient")
				.mockRejectedValue(new Error("disabled write-time LSP features must not start a server"));
			const filePath = file(name);
			const result = await writethroughOf(false, false)(filePath, FORMATTED);
			expect(result.finalContent).toBe(FORMATTED);
			expect(await Bun.file(filePath).text()).toBe(FORMATTED);
			expect(notify).toHaveBeenCalledWith(cwd, [{ filePath, type: FileChangeType.Created }], undefined);
			expect(lspConfig.loadConfigAsync).not.toHaveBeenCalled();
			expect(getOrCreate).not.toHaveBeenCalled();
			vi.restoreAllMocks();
		}
	});

	it("formats with a custom formatter without cold-starting a server, and reports a rejected one", async () => {
		mockServers([
			["test-lsp", TEST_SERVER],
			["formatter", createFormatter(async () => FORMATTED)],
		]);
		const getOrCreate = vi
			.spyOn(lspClient, "getOrCreateClient")
			.mockRejectedValue(new Error("format-only writes must not cold-start an LSP server"));
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(undefined);
		const sync = vi.spyOn(lspClient, "syncContent").mockResolvedValue();
		const notifySaved = vi.spyOn(lspClient, "notifySaved").mockResolvedValue();
		const result = await writethroughOf(true, false)(file("formatted.ts"), UNFORMATTED);
		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FORMATTED);
		expect(await Bun.file(file("formatted.ts")).text()).toBe(FORMATTED);
		expect(getOrCreate).not.toHaveBeenCalled();
		expect(sync).not.toHaveBeenCalled();
		expect(notifySaved).not.toHaveBeenCalled();

		vi.restoreAllMocks();
		mockServers([
			[
				"broken-formatter",
				createFormatter(async () => {
					throw new Error("formatter crashed");
				}),
			],
		]);
		const failed = await writethroughOf(true, false)(file("format-failure.ts"), UNFORMATTED);
		expect(failed?.diagnostics?.formatter).toBe(FileFormatResult.FAILED);
		expect(await Bun.file(file("format-failure.ts")).text()).toBe(UNFORMATTED);
	});

	it("keeps an earlier formatter failure when a later server is unsupported", async () => {
		const failedClient = createClient(cwd, { ...TEST_SERVER, command: "capable" });
		failedClient.serverCapabilities = { documentFormattingProvider: true };
		const unsupportedClient = createClient(cwd, { ...TEST_SERVER, command: "unsupported" });
		unsupportedClient.serverCapabilities = {};
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async config =>
			config.command === "capable" ? failedClient : unsupportedClient,
		);
		const sendRequest = vi.spyOn(lspClient, "sendRequest").mockRejectedValue(new Error("formatter crashed"));
		const failed = await formatContent(file("failed.ts"), UNFORMATTED, cwd, [
			["capable", failedClient.config],
			["unsupported", unsupportedClient.config],
		]);
		const unsupported = await formatContent(file("unsupported.ts"), UNFORMATTED, cwd, [
			["unsupported", unsupportedClient.config],
		]);
		expect(failed).toEqual({ content: UNFORMATTED, failed: true, unsupported: false });
		expect(unsupported).toEqual({ content: UNFORMATTED, failed: false, unsupported: true });
		expect(sendRequest).toHaveBeenCalledTimes(1);
	});

	it("prefers a dedicated isLinter formatter over a co-located type-checker for formatting", async () => {
		// Regression for #12774: tsserver and a formatter-only server (efm-langserver → prettier) both claim `.ts`
		// and advertise documentFormattingProvider; the formatter must win despite the type-checker-first order.
		const tsserverConfig: ServerConfig = {
			command: "typescript-language-server",
			fileTypes: ["ts"],
			rootMarkers: [],
		};
		const formatterConfig: ServerConfig = {
			command: "efm-prettier",
			fileTypes: ["ts"],
			rootMarkers: [],
			isLinter: true,
		};
		const tsserver = createClient(cwd, tsserverConfig);
		const formatter = createClient(cwd, formatterConfig);
		for (const client of [tsserver, formatter]) client.serverCapabilities = { documentFormattingProvider: true };
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async config =>
			config.command === "efm-prettier" ? formatter : tsserver,
		);
		const sendRequest = vi.spyOn(lspClient, "sendRequest").mockImplementation((async (client: LspClient) => {
			const newText = client === formatter ? "const a = 'x'\n" : 'const a = "x";\n';
			return [{ range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, newText }];
		}) as typeof lspClient.sendRequest);

		const result = await formatContent(file("app.ts"), 'const a = "x";\n', cwd, [
			["typescript-language-server", tsserverConfig],
			["efm-prettier", formatterConfig],
		]);
		expect(result).toEqual({ content: "const a = 'x'\n", failed: false, unsupported: false });
		// Only the winning formatter is queried.
		expect(sendRequest).toHaveBeenCalledTimes(1);
		expect(sendRequest.mock.calls[0]?.[0]).toBe(formatter);
	});

	it.each([
		{ name: "an already-running", pending: false },
		{ name: "an already-starting", pending: true },
	])(
		"keeps $name LSP client synchronized after custom formatting without cold-starting another",
		async ({ pending }) => {
			const filePath = file("formatted.ts");
			const client = createClient(cwd, TEST_SERVER);
			const starting = Promise.withResolvers<LspClient | undefined>();
			if (!pending) starting.resolve(client);
			mockServers([
				["test-lsp", TEST_SERVER],
				["formatter", createFormatter(async () => FORMATTED)],
			]);
			const getOrCreate = vi.spyOn(lspClient, "getOrCreateClient");
			const getActiveOrPending = vi
				.spyOn(lspClient, "getActiveOrPendingClient")
				.mockImplementation(async () => starting.promise);
			const sync = vi.spyOn(lspClient, "syncContent").mockResolvedValue();
			const notifySaved = vi.spyOn(lspClient, "notifySaved").mockResolvedValue();

			const writing = writethroughOf(true, false)(filePath, UNFORMATTED);
			if (pending) {
				await Bun.sleep(0);
				expect(sync).not.toHaveBeenCalled();
				starting.resolve(client);
			}
			await writing;
			expect(getOrCreate).not.toHaveBeenCalled();
			if (pending) {
				for (const nth of [1, 2]) {
					expect(getActiveOrPending).toHaveBeenNthCalledWith(nth, TEST_SERVER, cwd, expect.any(AbortSignal));
				}
			}
			expect(sync).toHaveBeenCalledWith(client, filePath, FORMATTED, expect.any(AbortSignal));
			expect(notifySaved).toHaveBeenCalledWith(client, filePath, expect.any(AbortSignal));
		},
	);

	it("starts cold diagnostic initialization before custom formatting completes", async () => {
		const filePath = file("formatted.ts");
		const client = createClient(cwd, TEST_SERVER);
		const init = Promise.withResolvers<LspClient>();
		let initStarted = false;
		installVirtualTime();
		mockServers([
			["test-lsp", TEST_SERVER],
			[
				"formatter",
				createFormatter(async () => {
					expect(initStarted).toBe(true);
					init.resolve(client);
					return FORMATTED;
				}),
			],
		]);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(() => {
			initStarted = true;
			return init.promise;
		});
		vi.spyOn(lspClient, "syncContent").mockImplementation(async mockClient =>
			openFile(mockClient, fileToUri(filePath)),
		);
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async mockClient => {
			publishDiagnostics(mockClient, fileToUri(filePath), [], 1);
		});

		const result = await writethroughOf(true, true)(filePath, UNFORMATTED);
		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FORMATTED);
		expect(result?.diagnostics?.messages).toEqual([]);
		expect(await Bun.file(filePath).text()).toBe(FORMATTED);
	});

	it("does not report a formatted write as clean when its diagnostics server never answered", async () => {
		installVirtualTime();
		// The server formats the file but never publishes diagnostics for it.
		const client = mockLspServer(cwd, () => {});
		client.serverCapabilities = { documentFormattingProvider: true };
		vi.spyOn(lspClient, "sendRequest").mockResolvedValue([
			{ range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, newText: FORMATTED },
		]);
		const result = await writethroughOf(true, true)(file("formatted.ts"), UNFORMATTED);
		expect(result?.diagnostics?.formatter).toBe(FileFormatResult.FORMATTED);
		expect(result?.diagnostics?.summary).not.toBe("OK");
	});

	it("announces batched sibling writes before syncing the diagnostic target", async () => {
		const tsPath = file("probe.tsx");
		const events: string[] = [];
		const notifySignals: Array<AbortSignal | undefined> = [];
		mockLspServer(cwd, (client, uri) =>
			publishDiagnostics(client, uri, [], client.openFiles.get(uri)?.version ?? null),
		);
		vi.spyOn(lspConfig, "getServersForFile").mockImplementation((_config, filePath) =>
			filePath.endsWith(".module.scss") ? [] : [["test-lsp", TEST_SERVER]],
		);
		vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockImplementation(async (_cwd, changes, notifySignal) => {
			notifySignals.push(notifySignal);
			for (const change of changes) events.push(`watched:${path.basename(change.filePath)}:${change.type}`);
		});
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (client, filePath) => {
			events.push(`sync:${path.basename(filePath)}`);
			openFile(client, fileToUri(filePath));
		});

		const writethrough = writethroughOf(false, true);
		await writethrough(file("probe.module.scss"), ".section {}\n", undefined, undefined, {
			id: "batch",
			flush: false,
		});
		const result = await writethrough(tsPath, 'import styles from "./probe.module.scss";\n', undefined, undefined, {
			id: "batch",
			flush: true,
		});
		expect(result.diagnostics?.summary).toBe("no issues");
		expect(events[0]).toBe(`watched:probe.module.scss:${FileChangeType.Created}`);
		expect(notifySignals.some(signal => signal instanceof AbortSignal)).toBe(true);
		expect(events).toContain("sync:probe.tsx");
	});

	it("suppresses stale write diagnostics until the matching document version arrives", async () => {
		const filePath = file("example.ts");
		const clock = installVirtualTime();
		const client = mockLspServer(
			cwd,
			(mockClient, uri) => {
				clock.in(10, () => publishDiagnostics(mockClient, uri, [createDiagnostic("stale error")], null));
				clock.in(150, () =>
					publishDiagnostics(mockClient, uri, [], mockClient.openFiles.get(uri)?.version ?? null),
				);
			},
			true,
		);
		openFile(client, fileToUri(filePath));
		const result = await writethroughOf(false, true)(filePath, "export const value = 2;\n");
		expect(result?.diagnostics).toMatchObject({ messages: [], summary: "OK", errored: false });
		expect(await Bun.file(filePath).text()).toBe("export const value = 2;\n");
	});

	it("settles on the latest unversioned publish when the server never echoes a version", async () => {
		const filePath = file("example.ts");
		const clock = installVirtualTime();
		const client = mockLspServer(
			cwd,
			(mockClient, uri) => {
				clock.in(10, () => publishDiagnostics(mockClient, uri, [createDiagnostic("stale error")], null));
				clock.in(150, () => publishDiagnostics(mockClient, uri, [createDiagnostic("real error")], null));
			},
			true,
		);
		openFile(client, fileToUri(filePath));
		const result = await writethroughOf(false, true)(filePath, TYPE_ERROR);
		expect(result?.diagnostics?.errored).toBe(true);
		expect(hasMessage(result?.diagnostics?.messages, "real error")).toBe(true);
		expect(hasMessage(result?.diagnostics?.messages, "stale error")).toBe(false);
	});

	it("defers an empty unversioned cold-server publish until analysis finishes", async () => {
		const clock = installVirtualTime();
		// Let diagnostic polls advance the clock; a racing 500ms timeout must not
		// skip past the 250ms settle window before the poll loop observes it.
		vi.spyOn(Bun, "sleep").mockImplementation(((ms: number) => {
			if (ms === INLINE_DIAGNOSTICS_WAIT_TIMEOUT_MS) {
				const timeout = Promise.withResolvers<void>();
				clock.in(ms, timeout.resolve);
				return timeout.promise;
			}
			clock.advance(ms);
			return Promise.resolve();
		}) as typeof Bun.sleep);
		mockLspServer(cwd, (client, uri) => {
			clock.in(10, () => publishDiagnostics(client, uri, [], null));
			clock.in(700, () => publishDiagnostics(client, uri, [createDiagnostic("completed analysis error")], null));
		});
		const { late, start } = deferred();
		const inline = await writethroughOf(false, true)(
			file("cold.ts"),
			TYPE_ERROR,
			undefined,
			undefined,
			undefined,
			start,
		);
		expect(inline.diagnostics).toBeUndefined();
		const lateResult = await late;
		expect(lateResult.errored).toBe(true);
		expect(hasMessage(lateResult.messages, "completed analysis error")).toBe(true);
	});

	it("matches published diagnostics when the server renormalizes the document URI", async () => {
		const clock = installVirtualTime();
		mockLspServer(cwd, (client, uri) => {
			const serverUri = uri.replace("/renormalized.ts", "/%72enormalized.ts");
			clock.in(10, () => publishDiagnostics(client, serverUri, [createDiagnostic("renormalized URI error")], 1));
		});
		const result = await writethroughOf(false, true)(file("renormalized.ts"), "export const value = missing;\n");
		expect(result?.diagnostics?.errored).toBe(true);
		expect(hasMessage(result?.diagnostics?.messages, "renormalized URI error")).toBe(true);
	});

	it("matches Windows drive-letter case and percent-encoding differences", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platformDescriptor) throw new Error("process.platform descriptor is unavailable");
		Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
		try {
			const diagnostics = new EquivalentUriMap<string>();
			diagnostics.set("file:///c%3A/Users/serge/doc.md", "published");
			expect(diagnostics.get("file:///C:/Users/serge/doc.md")).toBe("published");
		} finally {
			Object.defineProperty(process, "platform", platformDescriptor);
		}
	});

	it("returns completed pull diagnostics inside the inline write window", async () => {
		const filePath = file("pull-only.ts");
		const client = mockLspServer(cwd, () => {}, true);
		openFile(client, fileToUri(filePath));
		client.serverCapabilities = { diagnosticProvider: true };
		vi.spyOn(lspClient, "sendRequest").mockResolvedValue({ kind: "full", items: [createDiagnostic("pull error")] });
		const onDeferredDiagnostics = vi.fn();
		const deferredController = new AbortController();
		const handle = { onDeferredDiagnostics, signal: deferredController.signal, finalize: () => {} };

		const inline = await writethroughOf(false, true)(
			filePath,
			TYPE_ERROR,
			undefined,
			undefined,
			undefined,
			() => handle,
		);
		deferredController.abort();
		expect(inline?.diagnostics?.errored).toBe(true);
		expect(hasMessage(inline?.diagnostics?.messages, "pull error")).toBe(true);
		expect(onDeferredDiagnostics).not.toHaveBeenCalled();
	});

	it("returns promptly and delivers diagnostics via the deferred channel when the server is slow", async () => {
		const filePath = file("example.ts");
		const clock = installVirtualTime();
		// Publish far past the 500ms inline budget so the writethrough deterministically defers.
		const client = mockLspServer(
			cwd,
			(mockClient, uri) => {
				clock.in(2000, () => publishDiagnostics(mockClient, uri, [createDiagnostic("deferred error")], null));
			},
			true,
		);
		openFile(client, fileToUri(filePath));
		const { late, start } = deferred();
		const inline = await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		// The result carries the committed bytes while diagnostics arrive later via the deferred channel.
		expect(inline.finalContent).toBe(TYPE_ERROR);
		const lateResult = await late;
		expect(lateResult.errored).toBe(true);
		expect(hasMessage(lateResult.messages, "deferred error")).toBe(true);
		expect(await Bun.file(filePath).text()).toBe(TYPE_ERROR);
	});

	it("hands a budget-expired initializer off to the deferred channel", async () => {
		const filePath = file("budget-initializer.ts");
		const clock = installVirtualTime();
		mockLspServer(
			cwd,
			(client, uri) => {
				clock.in(2_000, () => publishDiagnostics(client, uri, [createDiagnostic("late initializer error")], null));
			},
			true,
		);
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		const inline = await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		expect(inline.diagnostics?.unreported).toEqual(["test-lsp"]);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "late initializer error")).toBe(true);
		expect(await Bun.file(filePath).text()).toBe(TYPE_ERROR);
	});

	it("keeps the cold-publish version for deferred early-exit diagnostics", async () => {
		const filePath = file("early-exit-cold.ts");
		const clock = installVirtualTime();
		mockLspServer(cwd, (client, uri) => {
			clock.in(10, () => publishDiagnostics(client, uri, [], null));
			clock.in(700, () => publishDiagnostics(client, uri, [createDiagnostic("completed early-exit error")], null));
		});
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		const inline = await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		expect(inline.diagnostics?.unreported).toEqual(["test-lsp"]);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(lateResult.errored).toBe(true);
		expect(hasMessage(lateResult.messages, "completed early-exit error")).toBe(true);
	});

	it("reloads TypeScript projects before opening a created file on the early exit", async () => {
		const filePath = file("early-exit-created.ts");
		const clock = installVirtualTime();
		const order: string[] = [];
		const client = mockLspServer(cwd, (mockClient, uri) => {
			order.push("save");
			clock.in(10, () => publishDiagnostics(mockClient, uri, [createDiagnostic("created file error")], null));
		});
		client.serverCapabilities = {
			executeCommandProvider: { commands: ["typescript.tsserverRequest"] },
		};
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_client, method) => {
			if (method === "workspace/executeCommand") order.push("reload");
			return { success: true };
		});
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await awaitDeferred(late, realTimeout);
		expect(order.slice(0, 2)).toEqual(["reload", "save"]);
	});

	it("does not start custom linters during deferred early-exit version capture", async () => {
		const filePath = file("early-exit-linter.ts");
		const clock = installVirtualTime();
		mockLspServer(cwd, (client, uri) => {
			clock.in(10, () => publishDiagnostics(client, uri, [createDiagnostic("linter path error")], null));
		});
		const linter: ServerConfig = {
			command: "test-biome",
			fileTypes: ["ts"],
			rootMarkers: [],
			createClient: () => ({ format: async content => content, lint: async () => [] }),
		};
		mockServers([
			["biome", linter],
			["test-lsp", TEST_SERVER],
		]);
		const create = lspClient.getOrCreateClient as Mock<typeof lspClient.getOrCreateClient>;
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await awaitDeferred(late, realTimeout);
		expect(create.mock.calls.some(([config]) => config === linter)).toBe(false);
	});

	it("reconciles other open documents before deferred early-exit diagnostics", async () => {
		const filePath = file("early-exit-reconcile.ts");
		const clock = installVirtualTime();
		const client = mockLspServer(cwd, (mockClient, uri) => {
			clock.in(10, () => publishDiagnostics(mockClient, uri, [createDiagnostic("reconciled error")], null));
		});
		openFile(client, fileToUri(file("dep.ts")));
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		const reconcile = vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockResolvedValue(0);
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await awaitDeferred(late, realTimeout);
		expect(reconcile).toHaveBeenCalledWith(client, expect.anything(), fileToUri(filePath));
	});

	it("prepares deferred diagnostics after a mid-flow budget timeout", async () => {
		const filePath = file("catch-prepare.ts");
		const clock = installVirtualTime();
		const client = mockLspServer(cwd, (mockClient, uri) => {
			clock.in(10, () => publishDiagnostics(mockClient, uri, [createDiagnostic("catch error")], null));
		});
		client.serverCapabilities = { executeCommandProvider: { commands: ["typescript.tsserverRequest"] } };
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockResolvedValue(0);
		const budgetTimeout = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) =>
			ms === 5_000 ? budgetTimeout.signal : realTimeout(ms)) as typeof AbortSignal.timeout);
		let interrupted = false;
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_client, method) => {
			if (method === "workspace/executeCommand" && !interrupted) {
				interrupted = true;
				budgetTimeout.abort();
				throw new Error("budget");
			}
			return { success: true };
		});

		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "catch error")).toBe(true);
	});

	it("syncs current disk bytes when the target changed before deferred preparation", async () => {
		const filePath = file("deferred-changed.ts");
		const clock = installVirtualTime();
		const client = mockLspServer(cwd, (mockClient, uri) => {
			clock.in(10, () => publishDiagnostics(mockClient, uri, [createDiagnostic("changed error")], null));
		});
		const sync = lspClient.syncContent as Mock<typeof lspClient.syncContent>;
		const gate = Promise.withResolvers<void>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockImplementation(() => gate.promise.then(() => 0));
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const newer = "export const value: number = 1;\n";
		await Bun.write(filePath, newer);
		gate.resolve();
		await awaitDeferred(late, realTimeout);
		const synced = sync.mock.calls.filter(([, file]) => file === filePath).map(([, , content]) => content);
		expect(synced).toContain(newer);
	});

	it("does not reopen a deleted target during deferred preparation", async () => {
		const filePath = file("deferred-deleted.ts");
		const realSleep = Bun.sleep.bind(Bun);
		const clock = installVirtualTime();
		const client = mockLspServer(cwd, (mockClient, uri) => {
			clock.in(10, () => publishDiagnostics(mockClient, uri, [createDiagnostic("deleted error")], null));
		});
		const sync = lspClient.syncContent as Mock<typeof lspClient.syncContent>;
		const gate = Promise.withResolvers<void>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockImplementation(() => gate.promise.then(() => 0));
		expireBudgetDuringCapture();
		const { start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await fs.promises.rm(filePath);
		gate.resolve();
		await realSleep(25);
		expect(sync.mock.calls.some(([, file]) => file === filePath)).toBe(false);
	});

	it("ignores a warm pre-write report in deferred early-exit diagnostics", async () => {
		const filePath = file("deferred-warm.ts");
		const clock = installVirtualTime();
		const client = mockLspServer(cwd, (mockClient, uri) => {
			clock.in(700, () => publishDiagnostics(mockClient, uri, [createDiagnostic("warm baseline error")], null));
		});
		client.startedAt = Date.now() - 60_000;
		publishDiagnostics(client, fileToUri(filePath), [], null);
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "warm baseline error")).toBe(true);
	});

	it.skipIf(process.platform === "win32")("rejects a FIFO target during deferred preparation", async () => {
		const filePath = file("deferred-fifo.ts");
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = mockLspServer(cwd, () => {});
		const sync = lspClient.syncContent as Mock<typeof lspClient.syncContent>;
		const enteredSweep = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const realRead = lspUtils.readTextFromDisk;
		let postGateError: unknown;
		let afterSweep = false;
		const read = vi.spyOn(lspUtils, "readTextFromDisk").mockImplementation(async target => {
			try {
				return await realRead(target);
			} catch (err) {
				if (afterSweep) postGateError = err;
				throw err;
			}
		});
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockImplementation(() => {
			enteredSweep.resolve();
			return gate.promise.then(() => 0);
		});
		expireBudgetDuringCapture();
		const { start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await enteredSweep.promise;
		await fs.promises.rm(filePath);
		expect((await $`mkfifo ${filePath}`.quiet().nothrow()).exitCode).toBe(0);
		afterSweep = true;
		gate.resolve();
		await realSleep(50);
		expect(read).toHaveBeenCalledWith(filePath);
		expect(postGateError).toBeInstanceOf(Error);
		expect((postGateError as Error).message).toContain("FIFO");
		expect(sync.mock.calls.some(([, file]) => file === filePath)).toBe(false);
	});

	it("keeps a fresh report when the timeout path retries an already-synced document", async () => {
		const filePath = file("already-synced.ts");
		await Bun.write(filePath, "export const value = 1;\n");
		installVirtualTime();
		const client = mockLspServer(cwd, () => {}, true);
		const sync = lspClient.syncContent as Mock<typeof lspClient.syncContent>;
		const budgetTimeout = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) =>
			ms === 5_000 ? budgetTimeout.signal : realTimeout(ms)) as typeof AbortSignal.timeout);
		vi.spyOn(lspDiagnostics, "formatContent").mockImplementation(async () => {
			publishDiagnostics(client, fileToUri(filePath), [createDiagnostic("kept report error")], null);
			budgetTimeout.abort();
			throw new Error("budget");
		});
		const { late, start } = deferred();
		await writethroughOf(true, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "kept report error")).toBe(true);
		expect(sync.mock.calls.filter(([, file]) => file === filePath)).toHaveLength(1);
	});

	it("stands down when the deferred target has a pending write", async () => {
		const checkout = file("foreign-checkout");
		const alias = file("alias");
		await fs.promises.mkdir(path.join(checkout, ".git"), { recursive: true });
		await fs.promises.symlink(checkout, alias, "junction");
		const filePath = path.join(alias, "deferred-pending.ts");
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = mockLspServer(cwd, () => {});
		const sync = lspClient.syncContent as Mock<typeof lspClient.syncContent>;
		const gate = Promise.withResolvers<void>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockImplementation(() => gate.promise.then(() => 0));
		expireBudgetDuringCapture();
		const { start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const documentPath = await fs.promises.realpath(filePath);
		const read = vi.spyOn(lspUtils, "readTextFromDisk");
		lspClient.beginPendingDiskWrite(documentPath);
		try {
			gate.resolve();
			await realSleep(25);
			expect(read).not.toHaveBeenCalled();
			expect(sync.mock.calls).toHaveLength(0);
		} finally {
			lspClient.endPendingDiskWrite(documentPath);
		}
	});

	it("does not open stale disk bytes when a write starts during the initial read", async () => {
		const filePath = file("pending-open.ts");
		await Bun.write(filePath, FORMATTED);
		const client = createClient(cwd, TEST_SERVER);
		const reading = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<string>();
		const read = vi.spyOn(lspUtils, "readTextFromDisk").mockImplementation(() => {
			reading.resolve();
			return releaseRead.promise;
		});
		const opening = lspClient.ensureFileOpen(client, filePath);
		await reading.promise;
		lspClient.beginPendingDiskWrite(filePath);
		try {
			releaseRead.resolve(FORMATTED);
			await opening;
			await lspClient.ensureFileOpen(client, filePath);
			expect(await lspClient.reconcileFileFromDisk(client, filePath)).toBe(false);
			expect(client.openFiles.has(fileToUri(filePath))).toBe(false);
			expect(read).toHaveBeenCalledTimes(1);
		} finally {
			lspClient.endPendingDiskWrite(filePath);
		}
	});

	it("keeps the edit overlay when an older write resumes deferred preparation during formatting", async () => {
		const filePath = file("overlapping-write-edit.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, UNFORMATTED);
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = createClient(cwd, TEST_SERVER);
		openFile(client, uri);
		client.serverCapabilities = { documentFormattingProvider: true };
		const changes: string[] = [];
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didChange" && message.params.textDocument.uri === uri) {
						changes.push(message.params.contentChanges[0].text);
					}
					if (message.method === "textDocument/didSave") {
						publishDiagnostics(client, uri, [], client.openFiles.get(uri)!.version);
					}
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		const budget = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
			ms === 5_000 && !budget.signal.aborted ? budget.signal : realTimeout(ms),
		);
		const preparing = Promise.withResolvers<void>();
		const resumePreparation = Promise.withResolvers<void>();
		vi.spyOn(lspClient, "getOrCreateClient")
			.mockImplementationOnce(async () => {
				budget.abort();
				return client;
			})
			.mockImplementationOnce(async () => {
				preparing.resolve();
				await resumePreparation.promise;
				return client;
			})
			.mockResolvedValue(client);
		const formatting = Promise.withResolvers<void>();
		const finishFormatting = Promise.withResolvers<[]>();
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_client, method) => {
			if (method !== "textDocument/formatting") return undefined;
			formatting.resolve();
			return finishFormatting.promise;
		});
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"lsp.formatOnWrite": true,
				"lsp.diagnosticsOnWrite": true,
				"lsp.diagnosticsOnEdit": true,
			}),
			enableLsp: true,
			queueDeferredDiagnostics: () => {},
		};
		await new WriteTool(session).execute("budget-expired-write", { path: filePath, content: FORMATTED });
		await preparing.promise;
		const editing = new EditTool(session, "replace").execute("formatting-edit", {
			path: filePath,
			old_string: FORMATTED.trimEnd(),
			new_string: TYPE_ERROR.trimEnd(),
		});
		try {
			await Promise.race([formatting.promise, editing]);
			expect(await Bun.file(filePath).text()).toBe(FORMATTED);
			expect(changes).toEqual([TYPE_ERROR]);
			resumePreparation.resolve();
			// The paused preparation has read disk; let its in-memory sync/save work drain.
			await realSleep(0);
		} finally {
			resumePreparation.resolve();
			finishFormatting.resolve([]);
			await editing;
		}
		expect(await Bun.file(filePath).text()).toBe(TYPE_ERROR);
		expect(changes).toEqual([TYPE_ERROR]);
	});

	it("skips deferred didSave when another write takes ownership before save", async () => {
		const filePath = file("deferred-save-race.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, UNFORMATTED);
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = createClient(cwd, TEST_SERVER);
		client.serverCapabilities = { textDocumentSync: { save: { includeText: true } } };
		const saved: string[] = [];
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didSave") saved.push(message.params.text ?? "");
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		const afterReconcile = Promise.withResolvers<void>();
		const releaseSave = Promise.withResolvers<void>();
		const realReconcile = lspClient.reconcileFileFromDisk;
		vi.spyOn(lspClient, "reconcileFileFromDisk").mockImplementation(async (...args) => {
			const reconciled = await realReconcile(...args);
			afterReconcile.resolve();
			await releaseSave.promise;
			return reconciled;
		});
		expireBudgetDuringCapture();
		const { start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await afterReconcile.promise;
		lspClient.beginPendingDiskWrite(filePath);
		try {
			await lspClient.syncContent(client, filePath, FORMATTED);
			releaseSave.resolve();
			await realSleep(25);
			expect(saved).toEqual([]);
		} finally {
			releaseSave.resolve();
			lspClient.endPendingDiskWrite(filePath);
		}
		expect(client.openFiles.get(uri)?.syncedHash).toBe(Bun.hash(FORMATTED));
	});

	it("excludes the target from the initial sweep so a push-only server delivers its fresh didChange report", async () => {
		const filePath = file("deferred-push-sweep.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, UNFORMATTED);
		installVirtualTime();
		const client = createClient(cwd, TEST_SERVER);
		openFile(client, uri);
		client.openFiles.get(uri)!.syncedHash = Bun.hash(UNFORMATTED);
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didChange") {
						publishDiagnostics(
							client,
							uri,
							[createDiagnostic("fresh push error")],
							client.openFiles.get(uri)!.version,
						);
					}
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "fresh push error")).toBe(true);
	});

	it("isolates a failing secondary server during deferred target reconciliation", async () => {
		const filePath = file("deferred-multi-server.ts");
		const brokenServer: ServerConfig = { command: "missing-lsp", fileTypes: [".ts"], rootMarkers: [] };
		await Bun.write(filePath, UNFORMATTED);
		installVirtualTime();
		const healthy = createClient(cwd, TEST_SERVER);
		healthy.proc = {
			...healthy.proc,
			stdin: {
				write(data) {
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([
			["test-lsp", TEST_SERVER],
			["missing-lsp", brokenServer],
		]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async cfg =>
			cfg === TEST_SERVER ? healthy : undefined,
		);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async cfg => {
			if (cfg === brokenServer) throw new Error("server failed to initialize");
			return healthy;
		});
		vi.spyOn(lspClient, "notifySaved").mockImplementation(async (mockClient, target) => {
			const uri = fileToUri(target);
			publishDiagnostics(mockClient, uri, [createDiagnostic("healthy server error")], null);
		});
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "healthy server error")).toBe(true);
		expect(lateResult.unreported).toEqual(["missing-lsp"]);
	});

	it("skips deferred didSave when a newer write commits during the includeText read", async () => {
		const filePath = file("deferred-save-includetext-race.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, TYPE_ERROR);
		const client = createClient(cwd, TEST_SERVER);
		openFile(client, uri);
		client.serverCapabilities = { textDocumentSync: { save: { includeText: true } } };
		const saved: string[] = [];
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didSave") saved.push(message.params.text ?? "");
					return data.length;
				},
				flush() {},
			},
		};
		const reading = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<string>();
		const realFile = Bun.file.bind(Bun);
		vi.spyOn(Bun, "file").mockImplementation(((target: string | URL) => {
			if (target === filePath) {
				return {
					text: () => {
						reading.resolve();
						return releaseRead.promise;
					},
				} as BunFile;
			}
			return realFile(target as string);
		}) as typeof Bun.file);
		const saving = lspClient.notifySaved(client, filePath, undefined, true);
		await reading.promise;
		// Newer write starts, bumps the open document version, commits, and releases its marker.
		lspClient.beginPendingDiskWrite(filePath);
		await lspClient.syncContent(client, filePath, FORMATTED);
		lspClient.endPendingDiskWrite(filePath);
		releaseRead.resolve(TYPE_ERROR);
		await saving;
		expect(saved).toEqual([]);
	});

	it("keeps a fast push-only peer's inline report when a slow peer causes budget timeout", async () => {
		const filePath = file("deferred-fast-peer.ts");
		const uri = fileToUri(filePath);
		const slowServer: ServerConfig = { command: "slow-lsp", fileTypes: [".ts"], rootMarkers: [] };
		await Bun.write(filePath, UNFORMATTED);
		installVirtualTime();
		const fast = createClient(cwd, TEST_SERVER);
		const slow = createClient(cwd, slowServer);
		openFile(fast, uri);
		fast.openFiles.get(uri)!.syncedHash = Bun.hash(UNFORMATTED);
		let fastChanges = 0;
		const fastSynced = Promise.withResolvers<void>();
		fast.proc = {
			...fast.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didChange") {
						fastChanges += 1;
						publishDiagnostics(
							fast,
							uri,
							[createDiagnostic("fast inline error")],
							fast.openFiles.get(uri)!.version,
						);
					}
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([
			["fast-lsp", TEST_SERVER],
			["slow-lsp", slowServer],
		]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async cfg =>
			cfg === TEST_SERVER ? fast : slow,
		);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async cfg => (cfg === TEST_SERVER ? fast : slow));
		const budgetTimeout = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) =>
			ms === 5_000 ? budgetTimeout.signal : realTimeout(ms)) as typeof AbortSignal.timeout);
		const realSync = lspClient.syncContent;
		let slowStalled = false;
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (client, target, content, signal) => {
			if (client === fast) {
				await realSync(client, target, content, signal);
				fastSynced.resolve();
				return;
			}
			if (client === slow && !slowStalled) {
				slowStalled = true;
				await fastSynced.promise;
				budgetTimeout.abort();
				throw new Error("budget");
			}
			return realSync(client, target, content, signal);
		});
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(fastChanges).toBe(1);
		expect(hasMessage(lateResult.messages, "fast inline error")).toBe(true);
	});

	it("closes an already-open target deleted before deferred preparation without cold-starting peers", async () => {
		const filePath = file("deferred-deleted-open.ts");
		const uri = fileToUri(filePath);
		const coldServer: ServerConfig = { command: "cold-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = createClient(cwd, TEST_SERVER);
		openFile(client, uri);
		const closed: string[] = [];
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didClose") closed.push(message.params.textDocument.uri);
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([
			["test-lsp", TEST_SERVER],
			["cold-lsp", coldServer],
		]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async cfg =>
			cfg === TEST_SERVER ? client : undefined,
		);
		const coldStarted = vi.fn();
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async cfg => {
			if (cfg === coldServer) {
				coldStarted();
				return await Promise.withResolvers<LspClient>().promise;
			}
			return client;
		});
		expireBudgetDuringCapture();
		const { start } = deferred();
		const realRead = lspUtils.readTextFromDisk;
		const gate = Promise.withResolvers<void>();
		vi.spyOn(lspUtils, "readTextFromDisk").mockImplementationOnce(async target => {
			await gate.promise;
			return realRead(target);
		});
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await fs.promises.rm(filePath);
		gate.resolve();
		await realSleep(25);
		expect(closed).toEqual([uri]);
		expect(client.openFiles.has(uri)).toBe(false);
		expect(coldStarted).not.toHaveBeenCalled();
	});

	it("does not treat a stale cached report as fresh on a same-content write that timed out before inline sync", async () => {
		const filePath = file("deferred-same-content-stale.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, TYPE_ERROR);
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = createClient(cwd, TEST_SERVER);
		openFile(client, uri);
		client.openFiles.get(uri)!.syncedHash = Bun.hash(TYPE_ERROR);
		publishDiagnostics(client, uri, [createDiagnostic("stale cached error")], null);
		mockServers([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		const budgetTimeout = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) =>
			ms === 5_000 ? budgetTimeout.signal : realTimeout(ms)) as typeof AbortSignal.timeout);
		vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockImplementationOnce(async () => {
			// Timeout before inline syncContent runs; another URI advances diagnosticsVersion.
			publishDiagnostics(client, fileToUri(file("other.ts")), [], null);
			budgetTimeout.abort();
			throw new Error("budget");
		});
		const delivered = vi.fn();
		const controller = new AbortController();
		const handle = {
			onDeferredDiagnostics: delivered,
			signal: controller.signal,
			finalize: () => {},
		};
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, () => handle);
		await realSleep(25);
		controller.abort();
		expect(delivered).not.toHaveBeenCalled();
	});

	it("does not send didOpen if a deleted target is recreated while ENOENT cleanup awaits a pending peer", async () => {
		const filePath = file("deferred-recreated-during-enoent.ts");
		const uri = fileToUri(filePath);
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = createClient(cwd, TEST_SERVER);
		const opened: string[] = [];
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didOpen") opened.push(message.params.textDocument.uri);
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([["test-lsp", TEST_SERVER]]);
		const awaitingPeer = Promise.withResolvers<void>();
		const releasePeer = Promise.withResolvers<LspClient>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(() => {
			awaitingPeer.resolve();
			return releasePeer.promise;
		});
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		expireBudgetDuringCapture();
		const { start } = deferred();
		const realRead = lspUtils.readTextFromDisk;
		const gate = Promise.withResolvers<void>();
		vi.spyOn(lspUtils, "readTextFromDisk").mockImplementationOnce(async target => {
			await gate.promise;
			return realRead(target);
		});
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await fs.promises.rm(filePath);
		gate.resolve();
		await awaitingPeer.promise;
		// Target is recreated while the pending peer finishes initializing.
		await Bun.write(filePath, FORMATTED);
		releasePeer.resolve(client);
		await realSleep(25);
		expect(opened).toEqual([]);
		expect(client.openFiles.has(uri)).toBe(false);
	});

	it("retries target reconciliation when a server rejected inline sync before budget timeout", async () => {
		const filePath = file("deferred-failed-inline-sync.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, FORMATTED);
		const client = createClient(cwd, TEST_SERVER);
		client.serverCapabilities = { diagnosticProvider: {} };
		openFile(client, uri);
		client.openFiles.get(uri)!.syncedHash = Bun.hash(FORMATTED);
		let rejectFirst = true;
		let serverText = FORMATTED;
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didChange") {
						if (rejectFirst) {
							rejectFirst = false;
							throw new Error("transient inline write failure");
						}
						serverText = message.params.contentChanges[0].text;
					}
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
		const budgetTimeout = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) =>
			ms >= 4_900 && ms <= 5_000 ? budgetTimeout.signal : realTimeout(ms)) as typeof AbortSignal.timeout);
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_cli, method) => {
			if (method !== "textDocument/diagnostic") throw new Error(method);
			return {
				kind: "full",
				items: serverText === TYPE_ERROR ? [createDiagnostic("retried type error")] : [],
			};
		});
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start, async () => {
			budgetTimeout.abort();
		});
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(serverText).toBe(TYPE_ERROR);
		expect(lateResult.summary).not.toBe("OK");
		expect(hasMessage(lateResult.messages, "retried type error")).toBe(true);
	});

	it("serializes queued reconcileFileFromDisk against syncContent on an occupied file lock", async () => {
		const filePath = file("reconcile-lock-serialization.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, FORMATTED);
		const client = createClient(cwd, TEST_SERVER);
		openFile(client, uri);
		client.openFiles.get(uri)!.syncedHash = Bun.hash(FORMATTED);
		const entered = Promise.withResolvers<void>();
		const releaseLock = Promise.withResolvers<void>();
		const changes: string[] = [];
		let firstFlush = true;
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didChange") {
						changes.push(message.params.contentChanges[0].text);
					}
					return data.length;
				},
				flush() {
					if (firstFlush) {
						firstFlush = false;
						entered.resolve();
						return releaseLock.promise;
					}
					return Promise.resolve();
				},
			},
		};
		const snapshot = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const realRead = lspUtils.readTextFromDisk;
		vi.spyOn(lspUtils, "readTextFromDisk").mockImplementation(async target => {
			const bytes = await realRead(target);
			snapshot.resolve();
			await releaseRead.promise;
			return bytes;
		});
		const occupied = lspClient.syncContent(client, filePath, FORMATTED);
		await entered.promise;
		const retry = lspClient.reconcileFileFromDisk(client, filePath);
		lspClient.beginPendingDiskWrite(filePath);
		try {
			const write = lspClient.syncContent(client, filePath, TYPE_ERROR);
			releaseLock.resolve();
			await occupied;
			const readOrSkipped = await Promise.race([snapshot.promise.then(() => true), retry.then(() => false)]);
			if (readOrSkipped) {
				const waiting = Symbol("writer-waiting");
				const raced = await Promise.race([write.then(() => true), Bun.sleep(40).then(() => waiting)]);
				if (raced === waiting) releaseRead.resolve();
			}
			await write;
			await Bun.write(filePath, TYPE_ERROR);
		} finally {
			lspClient.endPendingDiskWrite(filePath);
			releaseRead.resolve();
			releaseLock.resolve();
		}
		await retry;
		expect(changes.at(-1)).toBe(TYPE_ERROR);
	});

	it("excludes a secondary server whose sweep failed and marks it unreported", async () => {
		const filePath = file("deferred-sweep-isolation.ts");
		const uri = fileToUri(filePath);
		const depPath = file("deferred-sweep-dep.ts");
		const unreadablePath = file("deferred-sweep-unreadable.ts");
		await fs.promises.mkdir(unreadablePath);
		await Bun.write(depPath, FORMATTED);
		const brokenServer: ServerConfig = { command: "broken-sweep-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const healthy = createClient(cwd, TEST_SERVER);
		const broken = createClient(cwd, brokenServer);
		healthy.serverCapabilities = { diagnosticProvider: {} };
		broken.serverCapabilities = { diagnosticProvider: {} };
		healthy.proc = {
			...healthy.proc,
			stdin: { write: data => (typeof data === "string" ? data.length : data.byteLength), flush() {} },
		};
		broken.proc = {
			...broken.proc,
			stdin: { write: data => (typeof data === "string" ? data.length : data.byteLength), flush() {} },
		};
		openFile(broken, fileToUri(unreadablePath));
		openFile(broken, fileToUri(depPath));
		broken.openFiles.get(fileToUri(depPath))!.syncedHash = Bun.hash(TYPE_ERROR);
		mockServers([
			["broken-lsp", brokenServer],
			["healthy-lsp", TEST_SERVER],
		]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async cfg =>
			cfg === brokenServer ? broken : healthy,
		);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async cfg =>
			cfg === brokenServer ? broken : healthy,
		);
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (client, method) => {
			if (method !== "textDocument/diagnostic") throw new Error(method);
			return {
				kind: "full",
				items:
					client === healthy
						? [createDiagnostic("healthy after sweep failure")]
						: [createDiagnostic("stale dependency error")],
			};
		});
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "healthy after sweep failure")).toBe(true);
		expect(hasMessage(lateResult.messages, "stale dependency error")).toBe(false);
		expect(lateResult.unreported).toEqual(["broken-lsp"]);
		expect(healthy.openFiles.has(uri)).toBe(true);
	});

	it("reconciles an external edit that lands during deferred baseline capture", async () => {
		const filePath = file("deferred-external-edit-during-capture.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, FORMATTED);
		const client = createClient(cwd, TEST_SERVER);
		client.serverCapabilities = { diagnosticProvider: {} };
		openFile(client, uri);
		client.openFiles.get(uri)!.syncedHash = Bun.hash(FORMATTED);
		let overlay = FORMATTED;
		client.proc = {
			...client.proc,
			stdin: {
				write(data) {
					const frame = typeof data === "string" ? data : new TextDecoder().decode(data);
					const message = JSON.parse(frame.slice(frame.indexOf("\r\n\r\n") + 4));
					if (message.method === "textDocument/didChange") overlay = message.params.contentChanges[0].text;
					return data.length;
				},
				flush() {},
			},
		};
		mockServers([["test-lsp", TEST_SERVER]]);
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		let injectExternalEdit = false;
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async () => {
			if (injectExternalEdit) {
				injectExternalEdit = false;
				await Bun.write(filePath, TYPE_ERROR);
			}
			return client;
		});
		const budgetTimeout = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) =>
			ms >= 4_900 && ms <= 5_000 ? budgetTimeout.signal : realTimeout(ms)) as typeof AbortSignal.timeout);
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (_cli, method) => {
			if (method !== "textDocument/diagnostic") throw new Error(method);
			return {
				kind: "full",
				items: overlay === TYPE_ERROR ? [createDiagnostic("external edit type error")] : [],
			};
		});
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, FORMATTED, undefined, undefined, undefined, start, async () => {
			injectExternalEdit = true;
			budgetTimeout.abort();
		});
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(overlay).toBe(TYPE_ERROR);
		expect(hasMessage(lateResult.messages, "external edit type error")).toBe(true);
	});

	it("delivers a warm healthy peer's deferred diagnostics when a slow pending initializer outlasts the deadline", async () => {
		const filePath = file("deferred-slow-initializer-isolation.ts");
		const slowServer: ServerConfig = { command: "slow-init-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const healthy = createClient(cwd, TEST_SERVER);
		healthy.serverCapabilities = { diagnosticProvider: {} };
		healthy.proc = {
			...healthy.proc,
			stdin: { write: data => (typeof data === "string" ? data.length : data.byteLength), flush() {} },
		};
		mockServers([
			["slow-lsp", slowServer],
			["healthy-lsp", TEST_SERVER],
		]);
		const neverInitialized = Promise.withResolvers<LspClient>();
		const healthyPulled = Promise.withResolvers<void>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async cfg =>
			cfg === slowServer ? neverInitialized.promise : healthy,
		);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async cfg =>
			cfg === slowServer ? neverInitialized.promise : healthy,
		);
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (client, method) => {
			if (method !== "textDocument/diagnostic") throw new Error(method);
			if (client !== healthy) throw new Error("unexpected slow server query");
			healthyPulled.resolve();
			return { kind: "full", items: [createDiagnostic("healthy peer error")] };
		});
		const budgetTimeout = new AbortController();
		const slowBudget = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		let deferredBudgetCalls = 0;
		vi.spyOn(AbortSignal, "timeout").mockImplementation(((ms: number) => {
			if (ms === 5_000) return budgetTimeout.signal;
			if (ms >= 25_000) {
				deferredBudgetCalls += 1;
				// Call 1: preflight; Call 2: slow-lsp pipeline; Call 3: healthy-lsp pipeline.
				if (deferredBudgetCalls === 2) return slowBudget.signal;
			}
			return realTimeout(ms);
		}) as typeof AbortSignal.timeout);
		const stalled = Promise.withResolvers<never>();
		const realCapture = lspDiagnostics.captureDiagnosticVersions;
		let captureCalls = 0;
		vi.spyOn(lspDiagnostics, "captureDiagnosticVersions").mockImplementation((...args) => {
			captureCalls += 1;
			if (captureCalls === 1) {
				budgetTimeout.abort();
				return stalled.promise;
			}
			return realCapture(...args);
		});
		const { late, start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await healthyPulled.promise;
		slowBudget.abort(new DOMException("slow peer deadline", "TimeoutError"));
		const lateResult = await awaitDeferred(late, realTimeout);
		expect(hasMessage(lateResult.messages, "healthy peer error")).toBe(true);
		expect(lateResult.unreported).toEqual(["slow-lsp"]);
	});

	it("excludes stale-revision diagnostics when an external edit lands between warm and slow peers", async () => {
		const filePath = file("deferred-mixed-revisions.ts");
		const uri = fileToUri(filePath);
		const oldText = "export const value = 'old';\n";
		const currentText = "export const value = 'current';\n";
		await Bun.write(filePath, FORMATTED);
		const warmServer: ServerConfig = { command: "warm-rev-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const slowServer: ServerConfig = { command: "slow-rev-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const warm = createClient(cwd, warmServer);
		const slow = createClient(cwd, slowServer);
		for (const cli of [warm, slow]) {
			cli.serverCapabilities = { diagnosticProvider: {} };
			cli.proc = {
				...cli.proc,
				stdin: { write: data => (typeof data === "string" ? data.length : data.byteLength), flush() {} },
			};
		}
		mockServers([
			["warm-lsp", warmServer],
			["slow-lsp", slowServer],
		]);
		const warmPulled = Promise.withResolvers<void>();
		const releaseSlow = Promise.withResolvers<LspClient>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async cfg =>
			cfg === warmServer ? warm : releaseSlow.promise,
		);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async cfg =>
			cfg === warmServer ? warm : releaseSlow.promise,
		);
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (client, method) => {
			if (method !== "textDocument/diagnostic") throw new Error(method);
			const hash = client.openFiles.get(uri)?.syncedHash;
			if (client === warm) warmPulled.resolve();
			return {
				kind: "full",
				items: [createDiagnostic(hash === Bun.hash(oldText) ? "old bytes" : "current bytes")],
			};
		});
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		try {
			await writethroughOf(false, true)(filePath, oldText, undefined, undefined, undefined, start);
			await warmPulled.promise;
			await Bun.write(filePath, currentText);
			releaseSlow.resolve(slow);
			const lateResult = await awaitDeferred(late, realTimeout);
			expect(hasMessage(lateResult.messages, "current bytes")).toBe(true);
			expect(hasMessage(lateResult.messages, "old bytes")).toBe(false);
			expect(lateResult.unreported).toEqual(["warm-lsp"]);
		} finally {
			releaseSlow.resolve(slow);
		}
	});

	it("marks a prepared peer unreported when target disappears before reconciliation and is recreated later", async () => {
		const filePath = file("deferred-missing-snapshot.ts");
		const uri = fileToUri(filePath);
		await Bun.write(filePath, FORMATTED);
		const warmServer: ServerConfig = { command: "warm-snap-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const slowServer: ServerConfig = { command: "slow-snap-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const warm = createClient(cwd, warmServer);
		const slow = createClient(cwd, slowServer);
		for (const cli of [warm, slow]) {
			cli.serverCapabilities = { diagnosticProvider: {} };
			cli.proc = {
				...cli.proc,
				stdin: { write: data => (typeof data === "string" ? data.length : data.byteLength), flush() {} },
			};
		}
		mockServers([
			["warm-lsp", warmServer],
			["slow-lsp", slowServer],
		]);
		const warmPulled = Promise.withResolvers<void>();
		const releaseSlow = Promise.withResolvers<void>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(async cfg => {
			if (cfg === warmServer) return warm;
			await releaseSlow.promise;
			return slow;
		});
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(async cfg => {
			if (cfg === warmServer) return warm;
			await fs.promises.rm(filePath);
			return slow;
		});
		const slowQueried = vi.fn();
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (client, method) => {
			if (method !== "textDocument/diagnostic") throw new Error(method);
			if (client === warm) {
				warmPulled.resolve();
				return { kind: "full", items: [createDiagnostic("warm current error")] };
			}
			slowQueried();
			return { kind: "full", items: [createDiagnostic("missing file error")] };
		});
		const realReconcile = lspClient.reconcileFileFromDisk;
		vi.spyOn(lspClient, "reconcileFileFromDisk").mockImplementation(async (client, target, signal, openIfMissing) => {
			const reconciled = await realReconcile(client, target, signal, openIfMissing);
			if (client === slow) {
				expect(client.openFiles.has(uri)).toBe(false);
				// Recreate target after slow's reconciliation saw ENOENT.
				await Bun.write(filePath, TYPE_ERROR);
			}
			return reconciled;
		});
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		try {
			await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
			await warmPulled.promise;
			releaseSlow.resolve();
			const lateResult = await awaitDeferred(late, realTimeout);
			expect(slowQueried).not.toHaveBeenCalled();
			expect(hasMessage(lateResult.messages, "warm current error")).toBe(true);
			expect(hasMessage(lateResult.messages, "missing file error")).toBe(false);
			expect(lateResult.unreported).toEqual(["slow-lsp"]);
		} finally {
			releaseSlow.resolve();
		}
	});

	it("excludes stale custom-linter diagnostics when an external edit lands before a slow LSP peer finishes", async () => {
		const filePath = file("deferred-custom-linter-mixed-revisions.ts");
		const uri = fileToUri(filePath);
		const oldText = "export const value = 'old';\n";
		const currentText = "export const value = 'current';\n";
		await Bun.write(filePath, oldText);
		const slowServer: ServerConfig = { command: "slow-mixed-lsp", fileTypes: [".ts"], rootMarkers: [] };
		const slow = createClient(cwd, slowServer);
		slow.serverCapabilities = { diagnosticProvider: {} };
		slow.proc = {
			...slow.proc,
			stdin: { write: data => (typeof data === "string" ? data.length : data.byteLength), flush() {} },
		};
		const linted = Promise.withResolvers<string>();
		const linterConfig: ServerConfig = {
			command: "file-linter",
			fileTypes: [".ts"],
			rootMarkers: [],
			createClient: () => ({
				format: async (_target, content) => content,
				lint: async target => {
					const text = await Bun.file(target).text();
					linted.resolve(text);
					return [createDiagnostic(`linter read: ${text.trim()}`)];
				},
			}),
		};
		mockServers([
			["file-linter", linterConfig],
			["slow-lsp", slowServer],
		]);
		const releaseSlow = Promise.withResolvers<LspClient>();
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockImplementation(() => releaseSlow.promise);
		vi.spyOn(lspClient, "getOrCreateClient").mockImplementation(() => releaseSlow.promise);
		vi.spyOn(lspClient, "sendRequest").mockImplementation(async (client, method) => {
			if (method !== "textDocument/diagnostic") throw new Error(method);
			expect(client.openFiles.get(uri)?.syncedHash).toBe(Bun.hash(currentText));
			return { kind: "full", items: [createDiagnostic("LSP read: current")] };
		});
		const realTimeout = expireBudgetDuringCapture();
		const { late, start } = deferred();
		try {
			await writethroughOf(false, true)(filePath, oldText, undefined, undefined, undefined, start);
			expect(await linted.promise).toBe(oldText);
			await Bun.write(filePath, currentText);
			releaseSlow.resolve(slow);
			const lateResult = await awaitDeferred(late, realTimeout);
			expect(hasMessage(lateResult.messages, "LSP read: current")).toBe(true);
			expect(hasMessage(lateResult.messages, "linter read:")).toBe(false);
			expect(lateResult.unreported).toEqual(["file-linter"]);
		} finally {
			releaseSlow.resolve(slow);
		}
	});

	/** A tool session with write-time LSP diagnostics on, queueing late diagnostics into the returned promise. */
	function lateDiagnosticsSession(setting: "lsp.diagnosticsOnWrite" | "lsp.diagnosticsOnEdit") {
		const clock = installVirtualTime();
		mockLspServer(cwd, (client, uri) => {
			clock.in(2000, () => publishDiagnostics(client, uri, [createDiagnostic("tool deferred error")], null));
		});
		const queued = Promise.withResolvers<DeferredDiagnosticsEntry>();
		const mutationVersions = new Map<string, number>();
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"lsp.formatOnWrite": false,
				[setting]: true,
				"lsp.diagnosticsDeduplicate": true,
			}),
			enableLsp: true,
			queueDeferredDiagnostics: entry => queued.resolve(entry),
			bumpFileMutationVersion: target => {
				const version = (mutationVersions.get(target) ?? 0) + 1;
				mutationVersions.set(target, version);
				return version;
			},
			getFileMutationVersion: target => mutationVersions.get(target) ?? 0,
		};
		return { session, queued: queued.promise };
	}

	it("returns the write tool result before slow diagnostics and queues them for the agent", async () => {
		const filePath = file("write-tool.ts");
		const { session, queued } = lateDiagnosticsSession("lsp.diagnosticsOnWrite");
		const result = await new WriteTool(session).execute("write-deferred", { path: filePath, content: TYPE_ERROR });
		expect(result.details?.diagnostics).toBeUndefined();
		const late = await queued;
		expect(late.isStale()).toBe(false);
		expect(late.errored).toBe(true);
		expect(hasMessage(late.messages, "tool deferred error")).toBe(true);
		expect(await Bun.file(filePath).text()).toBe(TYPE_ERROR);
	});

	it("queues fresh late diagnostics for a slow server after an edit", async () => {
		const filePath = file("edit-tool.ts");
		await Bun.write(filePath, FORMATTED);
		const { session, queued } = lateDiagnosticsSession("lsp.diagnosticsOnEdit");
		const result = await new EditTool(session, "replace").execute("edit-deferred", {
			path: filePath,
			old_string: "export const value = 1;",
			new_string: "export const value: number = 'x';",
		});
		expect(result.isError).not.toBe(true);
		const late = await queued;
		expect(late.isStale()).toBe(false);
		expect(hasMessage(late.messages, "tool deferred error")).toBe(true);
	});

	it("suppresses TypeScript project diagnostics for orphan files but keeps syntax errors", async () => {
		// A marker that cannot exist above the OS temp dir: real markers like package.json are common in home
		// directories, which would make the "orphan" file look like it belongs to a project.
		const server: ServerConfig = { ...TEST_SERVER, rootMarkers: ["omp-lsp-orphan-test-root.marker"] };
		const orphanDir = TempDir.createSync("@omp-lsp-orphan-");
		try {
			const filePath = path.join(orphanDir.path(), "scratch.ts");
			const client = mockLspServer(cwd, (mockClient, uri) => {
				const diagnostics = [
					createDiagnostic("Cannot find module 'bun:sqlite' or its corresponding type declarations.", 2307),
					createDiagnostic("Cannot find name 'Bun'. Do you need to install type definitions for Bun?", 2867),
					createDiagnostic("';' expected.", 1005),
				];
				publishDiagnostics(mockClient, uri, diagnostics, 1);
			});
			client.config = server;
			openFile(client, fileToUri(filePath));
			vi.spyOn(lspConfig, "loadConfigAsync").mockResolvedValue({
				servers: { "typescript-language-server": server },
				idleTimeoutMs: undefined,
			});
			vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["typescript-language-server", server]]);

			const content = 'import { Database } from "bun:sqlite";\nawait Bun.sleep(1)\n';
			const result = await writethroughOf(false, true)(filePath, content);
			const messages = result?.diagnostics?.messages;
			expect(result?.diagnostics?.errored).toBe(true);
			expect(hasMessage(messages, "bun:sqlite")).toBe(false);
			expect(hasMessage(messages, "Cannot find name 'Bun'")).toBe(false);
			expect(hasMessage(messages, "';' expected.")).toBe(true);
			expect(await Bun.file(filePath).text()).toBe(content);
		} finally {
			orphanDir.removeSync();
		}
	});
});

/**
 * The batched writethrough flush reaches `getDiagnosticsForFile` on its blocking branch with a
 * user-abort-only signal, and the edit tool runs `exclusive`, so one wedged server would queue every
 * later edit behind it. Each server's whole pipeline therefore runs under a wall-clock budget
 * (`pipelineBudgetMs`, defaulting to the diagnostics wait budget plus
 * `DIAGNOSTICS_PIPELINE_GRACE_MS`); an overrunning server is counted as unreported by the
 * `Promise.allSettled` collection. These cases use the custom-linter branch (no real LSP process)
 * with the budget shrunk so the bound is observable in milliseconds.
 */
describe("diagnostics pipeline wall-clock budget", () => {
	/** Diagnostics from linter `name` (unique: getLinterClient caches by `serverName:cwd`) under `budgetMs`. */
	function lintWith(name: string, lint: LinterClient["lint"], budgetMs: number) {
		const config: ServerConfig = {
			command: name,
			fileTypes: [".py"],
			rootMarkers: [],
			createClient: () => ({ format: async (_filePath, content) => content, lint }),
		};
		return getDiagnosticsForFile(
			"/tmp/omp-lsp-pipeline-budget/target.py",
			"/tmp/omp-lsp-pipeline-budget",
			[[name, config]],
			{
				pipelineBudgetMs: budgetMs,
			},
		);
	}

	it("a linter that never settles cannot hang getDiagnosticsForFile", async () => {
		const started = Date.now();
		expect(await lintWith("hung-linter", () => Promise.withResolvers<Diagnostic[]>().promise, 50)).toMatchObject({
			unreported: ["hung-linter"],
		});
		// Bounded by the budget, not any multi-second default; generous ceiling for slow CI machines.
		expect(Date.now() - started).toBeLessThan(5_000);
	});

	it("passes the pipeline deadline to cancellable linter work", async () => {
		let aborted = false;
		const pending = Promise.withResolvers<Diagnostic[]>();
		const lint: LinterClient["lint"] = (_filePath, signal) => {
			signal?.addEventListener(
				"abort",
				() => {
					aborted = true;
					pending.reject(signal.reason);
				},
				{ once: true },
			);
			return pending.promise;
		};
		expect(await lintWith("cancellable-linter", lint, 50)).toMatchObject({ unreported: ["cancellable-linter"] });
		expect(aborted).toBe(true);
	});

	it("a healthy linter still reports normally under the same budget", async () => {
		const result = await lintWith("healthy-linter", async () => [], 5_000);
		expect(result).toMatchObject({ server: "healthy-linter", summary: "OK", errored: false });
	});
});
