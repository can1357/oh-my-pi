import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import { configCache } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { FakeLspOptions } from "../fixtures/fake-lsp-server";

const STATUS = "rust-analyzer/analyzerStatus";
const NO_CRATE = "Crates for file 0:\nDoes not belong to any crate\n";
const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");
const FILE = "target.rs";

let dir: TempDir;
let cwd: string;

beforeEach(async () => {
	dir = await TempDir.create("omp-lsp-crate-note-");
	cwd = await fs.realpath(dir.path());
	await Bun.write(path.join(cwd, FILE), "fn target() {}\n");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await lspClient.shutdownAll();
	configCache.delete(cwd);
	await dir.remove();
});

async function lookup(
	responses: FakeLspOptions["responses"],
	action: "definition" | "references" = "definition",
	serverName = "rust-analyzer",
	signal?: AbortSignal,
) {
	const initOptions: FakeLspOptions = {
		capabilities: { definitionProvider: true, referencesProvider: true },
		responses: { "textDocument/definition": null, "textDocument/references": [], ...responses },
	};
	await Bun.write(
		path.join(cwd, "lsp.json"),
		JSON.stringify({
			servers: {
				[serverName]: {
					command: process.execPath,
					args: ["run", FIXTURE],
					fileTypes: [".rs"],
					rootMarkers: ["lsp.json"],
					isLinter: true,
					initOptions,
				},
			},
		}),
	);
	const crateChecks = vi.spyOn(lspClient, "lacksRustCrate");
	const tool = new LspTool({
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
	});
	const result = await tool.execute(action, { action, file: FILE, line: 1, symbol: "target" }, signal);
	return {
		text: result.content[0]?.type === "text" ? result.content[0].text : "",
		useless: result.useless,
		checked: crateChecks.mock.calls.map(([, uri]) => uri),
	};
}

/** Aborts `controller` while the crate check waits for the server. */
function abortDuringCrateCheck(controller: AbortController, reason: DOMException) {
	const check = lspClient.lacksRustCrate;
	vi.spyOn(lspClient, "lacksRustCrate").mockImplementation((...args) => {
		const pending = check(...args);
		controller.abort(reason);
		return pending;
	});
}

it.each([
	["definition", "No definition found"],
	["references", "No references found"],
] as const)(
	"retains an empty %s lookup with a note when rust-analyzer has no crate for the file",
	async (action, empty) => {
		const { text, useless, checked } = await lookup({ [STATUS]: NO_CRATE }, action);
		expect(text).toContain(empty);
		expect(text).toMatch(/^note: rust-analyzer .*no crate/m);
		expect(useless).not.toBe(true);
		expect(checked).toEqual([fileToUri(path.join(cwd, FILE))]);
	},
);

it("leaves an empty lookup bare when rust-analyzer lists a crate for the file", async () => {
	const { text, useless } = await lookup({ [STATUS]: "Crates for file 0:\nCrate: target\n" });
	expect(text).toContain("No definition found");
	expect(text).not.toMatch(/^note:/m);
	expect(useless).toBe(true);
});

it("does not ask about crate membership after a successful definition lookup", async () => {
	const definition = {
		uri: fileToUri(path.join(cwd, FILE)),
		range: { start: { line: 0, character: 3 }, end: { line: 0, character: 9 } },
	};
	const { text, checked } = await lookup({ [STATUS]: NO_CRATE, "textDocument/definition": definition });
	expect(text).toContain("Found 1 definition");
	expect(checked).toEqual([]);
});

it("does not send rust-analyzer requests to another server", async () => {
	const { text, checked } = await lookup({ [STATUS]: NO_CRATE }, "definition", "other-server");
	expect(text).toContain("No definition found");
	expect(checked).toEqual([]);
});

it("keeps the finished lookup when the call's deadline expires during the crate check", async () => {
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
	abortDuringCrateCheck(deadline, new DOMException("timed out", "TimeoutError"));
	const { text } = await lookup({ [STATUS]: NO_CRATE });
	expect(text).toContain("No definition found");
	expect(text).not.toMatch(/^note:/m);
});

it("reports a caller's cancel during the crate check", async () => {
	const caller = new AbortController();
	abortDuringCrateCheck(caller, new DOMException("cancelled", "AbortError"));
	const cancelled = lookup({ [STATUS]: NO_CRATE }, "definition", "rust-analyzer", caller.signal);
	await expect(cancelled).rejects.toBeInstanceOf(ToolAbortError);
});

it("keeps the original lookup result if rust-analyzer does not implement the status request", async () => {
	const { text, useless } = await lookup({});
	expect(text).toContain("No definition found");
	expect(text).not.toMatch(/^note:/m);
	expect(useless).toBe(true);
});
