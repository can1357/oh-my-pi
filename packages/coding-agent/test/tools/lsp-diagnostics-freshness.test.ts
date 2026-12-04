import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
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
	vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, filePath) => {
		const uri = fileToUri(filePath);
		const open = mockClient.openFiles.get(uri);
		if (bump) mockClient.diagnostics.delete(uri);
		if (bump && open) open.version += 1;
		else openFile(mockClient, uri);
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
		expect(reconcile).toHaveBeenCalledWith(client, expect.anything());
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

	it("rejects a FIFO target during deferred preparation", async () => {
		const filePath = file("deferred-fifo.ts");
		const realSleep = Bun.sleep.bind(Bun);
		installVirtualTime();
		const client = mockLspServer(cwd, () => {});
		const sync = lspClient.syncContent as Mock<typeof lspClient.syncContent>;
		const gate = Promise.withResolvers<void>();
		const read = vi.spyOn(lspUtils, "readTextFromDisk");
		vi.spyOn(lspClient, "getActiveOrPendingClient").mockResolvedValue(client);
		vi.spyOn(lspClient, "reconcileOpenFilesFromDisk").mockImplementation(() => gate.promise.then(() => 0));
		expireBudgetDuringCapture();
		const { start } = deferred();
		await writethroughOf(false, true)(filePath, TYPE_ERROR, undefined, undefined, undefined, start);
		await fs.promises.rm(filePath);
		Bun.spawnSync(["mkfifo", filePath]);
		gate.resolve();
		await realSleep(50);
		expect(read).toHaveBeenCalledWith(filePath);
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
