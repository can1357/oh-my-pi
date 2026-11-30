// A session cwd holding several projects (e.g. `~/git`) runs each nested
// project's server in that project, and `reload *` keeps them usable.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { getOrCreateClient, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { configCache, getConfig, getServersForFile } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { LspParams } from "@oh-my-pi/pi-coding-agent/tools/details/lsp";
import { TempDir } from "@oh-my-pi/pi-utils";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");
const EXT = ".nested-xyz";

let dir: TempDir;
let cwd: string;

beforeEach(async () => {
	dir = await TempDir.create("@omp-lsp-nested-clients-");
	cwd = await fs.realpath(dir.path());
	await Bun.write(
		path.join(cwd, ".omp", "lsp.json"),
		JSON.stringify({
			servers: {
				"fake-nested-lsp": {
					command: process.execPath,
					args: ["run", FIXTURE],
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

async function serverRoot(project: string): Promise<unknown> {
	const [[, serverConfig]] = getServersForFile(getConfig(cwd), file(project));
	const client = await getOrCreateClient(serverConfig, cwd);
	const state = await sendRequest(client, "test/state", {});
	return state && typeof state === "object" && "rootUri" in state ? state.rootUri : undefined;
}

test("starts one server per nested project, rooted at that project", async () => {
	expect(await run({ action: "hover", file: file("alpha"), line: 1, symbol: "target" })).toContain("hover-ok");
	expect(await run({ action: "hover", file: file("beta"), line: 1, symbol: "target" })).toContain("hover-ok");

	expect(await serverRoot("alpha")).toBe(fileToUri(path.join(cwd, "alpha")));
	expect(await serverRoot("beta")).toBe(fileToUri(path.join(cwd, "beta")));
});

test("keeps nested project servers usable after reload *", async () => {
	expect(await run({ action: "hover", file: file("alpha"), line: 1, symbol: "target" })).toContain("hover-ok");

	const reload = await run({ action: "reload", file: "*" });
	expect(reload).not.toContain("Failed");

	expect(await run({ action: "hover", file: file("alpha"), line: 1, symbol: "target" })).toContain("hover-ok");
});
