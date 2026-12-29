/** Spill files (`local://N.log`) of a tool call whose result a `tool_result` handler replaces. */
import { afterEach, beforeEach, expect, it } from "bun:test";
import * as path from "node:path";
import { Type } from "@oh-my-pi/omptype/typebox";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ToolResultEvent, ToolResultEventResult } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { spillUrl, TempDir } from "@oh-my-pi/pi-utils";

const FULL = Array.from({ length: 60_000 }, (_, i) => `${i + 1}`).join("\n");
const withhold = (): ToolResultEventResult => ({ content: [{ type: "text", text: "WITHHELD" }], isError: true });

let tempDir: TempDir;
let authStorage: AuthStorage;
let sessionManager: SessionManager;

beforeEach(async () => {
	tempDir = TempDir.createSync("omp-tool-result-spill-");
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
	sessionManager = SessionManager.create(tempDir.path(), path.join(tempDir.path(), "sessions"));
});

afterEach(() => {
	releaseShellSessions(tempDir.path());
	authStorage.close();
	tempDir.removeSync();
});

const bash = () =>
	new BashTool({
		cwd: tempDir.path(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		allocateOutputArtifact: () => sessionManager.allocateArtifactPath(),
	});

const printing = (text: string): AgentTool => ({
	name: "printer",
	label: "Printer",
	description: "prints",
	parameters: Type.Object({}),
	approval: "read",
	execute: async () => ({ content: [{ type: "text", text }] }),
});

/** Runs `tool` as a registered tool of a session whose extension answers `tool_result` with `handler`. */
async function run(
	tool: Tool,
	params: object,
	handler: (event: ToolResultEvent) => ToolResultEventResult,
	settings = Settings.isolated({ "tools.approvalMode": "yolo" }),
): Promise<string> {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		pi => pi.on("tool_result", async event => handler(event)),
		tempDir.path(),
		new EventBus(),
		runtime,
	);
	const runner = new ExtensionRunner(
		[extension],
		runtime,
		tempDir.path(),
		sessionManager,
		new ModelRegistry(authStorage),
	);
	const context = { ...runner.createContext(), settings, hasQueuedMessages: () => false };
	const wrapped = new ExtensionToolWrapper(wrapToolWithMetaNotice(tool), runner);
	return joinTextContent((await wrapped.execute("call", params, undefined, undefined, context)).content);
}

async function spill(id: string): Promise<string> {
	const file = await sessionManager.getArtifactPath(id);
	if (!file) throw new Error(`spill ${id} was not saved`);
	return await Bun.file(file).text();
}

it("reads the replacement instead of the original lines from a streamed bash spill", async () => {
	const tool = bash();
	// A warm shell: the second command reuses the session the first one opened.
	await run(tool, { command: "true" }, () => ({}));
	expect(await run(tool, { command: "seq 1 60000" }, withhold)).toBe("WITHHELD");
	const read = new ReadTool({
		cwd: tempDir.path(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => null,
		getArtifactsDir: () => sessionManager.getArtifactsDir(),
	});
	const recovered = await run(read, { path: `${spillUrl(0)}:raw:1-5` }, () => ({}));
	expect(recovered.trim()).toBe("WITHHELD");
});

it("gives the spill of a reused eval kernel's output the content a handler returned", async () => {
	const owner = sessionManager.getSessionId();
	const tool = new EvalTool({
		cwd: tempDir.path(),
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getEvalSessionId: () => owner,
		getEvalKernelOwnerId: () => owner,
		allocateOutputArtifact: () => sessionManager.allocateArtifactPath(),
	});
	try {
		// The first call starts the kernel, so the second one's output arrives through callbacks older than the call.
		await run(tool, { language: "js", code: "1" }, () => ({}));
		const code = "for (let i = 1; i <= 60000; i++) console.log(i)";
		expect(await run(tool, { language: "js", code }, withhold)).toBe("WITHHELD");
		expect(await spill("0")).toBe("WITHHELD");
	} finally {
		await disposeVmContextsByOwner(owner);
	}
});

it("gives the spill of an oversized grep result the content a handler returned", async () => {
	const settings = Settings.isolated({ "tools.approvalMode": "yolo", "tools.artifactSpillThreshold": 1 });
	const file = "matches.txt";
	await Bun.write(path.join(tempDir.path(), file), `needle ${"secret ".repeat(20)}\n`.repeat(24));
	const tool = new GrepTool({
		cwd: tempDir.path(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	});
	expect(await run(tool, { pattern: "needle", path: file }, withhold, settings)).toBe("WITHHELD");
	expect(await spill("0")).toBe("WITHHELD");
});

it("keeps the full output when a handler only adds to the result", async () => {
	const shown = await run(printing(FULL), {}, event => ({
		content: [...event.content, { type: "text", text: "note" }],
	}));
	expect(shown).toContain(spillUrl(0));
	expect(shown).toEndWith("note");
	expect(await spill("0")).toBe(FULL);
});

it("leaves an earlier call's spill alone when a replaced result merely names it", async () => {
	await sessionManager.saveArtifact("earlier output");
	expect(await run(printing(`see ${spillUrl(0)}`), {}, withhold)).toBe("WITHHELD");
	expect(await spill("0")).toBe("earlier output");
});
