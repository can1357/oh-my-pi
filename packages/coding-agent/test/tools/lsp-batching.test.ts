import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import { createDraft } from "@oh-my-pi/pi-coding-agent/commit/selective/draft";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createLspWritethrough } from "@oh-my-pi/pi-coding-agent/lsp";
import { FileFormatResult } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { LinterClient, ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { DeferredDiagnosticsEntry, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { addFileWriteFallback } from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { TempDir } from "@oh-my-pi/pi-utils";
import { cleanupTempDirs, commitFiles, initRepo, tempDir as repoDir } from "../helpers/tcodingagen38";
import { resultText } from "../helpers/Ucodingagen27";

function createFormatter(format: (filePath: string, content: string) => Promise<string>): ServerConfig {
	return {
		command: "test-formatter",
		fileTypes: ["ts"],
		rootMarkers: [],
		createClient: () =>
			({
				format,
				lint: async () => [],
			}) satisfies LinterClient,
	};
}

describe("createLspWritethrough batching", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("omp-lsp-batch-");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		tempDir.removeSync();
	});

	/** A writethrough over mocked LSP config; `write(name, content, flush?)` joins one batch unless `flush` is undefined. */
	function batchWriter(servers: Array<[string, ServerConfig]> = [], enableDiagnostics = true) {
		const loadConfig = vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		const getServers = vi.spyOn(lspConfig, "getServersForFile").mockReturnValue(servers);
		const writethrough = createLspWritethrough(tempDir.path(), { enableFormat: true, enableDiagnostics });
		const batchId = `batch-${crypto.randomUUID()}`;
		const file = (name: string) => path.join(tempDir.path(), name);
		const write = (name: string, content: string, flush?: boolean) =>
			writethrough(
				file(name),
				content,
				undefined,
				undefined,
				flush === undefined ? undefined : { id: batchId, flush },
			);
		return { write, file, loadConfig, getServers };
	}

	it("defers LSP work until the batch flush, and runs it at once without a batch", async () => {
		const { write, file, loadConfig, getServers } = batchWriter();
		expect((await write("a.ts", "const a = 1;\n", false)).finalContent).toBe("const a = 1;\n");
		expect(getServers).toHaveBeenCalledTimes(0);
		expect(loadConfig).toHaveBeenCalledTimes(0);
		expect(await Bun.file(file("a.ts")).text()).toBe("const a = 1;\n");

		expect((await write("b.ts", "const b = 2;\n", true)).finalContent).toBe("const b = 2;\n");
		expect(getServers).toHaveBeenCalledTimes(2);
		expect(loadConfig).toHaveBeenCalledTimes(1);
		expect(await Bun.file(file("b.ts")).text()).toBe("const b = 2;\n");

		expect((await write("single.ts", "const single = true;\n")).finalContent).toBe("const single = true;\n");
		expect(getServers).toHaveBeenCalledTimes(3);
	});

	it("keeps external changes and deletions made before the batch flush", async () => {
		const { write, file } = batchWriter();
		await write("a.ts", "const value = 'tool';\n", false);
		await write("gone.ts", "const removed = true;\n", false);
		await Bun.write(file("a.ts"), "const value = 'external';\n");
		await Bun.file(file("gone.ts")).unlink();
		await write("b.ts", "const other = true;\n", true);

		expect(await Bun.file(file("a.ts")).text()).toBe("const value = 'external';\n");
		expect(await Bun.file(file("gone.ts")).exists()).toBe(false);
		expect(await Bun.file(file("b.ts")).text()).toBe("const other = true;\n");
	});

	it("preserves a UTF-8 BOM when batch formatting changes content", async () => {
		const formatter = createFormatter(async (_filePath, content) => content.replace("=1", " = 1;"));
		const { write, file } = batchWriter([["formatter", formatter]], false);
		await write("a.ts", "\uFEFFconst value=1\n", false);
		expect((await write("b.ts", "const other=1\n", true)).finalContent).toBe("const other = 1;\n");

		const bytes = new Uint8Array(await Bun.file(file("a.ts")).arrayBuffer());
		expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
		expect(Buffer.from(bytes).toString("utf8")).toBe("\uFEFFconst value = 1;\n");
	});

	it("preserves formatter failures when merging batch results", async () => {
		const formatter = createFormatter(async () => {
			throw new Error("formatter crashed");
		});
		const { write } = batchWriter([["broken-formatter", formatter]], false);
		await write("a.ts", "const a=1\n", false);
		expect((await write("b.ts", "const b=1\n", true)).diagnostics?.formatter).toBe(FileFormatResult.FAILED);
	});

	it("flushes earlier entries when the final batch write fails", async () => {
		const { write, file, loadConfig, getServers } = batchWriter();
		await write("a.ts", "const applied = true;\n", false);
		await fs.mkdir(file("b.ts"));
		await expect(write("b.ts", "const failed = true;\n", true)).rejects.toMatchObject({
			code: process.platform === "win32" ? expect.stringMatching(/^(EISDIR|EPERM|EACCES)$/) : "EISDIR",
		});

		expect(getServers).toHaveBeenCalledTimes(1);
		expect(loadConfig).toHaveBeenCalledTimes(1);
		expect(await Bun.file(file("a.ts")).text()).toBe("const applied = true;\n");
		expect((await fs.stat(file("b.ts"))).isDirectory()).toBe(true);
	});
});

/**
 * The batch flush formats every entry of a multi-write message after the earlier calls returned; their
 * formatter rewrites belong to the agent that wrote them, as a single formatted write's do (#23250).
 */
describe("write tool batch flush under lsp.formatOnWrite", () => {
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;

	beforeEach(async () => {
		sessionManager = SessionManager.inMemory(os.tmpdir());
		authStorage = await AuthStorage.create(":memory:");
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		const formatter = createFormatter(async (_filePath, content) => content.replaceAll("=1", " = 1;"));
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["formatter", formatter]]);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		authStorage.close();
		await sessionManager.close();
		await cleanupTempDirs();
	});

	it("journals the formatting of earlier entries, so commit.draft selects them whole", async () => {
		const root = await repoDir("omp-lsp-batch-journal-");
		await initRepo(root);
		await commitFiles(root, { "a.ts": "const a = 0;\n", "b.ts": "const b = 0;\n" });
		const journal = ChangeJournal.at(await repoDir("omp-lsp-batch-journal-artifacts-"));
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.formatOnWrite": true, "lsp.diagnosticsOnWrite": false }),
			enableLsp: true,
			recordFileChange: ({ tool, path, before, after }) =>
				journal.recordChange({ agent: "Main", tool, path, before, after }),
		};
		const context: AgentToolContext = {
			sessionManager,
			modelRegistry: new ModelRegistry(authStorage, path.join(root, ".models.yml"), { cacheDbPath: ":memory:" }),
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const batchId = `journal-batch-${crypto.randomUUID()}`;
		const calls = [
			{ id: "a", name: "write" },
			{ id: "b", name: "write" },
		];
		const tool = new WriteTool(session);
		const results: string[] = [];
		for (const [index, { id }] of calls.entries()) {
			const toolCall: ToolCallContext = { batchId, index, total: calls.length, toolCalls: calls };
			const params = { path: path.join(root, `${id}.ts`), content: `const ${id}=1\n` };
			results.push(resultText(await tool.execute(id, params, undefined, undefined, { ...context, toolCall })));
		}
		await journal.flush();

		// Only the flushing entry has the formatting it reports on; the earlier
		// entry's bytes are formatted by the flush, after it returned.
		expect(results[0]).not.toMatch(/reformatted on write/);
		expect(results[1]).toMatch(/reformatted on write/);

		expect(await Bun.file(path.join(root, "a.ts")).text()).toBe("const a = 1;\n");
		const draft = await createDraft({ cwd: root, journal, caller: "Main" });
		expect(draft.selection().map(change => change.path)).toEqual(["a.ts", "b.ts"]);
		expect(draft.summary()).not.toContain("unrecorded change");
	});

	it("reports reformatting when formatOnWrite changes a single write's bytes", async () => {
		const root = await repoDir("omp-write-reformat-");
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.formatOnWrite": true, "lsp.diagnosticsOnWrite": false }),
			enableLsp: true,
		};
		const context: AgentToolContext = {
			sessionManager,
			modelRegistry: new ModelRegistry(authStorage, path.join(root, ".models.yml")),
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const tool = new WriteTool(session);
		const drifted = await tool.execute(
			"drifted",
			{ path: path.join(root, "drifted.ts"), content: "const a=1\n" },
			undefined,
			undefined,
			context,
		);
		const formatted = await tool.execute(
			"formatted",
			{ path: path.join(root, "formatted.ts"), content: "const b = 1;\n" },
			undefined,
			undefined,
			context,
		);

		expect(await Bun.file(path.join(root, "drifted.ts")).text()).toBe("const a = 1;\n");
		expect(resultText(drifted)).toMatch(/reformatted on write/);
		expect(resultText(formatted)).not.toMatch(/reformatted on write/);
	});

	it("reports cause-neutral disk drift when the flushing file changes externally with formatOnWrite disabled", async () => {
		const root = await repoDir("omp-write-external-drift-");
		const targetA = path.join(root, "a.ts");
		const targetB = path.join(root, "b.ts");
		const externalContent = "const b = 1; // saved by editor\n";
		const server: ServerConfig = {
			command: "test-linter",
			fileTypes: ["ts"],
			rootMarkers: [],
			createClient: () =>
				({
					format: async (_filePath, content) => {
						throw new Error(`format should not run when lsp.formatOnWrite is disabled: ${content}`);
					},
					lint: async filePath => {
						if (filePath === targetA) {
							await Bun.write(targetB, externalContent);
						}
						return [];
					},
				}) satisfies LinterClient,
		};
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["linter", server]]);
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "lsp.formatOnWrite": false, "lsp.diagnosticsOnWrite": true }),
			enableLsp: true,
		};
		const context: AgentToolContext = {
			sessionManager,
			modelRegistry: new ModelRegistry(authStorage, path.join(root, ".models.yml")),
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const batchId = `external-drift-batch-${crypto.randomUUID()}`;
		const calls = [
			{ id: "a", name: "write" },
			{ id: "b", name: "write" },
		];
		const tool = new WriteTool(session);
		const results: string[] = [];
		for (const [index, { id }] of calls.entries()) {
			const toolCall: ToolCallContext = { batchId, index, total: calls.length, toolCalls: calls };
			const params = { path: path.join(root, `${id}.ts`), content: `const ${id} = 1;\n` };
			results.push(resultText(await tool.execute(id, params, undefined, undefined, { ...context, toolCall })));
		}

		expect(await Bun.file(targetB).text()).toBe(externalContent);
		expect(results[1]).toContain(`Successfully wrote ${Buffer.byteLength(externalContent, "utf8")} bytes`);
		expect(results[1]).toContain("changed after write and differs from what was sent");
		expect(results[1]).not.toMatch(/reformatted on write|LSP format-on-write/i);
	});
});

// A privileged user is not constrained by mode bits: a 0o000 file stays both
// writable and readable, so the write would never be denied and the seam under
// test would never engage.
describe.skipIf(process.getuid?.() === 0)("createLspWritethrough batching with a brokered write", () => {
	let tempDir: TempDir;
	let root = "";
	const disposers: Array<() => void> = [];

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-lsp-batch-broker-");
		// The seam hands handlers a symlink-resolved path and `os.tmpdir()` sits
		// under `/var` — itself a link — on macOS, so a lexical fixture root would
		// differ from the brokered path for a reason unrelated to this test.
		root = await fs.realpath(tempDir.path());
	});

	afterEach(async () => {
		for (const dispose of disposers.splice(0)) dispose();
		vi.restoreAllMocks();
		await fs.chmod(path.join(root, "opaque.ts"), 0o600).catch(() => {});
		tempDir.removeSync();
	});

	it("flushes a batch whose brokered destination cannot be read back", async () => {
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([]);
		const writethrough = createLspWritethrough(root, { enableFormat: true, enableDiagnostics: true });

		// Denied for writing and for reading at once, which is what a sandbox that
		// hides a path produces: the direct write fails, a privileged helper lands
		// the bytes, and this process still cannot read them back.
		const opaque = path.join(root, "opaque.ts");
		await Bun.write(opaque, "const before = true;\n");
		await fs.chmod(opaque, 0o000);

		const brokered: Array<{ dst: string; content: string }> = [];
		disposers.push(
			addFileWriteFallback(async req => {
				brokered.push({ dst: req.dst, content: req.content });
				await fs.chmod(req.dst, 0o600);
				await Bun.write(req.dst, req.content);
				await fs.chmod(req.dst, 0o000);
				return true;
			}),
		);

		const sibling = path.join(root, "sibling.ts");
		const batchId = `brokered-${Date.now()}`;
		await writethrough(opaque, "const after = true;\n", undefined, undefined, { id: batchId, flush: false });
		await writethrough(sibling, "const other = true;\n", undefined, undefined, { id: batchId, flush: true });

		expect(brokered).toEqual([{ dst: opaque, content: "const after = true;\n" }]);
		expect(await Bun.file(sibling).text()).toBe("const other = true;\n");
		await fs.chmod(opaque, 0o400);
		expect(await Bun.file(opaque).text()).toBe("const after = true;\n");
	});
});

/** A Python script whose leading shebang makes `write` add execute bits. */
const SHEBANG_SCRIPT = "#!/usr/bin/env python3\nprint('ok')\n";

/** One lint: the linted file's name and the permission bits the linter read from disk. */
interface LintedMode {
	file: string;
	mode: number;
}

// POSIX execute bits: Windows accepts chmod but keeps no execute bits.
describe.skipIf(process.platform === "win32")("write tool shebang execute bits under LSP diagnostics", () => {
	let tempDir: TempDir;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let linted: LintedMode[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("omp-lsp-shebang-");
		sessionManager = SessionManager.inMemory(tempDir.path());
		authStorage = await AuthStorage.create(":memory:");
		linted = [];
		vi.spyOn(lspConfig, "loadConfig").mockReturnValue({ servers: {}, idleTimeoutMs: undefined });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		authStorage.close();
		await sessionManager.close();
		tempDir.removeSync();
	});

	/**
	 * Diagnose `.py` writes with a linter that reads the file mode when it lints, as Ruff's
	 * EXE001 does: a file that starts with a shebang but has no execute bit is reported.
	 * `linted` records each mode read; `format` serves `lsp.formatOnWrite`.
	 */
	function useModeCheckingLinter(format: LinterClient["format"] = async (_filePath, content) => content): void {
		const linter: ServerConfig = {
			command: "test-mode-linter",
			fileTypes: ["py"],
			rootMarkers: [],
			createClient: () =>
				({
					format,
					lint: async filePath => {
						const mode = (await fs.stat(filePath)).mode & 0o777;
						linted.push({ file: path.basename(filePath), mode });
						if ((mode & 0o111) !== 0 || !(await Bun.file(filePath).text()).startsWith("#!")) return [];
						return [
							{
								message: "Shebang is present but file is not executable",
								code: "EXE001",
								severity: 2,
								range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
							},
						];
					},
				}) satisfies LinterClient,
		};
		vi.spyOn(lspConfig, "getServersForFile").mockReturnValue([["mode-linter", linter]]);
	}

	function createSession(
		settings: Record<string, unknown> = {},
		queueDeferredDiagnostics?: (entry: DeferredDiagnosticsEntry) => void,
	): ToolSession {
		return {
			cwd: tempDir.path(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			// Deduplication drops a clean late result, which the deferred test reads.
			settings: Settings.isolated({
				"lsp.diagnosticsOnWrite": true,
				"lsp.diagnosticsDeduplicate": false,
				...settings,
			}),
			enableLsp: true,
			queueDeferredDiagnostics,
		};
	}

	/** An existing script without execute bits, which a shebang write must add. */
	async function existingScript(name: string): Promise<string> {
		const filePath = path.join(tempDir.path(), name);
		await Bun.write(filePath, "print('old')\n");
		await fs.chmod(filePath, 0o644);
		return filePath;
	}

	it.each([
		{ name: "plain", settings: {}, content: SHEBANG_SCRIPT },
		{
			name: "formatted",
			settings: { "lsp.formatOnWrite": true },
			content: "#!/usr/bin/env python3\nprint( 'ok' )\n",
		},
	])("lints a $name shebang write with the execute bits its notice reports", async ({ name, settings, content }) => {
		useModeCheckingLinter(async (_filePath, text) => text.replace("print( 'ok' )", "print('ok')"));
		const filePath = await existingScript(`${name}.py`);
		const result = await new WriteTool(createSession(settings)).execute("write", { path: filePath, content });

		// A lint before the chmod would report EXE001 in the same result as the chmod notice.
		expect(await Bun.file(filePath).text()).toBe(SHEBANG_SCRIPT);
		expect(result.details?.madeExecutable).toBe(true);
		expect(result.content[0]).toMatchObject({
			text: expect.stringContaining("[Notice: Made executable via chmod +x]"),
		});
		expect(result.details?.diagnostics?.messages).toEqual([]);
		expect(linted).toEqual([{ file: `${name}.py`, mode: 0o755 }]);
	});

	it("lints the final write of a batch with its execute bits", async () => {
		useModeCheckingLinter();
		const first = await existingScript("first.py");
		const last = await existingScript("last.py");
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"), {
			cacheDbPath: ":memory:",
		});
		const context: AgentToolContext = {
			sessionManager,
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
		};
		const batch = {
			batchId: `shebang-batch-${Date.now()}`,
			total: 2,
			toolCalls: [
				{ id: "first", name: "write" },
				{ id: "last", name: "write" },
			],
		};
		const tool = new WriteTool(createSession());

		const unflushed = await tool.execute("first", { path: first, content: SHEBANG_SCRIPT }, undefined, undefined, {
			...context,
			toolCall: { ...batch, index: 0 },
		});
		const flushed = await tool.execute("last", { path: last, content: SHEBANG_SCRIPT }, undefined, undefined, {
			...context,
			toolCall: { ...batch, index: 1 },
		});

		// The flush lints both entries; the earlier one set its bits during its own call.
		expect(unflushed.details?.madeExecutable).toBe(true);
		expect(flushed.details?.madeExecutable).toBe(true);
		expect(flushed.details?.diagnostics?.messages).toEqual([]);
		expect(linted).toEqual([
			{ file: "first.py", mode: 0o755 },
			{ file: "last.py", mode: 0o755 },
		]);
	});

	it("sets the execute bits before late diagnostics of a write that outran its budget", async () => {
		// `runLspWritethrough`'s 5s operation budget: the formatter ends it and never answers.
		const budget = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => (ms === 5_000 ? budget.signal : realTimeout(ms)));
		useModeCheckingLinter(() => {
			budget.abort();
			return Promise.withResolvers<string>().promise;
		});
		const filePath = await existingScript("slow.py");
		const late = Promise.withResolvers<DeferredDiagnosticsEntry>();

		const result = await new WriteTool(
			createSession({ "lsp.formatOnWrite": true }, entry => late.resolve(entry)),
		).execute("write", { path: filePath, content: SHEBANG_SCRIPT });

		expect(result.details?.diagnostics).toBeUndefined();
		expect(result.details?.madeExecutable).toBe(true);
		expect((await late.promise).messages).toEqual([]);
		expect(linted).toEqual([{ file: "slow.py", mode: 0o755 }]);
	});
});
