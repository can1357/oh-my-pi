// A session cwd holding several projects (e.g. `~/git`) runs each nested
// project's server in that project, and `reload *` keeps them usable.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { getClientForFile, getOrCreateClient, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { configCache, getConfig, getServersForFile } from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { LspClient } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { LspParams } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");
const EXT = ".nested-xyz";

let dir: TempDir;
let cwd: string;

beforeEach(async () => {
	dir = await TempDir.create("omp-lsp-nested-clients-");
	cwd = await fs.realpath(dir.path());
	await Bun.write(
		path.join(cwd, ".omp", "lsp.json"),
		JSON.stringify({
			servers: {
				"fake-nested-lsp": {
					command: "fake-nested-lsp",
					fileTypes: [EXT],
					rootMarkers: ["xyz.project"],
					initOptions: {
						capabilities: { hoverProvider: true },
						responses: { "textDocument/hover": { contents: "hover-ok" } },
					},
				},
			},
		}),
	);
	for (const project of ["alpha", "beta"]) {
		await Bun.write(path.join(cwd, project, "xyz.project"), "");
		await Bun.write(path.join(cwd, project, `main${EXT}`), "target\n");
		// The project's own server binary, which gives it a server of its own.
		await Bun.write(path.join(cwd, project, "package.json"), "{}");
		const bin = path.join(cwd, project, "node_modules", ".bin", "fake-nested-lsp");
		await Bun.write(bin, `#!/bin/sh\nexec "${process.execPath}" run "${FIXTURE}" "$@"\n`);
		await fs.chmod(bin, 0o755);
	}
});

afterEach(async () => {
	await shutdownAll();
	configCache.delete(cwd);
	await dir.remove();
});

function file(project: string): string {
	return path.join(cwd, project, `main${EXT}`);
}

async function run(params: LspParams): Promise<string> {
	const tool = new LspTool({ cwd, settings: Settings.isolated() } as ToolSession);
	const { content } = await tool.execute("call", params);
	return content[0]?.type === "text" ? content[0].text : "";
}

async function projectClient(project: string): Promise<LspClient> {
	const [[, serverConfig]] = getServersForFile(getConfig(cwd), file(project));
	return getOrCreateClient(serverConfig, cwd);
}

async function serverRoot(project: string): Promise<unknown> {
	const state = await sendRequest(await projectClient(project), "test/state", {});
	return state && typeof state === "object" && "rootUri" in state ? state.rootUri : undefined;
}

test("starts one server per nested project, rooted at that project", async () => {
	expect(await run({ action: "hover", file: file("alpha"), line: 1, symbol: "target" })).toContain("hover-ok");
	expect(await run({ action: "hover", file: file("beta"), line: 1, symbol: "target" })).toContain("hover-ok");

	expect(await serverRoot("alpha")).toBe(fileToUri(path.join(cwd, "alpha")));
	expect(await serverRoot("beta")).toBe(fileToUri(path.join(cwd, "beta")));
});

test("activates the project's own venv for its server", async () => {
	const venv = path.join(cwd, "alpha", ".venv");
	await Bun.write(path.join(venv, "pyvenv.cfg"), "home = /usr/bin\n");

	const state = await sendRequest(await projectClient("alpha"), "test/state", {});
	expect(state).toMatchObject({ env: { VIRTUAL_ENV: venv } });
});

test("roots a worktree inside a nested project at the worktree", async () => {
	const gitDir = path.join(cwd, "alpha", ".git");
	const worktree = path.join(cwd, "alpha", ".worktrees", "feature");
	for (const sub of ["objects", "refs/heads"]) await fs.mkdir(path.join(gitDir, sub), { recursive: true });
	await Bun.write(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
	await Bun.write(path.join(gitDir, "worktrees", "feature", "HEAD"), "ref: refs/heads/feature\n");
	await Bun.write(path.join(gitDir, "worktrees", "feature", "commondir"), "../..\n");
	await Bun.write(path.join(worktree, ".git"), `gitdir: ${path.join(gitDir, "worktrees", "feature")}\n`);
	const target = path.join(worktree, `main${EXT}`);
	await Bun.write(target, "target\n");

	const [[, serverConfig]] = getServersForFile(getConfig(cwd), target);
	const state = await sendRequest(await getClientForFile(serverConfig, cwd, target), "test/state", {});
	expect(state).toMatchObject({ rootUri: fileToUri(worktree) });
});

test("keeps nested project servers usable after reload *", async () => {
	expect(await run({ action: "hover", file: file("alpha"), line: 1, symbol: "target" })).toContain("hover-ok");

	const reload = await run({ action: "reload", file: "*" });
	expect(reload).not.toContain("Failed");

	expect(await run({ action: "hover", file: file("alpha"), line: 1, symbol: "target" })).toContain("hover-ok");
});

test("refreshes the open document after a nested project server applies an edit", async () => {
	expect(await run({ action: "hover", file: file("alpha"), line: 1, symbol: "target" })).toContain("hover-ok");
	const client = await projectClient("alpha");
	const uri = fileToUri(file("alpha"));
	const edit = {
		changes: {
			[uri]: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }, newText: "edited" }],
		},
	};

	const response = await sendRequest(client, "test/serverRequest", {
		method: "workspace/applyEdit",
		params: { edit },
	});
	expect(response).toMatchObject({ result: { applied: true } });
	expect(await Bun.file(file("alpha")).text()).toBe("edited\n");
	expect(await sendRequest(client, "test/state", {})).toMatchObject({ didChange: { [uri]: [expect.any(Number)] } });
});
