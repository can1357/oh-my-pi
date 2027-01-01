import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lsp from "@oh-my-pi/pi-coding-agent/lsp/client";
import { configCache } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { LspParams } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { TempDir, untilAborted } from "@oh-my-pi/pi-utils";
import type { FakeLspOptions } from "../fixtures/fake-lsp-server";

const EXT = ".lsp-actions";
const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");
const SOURCE = "let unused = 1;\n";
const FIXED = "const used = 1;\n";
const capabilities = { codeActionProvider: { resolveProvider: true } };

let dir: TempDir;
let file: string;
let tool: LspTool;

beforeEach(async () => {
	dir = await TempDir.create("omp-lsp-actions-");
	file = dir.join(`example${EXT}`);
	await Bun.write(file, SOURCE);
	tool = new LspTool({
		cwd: dir.path(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await lsp.shutdownAll();
	configCache.delete(dir.path());
	await dir.remove();
});

/** Configure the servers of `file`, the language server first. */
async function configure(servers: Record<string, FakeLspOptions>): Promise<void> {
	const entries = Object.entries(servers).map(([name, initOptions]) => [
		name,
		{
			command: process.execPath,
			args: ["run", FIXTURE],
			fileTypes: [EXT],
			rootMarkers: ["lsp.json"],
			isLinter: name === "lint",
			initOptions,
		},
	]);
	await Bun.write(dir.join("lsp.json"), JSON.stringify({ servers: Object.fromEntries(entries) }));
}

const offers = (title: string): FakeLspOptions => ({
	capabilities,
	responses: { "textDocument/codeAction": [{ title, kind: "quickfix" }] },
});

/** A linter whose fix needs its own `codeAction/resolve` and `workspace/executeCommand`. */
function lintOffers(title: string): FakeLspOptions {
	const action = { title, kind: "quickfix", data: "unused" };
	const range = { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } };
	return {
		capabilities,
		responses: {
			"textDocument/codeAction": [action],
			"codeAction/resolve": {
				...action,
				edit: { changes: { [fileToUri(file)]: [{ range, newText: FIXED }] } },
				command: { title: "Record fix", command: "lint.recordFix" },
			},
			"workspace/executeCommand": null,
		},
	};
}

async function execute(params: Pick<LspParams, "apply" | "query"> = {}, signal?: AbortSignal) {
	const result = await tool.execute("code-actions", { action: "code_actions", file, line: 1, ...params }, signal);
	const content = result.content[0];
	return { isError: result.isError, text: content?.type === "text" ? content.text : "" };
}

/** Never answer `textDocument/codeAction` of one server; resolves once it was asked. */
function hang(linter: boolean): Promise<void> {
	const asked = Promise.withResolvers<void>();
	const send = lsp.sendRequest;
	vi.spyOn(lsp, "sendRequest").mockImplementation((client, method, params, signal, timeoutMs) => {
		if (method !== "textDocument/codeAction" || Boolean(client.config.isLinter) !== linter) {
			return send(client, method, params, signal, timeoutMs);
		}
		asked.resolve();
		return untilAborted(signal, Promise.withResolvers<unknown>().promise);
	});
	return asked.promise;
}

it("lists the actions of every server of the file, the first server's first", async () => {
	await configure({ analysis: offers("Extract variable"), lint: offers("Remove unused binding") });
	expect((await execute()).text).toBe(
		"2 code action(s):\n  0: [quickfix] Extract variable\n  1: [quickfix] Remove unused binding",
	);
});

it.each(["1", "remove unused"])("applies a linter's action through the linter (query %s)", async query => {
	await configure({ analysis: offers("Extract variable"), lint: lintOffers("Remove unused binding") });
	const result = await execute({ apply: true, query });
	expect(result.text).toContain('Applied "Remove unused binding"');
	expect(result.text).toContain("lint.recordFix");
	expect(await Bun.file(file).text()).toBe(FIXED);
});

it("keeps a server's actions when the one before it fails, and names that one", async () => {
	await configure({ analysis: { capabilities }, lint: lintOffers("Remove unused binding") });
	const result = await execute();
	expect(result.isError).not.toBe(true);
	expect(result.text).toStartWith(
		"1 code action(s):\n  0: [quickfix] Remove unused binding\nNo answer from:\n  analysis: ",
	);
});

it("keeps the first server's actions when a later one never answers", async () => {
	await configure({ analysis: offers("Extract variable"), lint: offers("Remove unused binding") });
	const waits: AbortController[] = [];
	vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
		const wait = new AbortController();
		waits.push(wait);
		return wait.signal;
	});
	const asked = hang(true);
	const result = execute();
	await asked;
	// The call's own deadline was made first, the linter's shorter wait last.
	expect(waits.length).toBeGreaterThan(1);
	waits.at(-1)!.abort(new DOMException("deadline", "TimeoutError"));
	expect((await result).text).toBe(
		"1 code action(s):\n  0: [quickfix] Extract variable\nNo answer from:\n  lint: timed out",
	);
});

it("still aborts the whole call when the caller does", async () => {
	await configure({ analysis: offers("Extract variable"), lint: lintOffers("Remove unused binding") });
	const asked = hang(false);
	const caller = new AbortController();
	const result = execute({ apply: true, query: "remove unused" }, caller.signal);
	await asked;
	caller.abort();
	await expect(result).rejects.toBeInstanceOf(ToolAbortError);
	expect(await Bun.file(file).text()).toBe(SOURCE);
});

it.each([false, true])(
	"leaves a sole provider's answer as it was (beside a server without code actions: %s)",
	async other => {
		const lint = offers("Remove unused binding");
		await configure(other ? { lint, analysis: { capabilities: {} } } : { lint });
		expect((await execute()).text).toBe("1 code action(s):\n  0: [quickfix] Remove unused binding");
	},
);
