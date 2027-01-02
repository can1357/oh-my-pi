import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lsp from "@oh-my-pi/pi-coding-agent/lsp/client";
import { configCache } from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { LspClient } from "@oh-my-pi/pi-coding-agent/lsp/types";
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

/** Never let `server` answer `textDocument/codeAction`. */
function hang(server: "analysis" | "lint") {
	const asked = Promise.withResolvers<void>();
	const othersAnswered = Promise.withResolvers<void>();
	let answers = 0;
	const send = lsp.sendRequest;
	vi.spyOn(lsp, "sendRequest").mockImplementation(async (client, method, params, signal, timeoutMs) => {
		if (method !== "textDocument/codeAction") return send(client, method, params, signal, timeoutMs);
		if (client.config.isLinter === (server === "lint")) {
			asked.resolve();
			return untilAborted(signal, Promise.withResolvers<unknown>().promise);
		}
		const answer = await send(client, method, params, signal, timeoutMs);
		// One request for the default kinds, one for source actions.
		if (++answers === 2) setImmediate(othersAnswered.resolve);
		return answer;
	});
	return { asked: asked.promise, othersAnswered: othersAnswered.promise };
}

/** Put the limit that several servers share in a 20 s call under the test's control. */
function holdLimit(): AbortController {
	const limit = new AbortController();
	const timeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
		ms > 10_000 && ms <= 19_000 ? limit.signal : timeout(ms),
	);
	return limit;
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
		"1 code action(s):\n  0: [quickfix] Remove unused binding\nServer failures:\n  analysis: ",
	);
});

it.each(["answer", "start"])("applies by title, not by index, while a server fails to %s", async failure => {
	await configure({ analysis: { capabilities }, lint: lintOffers("Remove unused binding") });
	if (failure === "start") {
		const config = await Bun.file(dir.join("lsp.json")).json();
		config.servers.analysis.args = ["-e", "process.exit(3)"];
		await Bun.write(dir.join("lsp.json"), JSON.stringify(config));
	}
	for (const query of ["0", undefined]) {
		const refused = await execute({ apply: true, query });
		expect(refused.isError).toBe(true);
		expect(refused.text).toContain("0: [quickfix] Remove unused binding");
		expect(refused.text).toContain("Server failures:\n  analysis: ");
		expect(await Bun.file(file).text()).toBe(SOURCE);
	}
	const applied = await execute({ apply: true, query: "remove unused" });
	expect(applied.text).toContain('Applied "Remove unused binding"');
	expect(applied.text).not.toContain("Server failures:");
	expect(await Bun.file(file).text()).toBe(FIXED);
});

it.each([
	["analysis", "Remove unused binding"],
	["lint", "Extract variable"],
] as const)("keeps the other server's actions when %s never answers", async (hanging, listed) => {
	await configure({ analysis: offers("Extract variable"), lint: offers("Remove unused binding") });
	const limit = holdLimit();
	const { asked, othersAnswered } = hang(hanging);
	const result = execute();
	await Promise.all([asked, othersAnswered]);
	limit.abort(new DOMException("limit", "TimeoutError"));
	expect((await result).text).toBe(
		`1 code action(s):\n  0: [quickfix] ${listed}\nServer failures:\n  ${hanging}: timed out`,
	);
});

it("does not wait for a later server whose start ignores the limit", async () => {
	await configure({ analysis: offers("Extract variable"), lint: offers("Remove unused binding") });
	const limit = holdLimit();
	const { othersAnswered } = hang("lint");
	const joined = Promise.withResolvers<void>();
	const acquire = lsp.getClientForFile;
	vi.spyOn(lsp, "getClientForFile").mockImplementation((config, ...rest) => {
		if (!config.isLinter) return acquire(config, ...rest);
		joined.resolve();
		return Promise.withResolvers<LspClient>().promise;
	});
	const result = execute();
	await Promise.all([joined.promise, othersAnswered]);
	limit.abort(new DOMException("limit", "TimeoutError"));
	expect((await result).text).toBe(
		"1 code action(s):\n  0: [quickfix] Extract variable\nServer failures:\n  lint: timed out",
	);
});

it("reports a timeout, not a cancelled call, when no server answers in time", async () => {
	await configure({ analysis: offers("Extract variable"), lint: { capabilities: {} } });
	const limit = holdLimit();
	const { asked } = hang("analysis");
	const result = execute();
	await asked;
	limit.abort(new DOMException("limit", "TimeoutError"));
	await expect(result).rejects.toThrow(/^No server answered code_actions; .*\n {2}analysis: timed out/);
});

it("still aborts the whole call when the caller does", async () => {
	await configure({ analysis: offers("Extract variable"), lint: lintOffers("Remove unused binding") });
	const { asked } = hang("analysis");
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
