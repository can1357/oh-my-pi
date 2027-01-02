import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { createLspWritethrough } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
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
	type OpenFile,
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

function createFormatter(format: (filePath: string, content: string) => Promise<string>): ServerConfig {
	return {
		command: "test-formatter",
		fileTypes: ["ts"],
		rootMarkers: [],
		createClient: () => ({ format, lint: async () => [] }) satisfies LinterClient,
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

function openFile(client: LspClient, uri: string): OpenFile {
	const document = { version: 1, languageId: "typescript", lastUsedAt: Date.now() };
	client.openFiles.set(uri, document);
	return document;
}

function syncTestDocument(client: LspClient, filePath: string, { bump = false } = {}): lspClient.SyncedDocument {
	const uri = fileToUri(filePath);
	const open = bump ? client.openFiles.get(uri) : undefined;
	if (bump) client.diagnostics.delete(uri);
	if (open) open.version += 1;
	const document = open ?? openFile(client, uri);
	return { client, uri, document, version: document.version };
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
	vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
	vi.spyOn(lspConfig, "getServersForFile").mockReturnValue(servers);
	return vi.spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockResolvedValue();
}

/** A ready test-lsp client for every file, whose sync opens the document (version 1) or, with `bump`, re-versions it. */
function mockLspServer(cwd: string, onSave: (client: LspClient, uri: string) => void, bump = false): LspClient {
	const client = createClient(cwd, TEST_SERVER);
	mockServers([["test-lsp", TEST_SERVER]]);
	vi.spyOn(lspClient, "getOrCreateClient").mockResolvedValue(client);
	vi.spyOn(lspClient, "syncContent").mockImplementation(async (mockClient, filePath) =>
		syncTestDocument(mockClient, filePath, { bump }),
	);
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
		release: () => {},
	};
	return { late: late.promise, start: () => handle };
}

const hasMessage = (messages: string[] | undefined, part: string) => messages?.some(m => m.includes(part)) ?? false;

function toolBatchContext(
	batchId: string,
	calls: Array<{ id: string; name: string }>,
	index: number,
): AgentToolContext {
	return { toolCall: { batchId, index, total: calls.length, toolCalls: calls } } as AgentToolContext;
}

describe("LSP diagnostics freshness", () => {
	let tempDir: TempDir;
	let cwd: string;
	const file = (name: string) => path.join(cwd, name);

	beforeEach(() => {
		tempDir = TempDir.createSync("omp-lsp-freshness-");
		cwd = tempDir.path();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	const writethroughOf = (enableFormat: boolean, enableDiagnostics: boolean) =>
		createLspWritethrough(cwd, { enableFormat, enableDiagnostics });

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
			expect(lspConfig.loadConfig).not.toHaveBeenCalled();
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
		const sync = vi.spyOn(lspClient, "syncContent");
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
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (client, filePath) =>
			syncTestDocument(client, filePath),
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
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (client, filePath) =>
			syncTestDocument(client, filePath),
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
			const sync = vi
				.spyOn(lspClient, "syncContent")
				.mockImplementation(async (client, filePath) => syncTestDocument(client, filePath));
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
		vi.spyOn(lspClient, "syncContent").mockImplementation(async (client, filePath) =>
			syncTestDocument(client, filePath),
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
			return syncTestDocument(client, filePath);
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
		const handle = {
			onDeferredDiagnostics,
			signal: deferredController.signal,
			finalize: () => {},
			release: () => {},
		};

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

	function batchDiagnosticsSession(
		onSave: (client: LspClient, uri: string) => void,
		formatOnWrite: boolean,
		queueDeferredDiagnostics?: (entry: DeferredDiagnosticsEntry) => void,
	) {
		const client = mockLspServer(cwd, onSave, true);
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({
				"lsp.formatOnWrite": formatOnWrite,
				"lsp.diagnosticsOnWrite": true,
				"lsp.diagnosticsOnEdit": true,
				"lsp.diagnosticsDeduplicate": false,
			}),
			enableLsp: true,
			queueDeferredDiagnostics,
		};
		return { client, session };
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

	it("keeps slow batch diagnostics inline when the edit session has no late-diagnostics queue", async () => {
		const realSleep = Bun.sleep.bind(Bun);
		const clock = installVirtualTime();
		const { session } = batchDiagnosticsSession((client, uri) => {
			const name = path.basename(uri);
			clock.in(2000, () => publishDiagnostics(client, uri, [createDiagnostic(`inline ${name}`)], null));
		}, false);
		const earlier = file("inline-a.ts");
		const edited = file("inline-c.ts");
		await Bun.write(edited, FORMATTED);
		const calls = [
			{ id: "write-a", name: "write" },
			{ id: "edit-c", name: "edit" },
		];
		await new WriteTool(session).execute(
			"write-a",
			{ path: earlier, content: UNFORMATTED },
			undefined,
			undefined,
			toolBatchContext("inline-batch", calls, 0),
		);
		const result = await new EditTool(session, "replace").execute(
			"edit-c",
			{
				path: edited,
				old_string: "export const value = 1;",
				new_string: "export const value=1",
			},
			undefined,
			undefined,
			toolBatchContext("inline-batch", calls, 1),
		);
		clock.advance(2000);
		await realSleep(0);

		expect(result.isError).not.toBe(true);
		expect(hasMessage(result.details?.diagnostics?.messages, "inline inline-a.ts")).toBe(true);
		expect(hasMessage(result.details?.diagnostics?.messages, "inline inline-c.ts")).toBe(true);
	});

	it("delivers late diagnostics for every file in a formatted batch ending in an edit", async () => {
		const realSleep = Bun.sleep.bind(Bun);
		const clock = installVirtualTime();
		const queued: DeferredDiagnosticsEntry[] = [];
		const { client, session } = batchDiagnosticsSession(
			(mockClient, uri) => {
				const name = path.basename(uri);
				clock.in(2000, () => publishDiagnostics(mockClient, uri, [createDiagnostic(`formatted ${name}`)], null));
			},
			true,
			entry => {
				queued.push(entry);
			},
		);
		client.serverCapabilities = { documentFormattingProvider: true };
		vi.spyOn(lspClient, "sendRequest").mockResolvedValue([
			{
				range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
				newText: FORMATTED,
			},
		]);
		const earlier = file("formatted-a.ts");
		const edited = file("formatted-c.ts");
		await Bun.write(edited, FORMATTED);
		const calls = [
			{ id: "write-a", name: "write" },
			{ id: "edit-c", name: "edit" },
		];
		await new WriteTool(session).execute(
			"write-a",
			{ path: earlier, content: UNFORMATTED },
			undefined,
			undefined,
			toolBatchContext("formatted-batch", calls, 0),
		);
		const result = await new EditTool(session, "replace").execute(
			"edit-c",
			{
				path: edited,
				old_string: "export const value = 1;",
				new_string: "export const value=1",
			},
			undefined,
			undefined,
			toolBatchContext("formatted-batch", calls, 1),
		);
		const inlineMessages = result.details?.diagnostics?.messages;
		clock.advance(2000);
		await realSleep(0);

		expect(result.isError).not.toBe(true);
		expect(hasMessage(inlineMessages, "formatted formatted-a.ts")).toBe(false);
		expect(hasMessage(inlineMessages, "formatted formatted-c.ts")).toBe(false);
		expect(queued.map(entry => path.basename(entry.path)).sort()).toEqual(["formatted-a.ts", "formatted-c.ts"]);
		for (const entry of queued) {
			expect(entry.isStale()).toBe(false);
			expect(hasMessage(entry.messages, `formatted ${path.basename(entry.path)}`)).toBe(true);
		}
		expect(await Bun.file(earlier).text()).toBe(FORMATTED);
		expect(await Bun.file(edited).text()).toBe(FORMATTED);
	});

	it("suppresses TypeScript project diagnostics for orphan files but keeps syntax errors", async () => {
		// A marker that cannot exist above the OS temp dir: real markers like package.json are common in home
		// directories, which would make the "orphan" file look like it belongs to a project.
		const server: ServerConfig = { ...TEST_SERVER, rootMarkers: ["omp-lsp-orphan-test-root.marker"] };
		const orphanDir = TempDir.createSync("omp-lsp-orphan-");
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
			vi.spyOn(lspConfig, "loadConfig").mockReturnValue({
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
 * `DIAGNOSTICS_PIPELINE_GRACE_MS`); an overrunning server is rejected and skipped by the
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
		// The hung server is skipped, so no server produced results.
		expect(await lintWith("hung-linter", () => Promise.withResolvers<Diagnostic[]>().promise, 50)).toBeUndefined();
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
		expect(await lintWith("cancellable-linter", lint, 50)).toBeUndefined();
		expect(aborted).toBe(true);
	});

	it("a healthy linter still reports normally under the same budget", async () => {
		const result = await lintWith("healthy-linter", async () => [], 5_000);
		expect(result).toMatchObject({ server: "healthy-linter", summary: "OK", errored: false });
	});
});
