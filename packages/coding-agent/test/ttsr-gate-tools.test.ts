import { type } from "@oh-my-pi/omptype";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, EarlierToolCall } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper, wrapRegisteredTools } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { dapSessionManager } from "@oh-my-pi/pi-coding-agent/dap";
import type { DapSessionSummary } from "@oh-my-pi/pi-coding-agent/dap/types";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import { getOrCreateClient, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import { configCache, getConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { WorkspaceEdit } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { fileToUri } from "@oh-my-pi/pi-coding-agent/lsp/uri";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ToolChoiceQueue } from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";
import {
	type GatedCall,
	TtsrCoordinator,
	type TtsrCoordinatorHost,
} from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import { BUILTIN_TOOLS, createTools, HIDDEN_TOOLS, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { AstEditTool } from "@oh-my-pi/pi-coding-agent/tools/ast-edit";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { DebugTool } from "@oh-my-pi/pi-coding-agent/tools/debug";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { GithubTool } from "@oh-my-pi/pi-coding-agent/tools/gh";
import { GitlabTool } from "@oh-my-pi/pi-coding-agent/tools/gl";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { createVibeTools } from "@oh-my-pi/pi-coding-agent/tools/vibe";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { ManageSkillTool } from "@oh-my-pi/pi-coding-agent/tools/manage-skill";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { SecurityCoordinator } from "@oh-my-pi/pi-coding-agent/security/coordinator";
import { SecurityScanTool } from "@oh-my-pi/pi-coding-agent/tools/security-scan";
import { type GuardJudge, ToolGuard } from "@oh-my-pi/pi-coding-agent/tools/tool-guard";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type { FakeLspOptions } from "./fixtures/fake-lsp-server";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { fakeJudge } from "./helpers/ttsr-judged-rules";
import { toolSession } from "./helpers/ucodingagen7";

// POSIX mode bits do not deny reads to root and are not enforced on Windows.
const skipPermissionTests = process.platform === "win32" || process.getuid?.() === 0;

const EXT = ".gated";
const SECRET = `src/secret/a${EXT}`;
const OPEN = `src/open/a${EXT}`;

let cwd: string;
let agentDir: string;

beforeEach(async () => {
	cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-tools-")));
	agentDir = getAgentDir();
	setAgentDir(path.join(cwd, "agent"));
	await Bun.write(path.join(cwd, SECRET), "target()\n");
	await Bun.write(path.join(cwd, OPEN), "target()\n");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await shutdownAll();
	configCache.delete(cwd);
	setAgentDir(agentDir);
	await fs.rm(cwd, { recursive: true, force: true });
});

/** What the link `file` holds, with `/` on Windows too. */
const linkTarget = async (file: string) => (await fs.readlink(file)).replaceAll(path.sep, "/");
const session = () => toolSession(cwd, { settings: Settings.isolated() });
const lsp = () => new LspTool(session()) as unknown as AgentTool;

/** Has a rule gate calls below `src/secret`; without a `judge` it blocks whatever it covers. */
const guardSecret = (fields: Partial<Rule> = {}, judge?: Judge) => {
	const manager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 0,
	});
	manager.addRule({
		name: "guarded",
		path: "/rules/guarded.md",
		content: "guarded guidance",
		_source: { provider: "test", providerName: "test", path: "/rules/guarded.md", level: "project" },
		gate: "before",
		question: "Is this file guarded?",
		scope: ["tool"],
		onJudgeError: "block",
		globs: ["src/secret/**"],
		...fields,
	});
	const host = {
		agent: { state: { messages: [], tools: [] } },
		sessionManager: { getCwd: () => cwd },
		settings: Settings.isolated(),
		emitSessionEvent: async () => {},
		ruleJudge: () => judge,
	} as unknown as TtsrCoordinatorHost;
	return new TtsrCoordinator(host, manager);
};
const refuses = async (tool: AgentTool, args: Record<string, unknown>, fields?: Partial<Rule>) =>
	(await guardSecret(fields).gateToolCall({ tool, args, toolCallId: "call-1" })).refusal !== undefined;

/** Unicode spaces, which typed paths have replaced by a plain one. */
const SPACES = [
	["U+00A0", "\u00A0"],
	["U+3000", "\u3000"],
] as const;

/** Moves the working directory into a folder with `space` in its name. */
const enterSpacedFolder = async (space: string) => {
	cwd = path.join(cwd, `Mon${space}Projet`);
	await Bun.write(path.join(cwd, SECRET), "target()\n");
	await Bun.write(path.join(cwd, OPEN), "target()\n");
};

describe.each(SPACES)("a gate in a folder whose path holds %s", (_name, space) => {
	let parent: string;

	beforeEach(async () => {
		parent = cwd;
		await enterSpacedFolder(space);
	});

	// The outer hook removes the whole temporary directory.
	afterEach(() => {
		cwd = parent;
	});

	it("[gate-210] judges an lsp call that names the file by its absolute path", async () => {
		const { judge, requests } = fakeJudge({ "Is this file guarded?": 1 });
		const asked = async (file: string) => {
			const args = { action: "code_actions", file: path.join(cwd, file), apply: true };
			const { refusal } = await guardSecret({}, judge).gateToolCall({ tool: lsp(), args, toolCallId: "call-1" });
			return [refusal !== undefined, requests.length];
		};
		expect(await asked(OPEN)).toEqual([false, 0]);
		expect(await asked(SECRET)).toEqual([true, 1]);
	});

	it("[gate-211] covers a rename_file by the bare name it moves the file to", async () => {
		const args = { action: "rename_file", file: "src/secret.ts", new_name: "b.ts" };
		expect(await refuses(lsp(), args, { globs: ["src/b.ts"] })).toBe(true);
		expect(await refuses(lsp(), args, { globs: ["src/c.ts"] })).toBe(false);
	});

	it("[gate-212] covers a debugged program found from the call's own cwd", async () => {
		const tool = new DebugTool(session()) as unknown as AgentTool;
		expect(await refuses(tool, { action: "launch", program: "secret/a", cwd: "src" })).toBe(true);
		expect(await refuses(tool, { action: "launch", program: "open/a", cwd: "src" })).toBe(false);
	});

	it("[gate-213] covers the paths a security scan reads", async () => {
		const tool = new SecurityScanTool(session()) as unknown as AgentTool;
		for (const key of ["include_paths", "knowledge_base_paths"]) {
			expect([key, await refuses(tool, { action: "preflight", [key]: [SECRET] })]).toEqual([key, true]);
			expect([key, await refuses(tool, { action: "preflight", [key]: [OPEN] })]).toEqual([key, false]);
		}
	});

	it("[gate-214] covers the file of the other codec a tts call can write", async () => {
		await using kit = new LeanSessionKit("ttsr-gate-tools-");
		const live = await kit.start({ cwd, settings: Settings.isolated({ "speechgen.enabled": true }) });
		const args = { text: "x", output_path: "src/a.mp3" };
		expect(await refuses(live.getToolByName("tts")!, args, { globs: ["src/a.wav"] })).toBe(true);
		expect(await refuses(live.getToolByName("tts")!, args, { globs: ["src/b.wav"] })).toBe(false);
	});

	it("[gate-215] covers a read by the file a missing path is recovered to and by the one behind conflict://", async () => {
		const reading = toolSession(cwd, { settings: Settings.isolated() });
		const read = new ReadTool(reading);
		const tool = read as unknown as AgentTool;
		expect(await refuses(tool, { path: `secret/a${EXT}` })).toBe(true);
		expect(await refuses(tool, { path: `open/a${EXT}` })).toBe(false);

		await Bun.write(path.join(cwd, SECRET), "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n");
		await read.execute("call-1", { path: SECRET });
		expect(await refuses(tool, { path: "conflict://1" })).toBe(true);
		expect(await refuses(tool, { path: "conflict://1" }, { globs: ["src/open/**"] })).toBe(false);
	});

	it("[gate-216] names the archive a write changes as it lies below the working directory", async () => {
		const { judge, requests } = fakeJudge({ "Is this file guarded?": 1 });
		const tool = new WriteTool(session()) as unknown as AgentTool;
		const args = { path: "src/secret/a.zip:b.txt", content: "b" };
		const coordinator = guardSecret({ globs: ["src/secret/a.zip"] }, judge);
		const { refusal } = await coordinator.gateToolCall({ tool, args, toolCallId: "call-1" });
		expect(refusal).toBeDefined();
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0].state)).toContain("(writes `src/secret/a.zip`");
	});

	it("[gate-217] covers a tool from outside OMP by the absolute path it opens as it is", async () => {
		const tool = { ...lsp(), name: "mcp__fs__open" } as AgentTool;
		expect(await refuses(tool, { path: path.join(cwd, SECRET) })).toBe(true);
		expect(await refuses(tool, { path: path.join(cwd, OPEN) })).toBe(false);
	});
});

describe("a gate on the files a built-in tool names", () => {
	/** `args` name a file the gate covers, `other` one it does not. */
	const calls: Record<
		string,
		{ tool: () => AgentTool; args: Record<string, unknown>; other: Record<string, unknown>; globs?: string[] }
	> = {
		"lsp file": {
			tool: lsp,
			args: { action: "code_actions", file: SECRET, apply: true },
			other: { action: "code_actions", file: OPEN, apply: true },
		},
		"lsp file glob": {
			tool: lsp,
			args: { action: "diagnostics", file: "src/secret/*.ts" },
			other: { action: "diagnostics", file: "*" },
		},
		"lsp rename_file source": {
			tool: lsp,
			args: { action: "rename_file", file: SECRET, new_name: "src/moved.ts" },
			other: { action: "rename_file", file: OPEN, new_name: "src/moved.ts" },
		},
		"lsp rename_file destination": {
			tool: lsp,
			args: { action: "rename_file", file: OPEN, new_name: "src/secret/b.ts" },
			other: { action: "rename_file", file: OPEN, new_name: "secret" },
		},
		"lsp rename_file bare destination": {
			tool: lsp,
			args: { action: "rename_file", file: "src/secret.ts", new_name: "b.ts" },
			other: { action: "rename_file", file: "src/secret.ts", new_name: "c.ts" },
			globs: ["src/b.ts"],
		},
		"lsp rename_file bare destination of a file URL": {
			tool: lsp,
			args: { action: "rename_file", file: "file://CWD/src/secret.ts", new_name: "b.ts" },
			other: { action: "rename_file", file: "file://CWD/src/secret.ts", new_name: "c.ts" },
			globs: ["src/b.ts"],
		},
		"lsp request payload": {
			tool: lsp,
			args: { action: "request", query: "x", payload: '{"uri":"file:\\/\\/CWD/src/secret/a.ts"}' },
			other: { action: "request", query: "x", payload: '{"uri":"file:\\/\\/CWD/src/open/a.ts"}' },
		},
		"lsp request payload with a path": {
			tool: lsp,
			args: { action: "request", query: "x", payload: '{"arguments":["navtree",{"file":"DIR/src/secret/a.ts"}]}' },
			other: { action: "request", query: "x", payload: '{"arguments":["navtree",{"file":"DIR/src/open/a.ts"}]}' },
		},
		"lsp request payload with a relative path of a new file": {
			tool: lsp,
			args: { action: "request", query: "x", payload: '{"arguments":["move",{"to":"src/secret/new.ts"}]}' },
			other: { action: "request", query: "x", payload: '{"arguments":["move",{"to":"src/open/new.ts"}]}' },
		},
		"lsp request payload with a path from its own root": {
			tool: lsp,
			args: { action: "request", query: "x", payload: '{"rootUri":"file://CWD/src","file":"secret/a.ts"}' },
			other: { action: "request", query: "x", payload: '{"rootUri":"file://CWD/src","file":"open/a.ts"}' },
		},
		"debug custom request": {
			tool: () => new DebugTool(session()) as unknown as AgentTool,
			args: {
				action: "custom_request",
				command: "setBreakpoints",
				arguments: { source: { path: "DIR/src/secret/b.ts" }, breakpoints: [{ line: 1 }] },
			},
			other: {
				action: "custom_request",
				command: "setBreakpoints",
				arguments: { source: { path: "DIR/src/open/b.ts" }, breakpoints: [{ line: 1 }] },
			},
		},
		"debug custom request with a URI": {
			tool: () => new DebugTool(session()) as unknown as AgentTool,
			args: { action: "custom_request", command: "x", arguments: { in: ["file://CWD/src/secret/b.ts"] } },
			other: { action: "custom_request", command: "x", arguments: { in: ["file://CWD/src/open/b.ts"] } },
		},
		"debug custom request with its own cwd": {
			tool: () => new DebugTool(session()) as unknown as AgentTool,
			args: { action: "custom_request", command: "launch", arguments: { program: "secret/b", cwd: "src" } },
			other: { action: "custom_request", command: "launch", arguments: { program: "open/b", cwd: "src" } },
		},
		"debug breakpoint": {
			tool: () => new DebugTool(session()) as unknown as AgentTool,
			args: { action: "set_breakpoint", file: SECRET, line: 1 },
			other: { action: "set_breakpoint", file: OPEN, line: 1 },
		},
		"debug program": {
			tool: () => new DebugTool(session()) as unknown as AgentTool,
			args: { action: "launch", program: "secret/a", cwd: "src" },
			other: { action: "launch", program: "src/secret/a", cwd: "src" },
		},
		security_scan: {
			tool: () => new SecurityScanTool(session()) as unknown as AgentTool,
			args: { action: "preflight", output_root: "src/secret/out" },
			other: { action: "preflight", include_paths: ["src/open"], exclude_paths: ["src/secret/a"] },
		},
		manage_skill: {
			tool: () => new ManageSkillTool(session()) as unknown as AgentTool,
			args: { action: "delete", name: " Guarded " },
			other: { action: "delete", name: "../guarded" },
			globs: ["**/managed-skills/guarded/SKILL.md"],
		},
		learn: {
			tool: () => new LearnTool(session()) as unknown as AgentTool,
			args: { memory: "x", skill: { action: "create", name: "guarded", description: "d", body: "b" } },
			other: { memory: "x", skill: null },
			globs: ["**/managed-skills/guarded/SKILL.md"],
		},
	};

	it.each(Object.keys(calls))("[gate-120] covers the call of %s on a guarded file only", async row => {
		const { tool, args, other, globs = ["src/secret/**"] } = calls[row];
		const here = (value: Record<string, unknown>) =>
			JSON.parse(
				JSON.stringify(value)
					.replaceAll("CWD", fileToUri(cwd).slice("file://".length))
					.replaceAll("DIR", cwd.replaceAll("\\", "/")),
			);
		expect(await refuses(tool(), here(args), { globs })).toBe(true);
		expect(await refuses(tool(), here(other), { globs })).toBe(false);
	});

	it("[gate-121] covers a glob below a linked directory as the directory it leads to", async () => {
		await fs.symlink(path.join(cwd, "src/secret"), path.join(cwd, "link"));
		await fs.symlink(path.join(cwd, "src/open"), path.join(cwd, "free"));
		const tools: [AgentTool, (target: string) => Record<string, unknown>][] = [
			[new GrepTool(session()) as unknown as AgentTool, target => ({ pattern: "x", path: target })],
			[new AstGrepTool(session()) as unknown as AgentTool, target => ({ pat: "x", path: target })],
			[new GlobTool(session()) as unknown as AgentTool, target => ({ path: target })],
			[
				new AstEditTool(session()) as unknown as AgentTool,
				target => ({ ops: [{ pat: "x", out: "y" }], paths: [target] }),
			],
			[lsp(), target => ({ action: "diagnostics", file: target })],
		];
		for (const [tool, args] of tools) {
			for (const target of ["link/*.ts", "link/**/*.ts", "link/missing.ts", "src/../link/*.ts"]) {
				expect([tool.name, target, await refuses(tool, args(target))]).toEqual([tool.name, target, true]);
			}
			expect([tool.name, await refuses(tool, args("free/*.ts"))]).toEqual([tool.name, false]);
		}
	});

	it("[gate-183] covers a file by the path each link of a chain leads to", async () => {
		await fs.mkdir(path.join(cwd, "releases"));
		await fs.symlink("../src/open", path.join(cwd, "releases/v2"));
		await fs.symlink("releases/v2", path.join(cwd, "current"));
		await fs.symlink(OPEN, path.join(cwd, `mid${EXT}`));
		await fs.symlink(`mid${EXT}`, path.join(cwd, `top${EXT}`));
		// The last file does not exist yet.
		await fs.symlink("src/open/new", path.join(cwd, "mid-new"));
		await fs.symlink("mid-new", path.join(cwd, "top-new"));
		// A `..` in a link leaves the directory that the link before it leads to, where the next link is.
		await fs.mkdir(path.join(cwd, "far/sub"), { recursive: true });
		await fs.symlink("far/sub", path.join(cwd, "near"));
		await fs.symlink("../src/open", path.join(cwd, "far/hop"));
		await fs.symlink("near/../hop", path.join(cwd, "up"));
		await fs.symlink("far", path.join(cwd, "side"));
		await fs.symlink("side/sub", path.join(cwd, "beside"));
		await fs.symlink("beside/../hop", path.join(cwd, "over"));
		const chains: [file: string, globs: string[]][] = [
			[`current/a${EXT}`, ["current/**", "releases/**", "src/open/**"]],
			[`top${EXT}`, [`top${EXT}`, `mid${EXT}`, "src/open/**"]],
			["top-new", ["top-new", "mid-new", "src/open/**"]],
		];
		// Windows resolves the `..` before it follows links.
		if (process.platform !== "win32") {
			chains.push([`up/a${EXT}`, ["up/**", "far/hop/**", "src/open/**"]]);
			chains.push([`over/a${EXT}`, ["over/**", "side/hop/**", "far/hop/**", "src/open/**"]]);
			chains.push([`beside/../hop/a${EXT}`, ["side/hop/**", "far/hop/**", "src/open/**"]]);
		}
		const tools: [AgentTool, (target: string) => Record<string, unknown>][] = [
			[new ReadTool(session()) as unknown as AgentTool, target => ({ path: target })],
			[new GrepTool(session()) as unknown as AgentTool, target => ({ pattern: "x", path: target })],
			[new WriteTool(session()) as unknown as AgentTool, target => ({ path: target, content: "x" })],
			[
				new EditTool(session(), "replace") as unknown as AgentTool,
				target => ({ path: target, old_string: "target", new_string: "x" }),
			],
		];
		for (const [tool, args] of tools) {
			for (const [file, globs] of chains) {
				if (tool.name === "edit" && file === "top-new") continue;
				for (const glob of globs) {
					expect([tool.name, file, glob, await refuses(tool, args(file), { globs: [glob] })]).toEqual([
						tool.name,
						file,
						glob,
						true,
					]);
				}
				expect([tool.name, file, await refuses(tool, args(file))]).toEqual([tool.name, file, false]);
			}
		}
	});

	it("[gate-184] counts a path with more spellings than can be compared as a match", async () => {
		// Each directory is reached through a chain of links in the one before it.
		let directory = cwd;
		for (let depth = 0; depth < 6; depth++) {
			await fs.mkdir(path.join(directory, "d"));
			for (let link = 0; link < 5; link++) {
				await fs.symlink(link === 0 ? "d" : `l${link - 1}`, path.join(directory, `l${link}`));
			}
			directory = path.join(directory, "d");
		}
		const grep = new GrepTool(session()) as unknown as AgentTool;
		expect(await refuses(grep, { pattern: "x", path: "l4/l4" }, { globs: ["none/**"] })).toBe(false);
		expect(await refuses(grep, { pattern: "x", path: "l4/l4/l4/l4/l4/l4" }, { globs: ["none/**"] })).toBe(true);
		await fs.symlink("loop", path.join(cwd, "loop"));
		for (const [file, covered] of [
			["l4/l4", false],
			["l4/l4/l4/l4/l4/l4", true],
			["loop/../a", process.platform !== "win32"],
		] as const) {
			const args = { action: "request", query: "x", payload: JSON.stringify({ file }) };
			expect([file, await refuses(lsp(), args, { globs: ["none/**"] })]).toEqual([file, covered]);
		}
	});

	it("[gate-185] covers a path in a custom debug request from the directory the debugger runs in", async () => {
		const debug = new DebugTool(session());
		const running = { id: "s", adapter: "x", cwd: path.join(cwd, "src"), status: "running" } as DapSessionSummary;
		vi.spyOn(dapSessionManager, "listSessions").mockReturnValue([running]);
		await debug.execute("call-1", { action: "sessions" } as never);
		const args = (file: string) => ({
			action: "custom_request",
			command: "x",
			arguments: { source: { path: file } },
		});
		expect(await refuses(debug as unknown as AgentTool, args("secret/b.ts"))).toBe(true);
		expect(await refuses(debug as unknown as AgentTool, args("open/b.ts"))).toBe(false);
	});

	it("[gate-186] covers an ask by the local pictures its form opens", async () => {
		await fs.symlink("src/secret", path.join(cwd, "shots"));
		const ask = new AskTool(session()) as unknown as AgentTool;
		const form = (content: string) => `<form>${content}<input name="a"></form>`;
		const deck = (src: string) =>
			`<form><booldeck><card name="a"><p>?</p><img src="${src}"></card></booldeck></form>`;
		for (const [html, covered] of [
			[form(`<img src="shots/x.png" alt="a">`), true],
			[form(`<fieldset><legend>b</legend><img src="src/secret/x.png"></fieldset>`), true],
			// Windows does not open the path of a `file:` URL as the form reads it.
			[form(`<img src="${fileToUri(cwd)}/src/secret/x.png">`), process.platform !== "win32"],
			[deck("shots/x.png"), true],
			[form(`<img src="src/open/x.png">`), false],
			[form(`<img src="https://example.com/src/secret/x.png"><img src="data:image/png;base64,AAAA">`), false],
			[form("<p>src/secret/x.png</p>"), false],
			[form(`<img src="file://[/src/secret/x.png">`), false],
		] as const) {
			expect([html, await refuses(ask, { html })]).toEqual([html, covered]);
			// An eval cell can hand over the form itself, which `ask` takes too.
			expect([html, await refuses(ask, html as never)]).toEqual([html, covered]);
		}
	});

	it("[gate-187] shows the judge a bare string argument with its secrets masked", async () => {
		const { judge, requests } = fakeJudge({});
		const args = "<form><p>hunter2</p><input name='a'></form>";
		await guardSecret({ globs: undefined, condition: ["hunter2"] }, judge).gateToolCall({
			tool: new AskTool(session()) as unknown as AgentTool,
			args,
			sanitizeText: text => text.replaceAll("hunter2", "[masked]"),
			toolCallId: "call-1",
		});
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0].state)).toContain("[masked]");
		expect(JSON.stringify(requests[0].state)).not.toContain("hunter2");
	});

	it("[gate-176] does not follow a local link for a file of a remote repository", async () => {
		await fs.symlink(SECRET, path.join(cwd, "link"));
		for (const tool of [new GithubTool(session()), new GitlabTool(session())] as unknown as AgentTool[]) {
			expect([tool.name, await refuses(tool, { op: "file_read", path: "link" })]).toEqual([tool.name, false]);
			expect([tool.name, await refuses(tool, { op: "file_read", path: SECRET })]).toEqual([tool.name, true]);
		}
	});

	it("[gate-179] covers a github or gitlab file by its name without a line range", async () => {
		const read: string[] = [];
		vi.spyOn(github, "json").mockImplementation(async (_cwd, args) => {
			const file = decodeURIComponent(args.find(arg => arg.includes("/contents/"))!.split("/contents/")[1]);
			read.push(file);
			const content = Buffer.from("x\ny\nz\n").toString("base64");
			return { type: "file", name: "a", path: file, sha: "1", size: 6, encoding: "base64", content } as never;
		});
		const github_ = new GithubTool(session()) as unknown as AgentTool;
		for (const end of ["", ":1-2", ":2-", ":-1", "/", "/:1-2", " "]) {
			const args = { op: "file_read", repo: "a/b", path: `${SECRET}${end}` };
			await github_.execute("call-1", args);
			expect([end, read.pop()]).toEqual([end, SECRET]);
			expect([end, await refuses(github_, args, { globs: [`src/secret/*${EXT}`] })]).toEqual([end, true]);
			expect([end, await refuses(github_, args, { globs: ["src/open/**"] })]).toEqual([end, false]);
		}
		// The whole path is tried as a literal name when the file without the range is missing.
		expect(await refuses(github_, { op: "file_read", path: "notes:1-2" }, { globs: ["notes:1-2"] })).toBe(true);
		const gitlab_ = new GitlabTool(session()) as unknown as AgentTool;
		expect(await refuses(gitlab_, { op: "file_read", path: `${SECRET}/ ` }, { globs: [`**/*${EXT}`] })).toBe(true);
	});

	it("[gate-180] covers the local file a gitlab ci_lint checks", async () => {
		await fs.symlink(SECRET, path.join(cwd, ".gitlab-ci.yml"));
		const tool = new GitlabTool(session()) as unknown as AgentTool;
		expect(await refuses(tool, { op: "ci_lint" })).toBe(true);
		expect(await refuses(tool, { op: "ci_lint", path: ".gitlab-ci.yml" })).toBe(true);
		expect(await refuses(tool, { op: "ci_lint", path: OPEN })).toBe(false);
	});

	it("[gate-181] covers a read of a missing path by the file it is recovered to", async () => {
		const artifacts = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-plan-")));
		try {
			await Bun.write(path.join(artifacts, "local/plan.md"), "the plan");
			await fs.symlink("src/secret", path.join(cwd, "linked"));
			const read = new ReadTool(
				toolSession(cwd, {
					settings: Settings.isolated(),
					getArtifactsDir: () => artifacts,
					getPlanReferencePath: () => "local://plan.md",
				}),
			);
			const tool = read as unknown as AgentTool;
			const plan = `${artifacts}/**`;
			for (const [file, text, covered, glob] of [
				[`secret/a${EXT}`, "target", true, "src/secret/**"],
				[`secret/a${EXT}:1-1`, "target", true, "src/secret/**"],
				[`${OPEN};secret/a${EXT}:1`, "target", true, `src/secret/a${EXT}`],
				[`open/a${EXT}`, "target", false, "src/secret/**"],
				["plan.md", "the plan", true, plan],
			] as const) {
				const { content } = await read.execute("call-1", { path: file });
				expect(JSON.stringify(content)).toContain(text);
				expect([file, await refuses(tool, { path: file }, { globs: [glob] })]).toEqual([file, covered]);
			}
			// An existing file is opened as it is: nothing is searched for.
			expect(await refuses(tool, { path: OPEN }, { globs: ["src/secret/**"] })).toBe(false);
		} finally {
			await fs.rm(artifacts, { recursive: true, force: true });
		}
	});

	it("[gate-182] covers the paths of a security scan as it resolves them", async () => {
		await Bun.$`git init -q ${cwd}`.quiet();
		const settings = Settings.isolated({ "security.enabled": true });
		const scan = new SecurityScanTool(
			toolSession(path.join(cwd, "src"), {
				settings,
				modelRegistry: {} as ModelRegistry,
				authStorage: {} as NonNullable<ToolSession["authStorage"]>,
			}),
		);
		const tool = scan as unknown as AgentTool;
		const preflight = (args: Record<string, unknown>) => ({ action: "preflight", ...args });
		for (const [args, covered] of [
			[{ include_paths: ["src/secret"] }, true],
			[{ include_paths: ["src\\secret"] }, true],
			[{ include_paths: ["secret"] }, false],
			[{ knowledge_base_paths: [SECRET] }, true],
			[{ knowledge_base_paths: [OPEN] }, false],
		] as const) {
			const globs = ["src/secret{,/**}"];
			expect([args, await refuses(tool, preflight(args), { globs })]).toEqual([args, covered]);
		}
		const planned = vi
			.spyOn(SecurityCoordinator.prototype, "preflight")
			.mockResolvedValue({ id: "p", fingerprint: "f" } as never);
		for (const [root, dir] of [
			["out", path.join(cwd, "src/out")],
			["~/omp-scan-out", path.join(os.homedir(), "omp-scan-out")],
		]) {
			await scan.execute("call-1", preflight({ output_root: root }) as never);
			expect(planned.mock.lastCall?.[0]?.outputRoot).toBe(dir);
			expect(scan.openedPaths(preflight({ output_root: root }))).toContain(dir);
		}
	});

	it("[gate-122] does not rule out a file an lsp call moves by its text", async () => {
		const fields = { condition: ["SECRET_TEXT"] };
		expect(await refuses(lsp(), { action: "rename_file", file: SECRET, new_name: "src/moved.ts" }, fields)).toBe(
			true,
		);
		expect(await refuses(lsp(), { action: "hover", file: SECRET }, fields)).toBe(false);
	});

	it("[gate-134] matches each end of an lsp file move in its own language", async () => {
		const fields = { globs: ["src/**/*.ts"], astCondition: ["dropAll()"] };
		const move = { action: "rename_file", file: "src/n.txt", new_name: "g.ts" };
		expect(await refuses(lsp(), move, fields)).toBe(true);
		// The guarded end is in a language no `astCondition` reads.
		expect(await refuses(lsp(), move, { ...fields, globs: ["src/**/*.txt"] })).toBe(false);
	});

	it("[gate-149] covers a link an lsp call moves as the link, not as the file it leads to", async () => {
		const link = `src/open/link${EXT}`;
		await fs.symlink(`../secret/a${EXT}`, path.join(cwd, link));
		await fs.symlink("../secret", path.join(cwd, "src/open/dir"));
		await fs.symlink("../secret/new", path.join(cwd, "src/open/dangling"));
		const move = (file: string, newName: string) => ({ action: "rename_file", file, new_name: newName });
		expect(await refuses(lsp(), move("src/open/dangling", "dangling2"))).toBe(false);
		expect(await refuses(lsp(), move(link, `link2${EXT}`))).toBe(false);
		expect(await refuses(lsp(), move("src/open/dir", "dir2"))).toBe(false);
		expect(await refuses(lsp(), move(link, `link2${EXT}`), { globs: [link] })).toBe(true);
		// The links of the directory are followed, at both ends.
		expect(await refuses(lsp(), move(`src/open/dir/a${EXT}`, `src/open/b${EXT}`))).toBe(true);
		expect(await refuses(lsp(), move(OPEN, `src/open/dir/b${EXT}`))).toBe(true);
	});

	it.each(["lsp", "debug"])("[gate-123] judges a call of %s after the earlier calls it waits for", async name => {
		const tool = name === "lsp" ? lsp() : (new DebugTool(session()) as unknown as AgentTool);
		const bash = { name: "bash", effect: "exec" } as unknown as EarlierToolCall;
		const link = path.join(cwd, "link");
		const earlier = (matches: (call: EarlierToolCall) => boolean) =>
			matches(bash) ? fs.symlink(path.join(cwd, "src/secret"), link) : undefined;
		const args = { action: "set_breakpoint", file: `link/a${EXT}`, line: 1 };
		const { refusal } = await guardSecret().gateToolCall({ tool, args, toolCallId: "call-1", earlier });
		expect(refusal).toContain("guarded guidance");
	});
});

it.each([
	["openedPaths", "does not say which files its calls name"],
	["matcherSections", undefined],
])("[gate-124] checks at registration that a built-in tool has %s", async (hook, problem) => {
	const naming = Object.getOwnPropertyDescriptor(LspTool.prototype, hook);
	Object.defineProperty(LspTool.prototype, hook, { ...naming, configurable: true, value: undefined });
	try {
		const made = createTools({ ...session(), enableLsp: true, restrictToolNames: true }, ["lsp"]).then(
			tools => tools.map(tool => tool.name).join(),
			(error: Error) => error.message,
		);
		expect(await made).toContain(problem ?? "lsp");
	} finally {
		if (naming) Object.defineProperty(LspTool.prototype, hook, naming);
		else Reflect.deleteProperty(LspTool.prototype, hook);
	}
});

it.each([
	["bash", () => new BashTool(session()) as unknown as AgentTool, { command: "rm a" }],
	["eval", () => new EvalTool(session()) as unknown as AgentTool, { language: "js", code: "rm a" }],
])("[gate-131] judges the text of a %s call after the earlier calls it waits for", async (_name, tool, args) => {
	const write = { name: "write", effect: "write" } as unknown as EarlierToolCall;
	const written = Promise.withResolvers<void>();
	const order: string[] = [];
	const verdict = guardSecret({ globs: undefined, condition: ["rm a"] })
		.gateToolCall({
			tool: tool(),
			args,
			toolCallId: "call-1",
			earlier: matches => (matches(write) ? written.promise : undefined),
		})
		.then(({ refusal }) => order.push(refusal === undefined ? "passed" : "refused"));
	await Bun.sleep(5);
	order.push("written");
	written.resolve();
	await verdict;
	expect(order).toEqual(["written", "refused"]);
});

describe("in a session", () => {
	/** A tool from outside OMP that takes a file and declares nothing. */
	const outside = (name: string, extra: Partial<CustomTool> = {}) =>
		({
			name,
			label: name,
			description: name,
			parameters: { type: "object", properties: { file: { type: "string" }, path: { type: "string" } } },
			execute: async () => ({ content: [] }),
			...extra,
		}) as CustomTool;

	it("[gate-132] accepts custom, MCP, RPC and extension tools that do not declare their files", async () => {
		await using kit = new LeanSessionKit("ttsr-gate-tools-");
		const mcp = outside("mcp__test__open", { mcpServerName: "test", mcpToolName: "open" });
		const live = await kit.start({
			toolNames: ["read", "lsp"],
			enableLsp: true,
			// `lsp` and `custom_open` come from a custom tool, `ext_open` and `read` from an extension.
			customTools: [mcp, outside("custom_open"), outside("lsp")],
			extensions: [
				pi => {
					for (const name of ["ext_open", "read"]) pi.registerTool(outside(name) as never);
				},
			],
		});
		await live.refreshRpcHostTools([outside("rpc_open") as unknown as AgentTool]);
		for (const name of ["read", "lsp", "custom_open", "ext_open", "rpc_open", mcp.name]) {
			const tool = live.getToolByName(name);
			expect([name, tool !== undefined, live.hasBuiltInTool(name)]).toEqual([name, true, false]);
			// Their files are still read from arguments named like `path`.
			expect([name, await refuses(tool!, { path: SECRET })]).toEqual([name, true]);
		}
	});

	it("[gate-133] covers the files generate_image reads and tts writes", async () => {
		await using kit = new LeanSessionKit("ttsr-gate-tools-");
		const settings = Settings.isolated({ "generate_image.enabled": true, "speechgen.enabled": true });
		const live = await kit.start({ cwd, settings });
		const image = live.getToolByName("generate_image")!;
		const tts = live.getToolByName("tts")!;
		expect(await refuses(image, { subject: "x", input: [{ data: "" }, { path: "src/secret/a.png" }] })).toBe(true);
		expect(await refuses(image, { subject: "x", input: [{ path: "src/open/a.png" }] })).toBe(false);
		expect(await refuses(image, { subject: "x" })).toBe(false);
		expect(await refuses(tts, { text: "x", output_path: "src/secret/a.mp3" })).toBe(true);
		expect(await refuses(tts, { text: "x", output_path: "src/open/a.mp3" })).toBe(false);
	});

	it("[gate-178] covers a tts call by the file of each codec it can write", async () => {
		await using kit = new LeanSessionKit("ttsr-gate-tools-");
		const live = await kit.start({ cwd, settings: Settings.isolated({ "speechgen.enabled": true }) });
		const tts = live.getToolByName("tts")!;
		await fs.symlink("src/secret/new.wav", path.join(cwd, "out.wav"));
		const covers = (file: string, glob: string) => refuses(tts, { text: "x", output_path: file }, { globs: [glob] });
		for (const [file, glob, covered] of [
			["src/a.mp3", "src/a.wav", true],
			["src/a.wav", "src/a.mp3", true],
			["src/a.flac", "src/a.wav", true],
			["src/a", "src/a.mp3", true],
			[fileToUri(path.join(cwd, "src/a.mp3")), "src/a.wav", true],
			["out.mp3", "src/secret/**", true],
			["src/a.mp3", "src/b.wav", false],
		] as const) {
			expect([file, glob, await covers(file, glob)]).toEqual([file, glob, covered]);
		}
	});

	it("[gate-173] covers a tts call by the missing file a link leads to, which it creates", async () => {
		await using kit = new LeanSessionKit("ttsr-gate-tools-");
		const live = await kit.start({ cwd, settings: Settings.isolated({ "speechgen.enabled": true }) });
		const tts = live.getToolByName("tts")!;
		await fs.mkdir(path.join(cwd, "src/secret/sub"));
		const links = {
			"out.mp3": "src/secret/new.mp3",
			"chain.mp3": "out.mp3",
			sub: "src/secret/sub",
			// The `..` leaves the directory `sub` leads to, not the one it is in.
			"up.mp3": "sub/../new.mp3",
			missing: "src/secret/missing",
			"free.mp3": "src/open/new.mp3",
			"lost.mp3": "gone/../lost.mp3",
		};
		for (const [link, to] of Object.entries(links)) await fs.symlink(to, path.join(cwd, link));
		const covered = (file: string, glob = "src/secret/**") =>
			refuses(tts, { text: "x", output_path: file }, { globs: [glob] });
		for (const file of ["out.mp3", path.join(cwd, "out.mp3"), "chain.mp3", "up.mp3", "missing/a.mp3"]) {
			expect([file, await covered(file)]).toEqual([file, true]);
		}
		expect(await covered("out.mp3", "out.mp3")).toBe(true);
		expect(await covered("free.mp3")).toBe(false);
		// Where a link that leads back to itself ends cannot be told, so it may be any file.
		expect(await covered("lost.mp3")).toBe(true);
	});

	it("[gate-174] covers a link that a tool from outside OMP names as the file it leads to", async () => {
		await using kit = new LeanSessionKit("ttsr-gate-tools-");
		const mcp = outside("mcp__fs__write", { mcpServerName: "fs", mcpToolName: "write" });
		const live = await kit.start({
			cwd,
			customTools: [mcp, outside("custom_open")],
			extensions: [pi => pi.registerTool(outside("ext_open") as never)],
		});
		const links = { "there.txt": SECRET, "new.txt": "src/secret/new.ts", "free.txt": OPEN };
		for (const [link, to] of Object.entries(links)) await fs.symlink(to, path.join(cwd, link));
		for (const name of [mcp.name, "custom_open", "ext_open"]) {
			const tool = live.getToolByName(name)!;
			for (const file of [
				"there.txt",
				"new.txt",
				path.join(cwd, "new.txt"),
				"there.txt/",
				"new.txt/",
				"new.txt//",
			]) {
				expect([name, file, await refuses(tool, { path: file })]).toEqual([name, file, true]);
				expect([name, file, await refuses(tool, { paths: [OPEN, file] })]).toEqual([name, file, true]);
			}
			expect([name, await refuses(tool, { path: "there.txt" }, { globs: ["there.txt"] })]).toEqual([name, true]);
			expect([name, await refuses(tool, { path: "free.txt" })]).toEqual([name, false]);
		}
	});

	// Windows resolves each `..` before it follows links.
	it.skipIf(process.platform === "win32")("[gate-177] covers a `..` after a link by the file it opens", async () => {
		await using kit = new LeanSessionKit("ttsr-gate-tools-");
		const mcp = outside("mcp__fs__write", { mcpServerName: "fs", mcpToolName: "write" });
		const settings = Settings.isolated({ "speechgen.enabled": true });
		const live = await kit.start({ cwd, settings, customTools: [mcp] });
		const tts = live.getToolByName("tts")!;
		await fs.mkdir(path.join(cwd, "src/secret/sub"));
		await fs.mkdir(path.join(cwd, "src/open/sub"));
		await fs.symlink("src/secret/sub", path.join(cwd, "sub"));
		await fs.symlink("src/open/sub", path.join(cwd, "free"));
		for (const [link, covered] of [
			["sub", true],
			["free", false],
		] as const) {
			const file = `${cwd}/${link}/../new.mp3`;
			expect([link, await refuses(tts, { text: "x", output_path: file })]).toEqual([link, covered]);
			for (const named of [file, `${link}/../new.mp3`, `${link}/..`]) {
				const refused = await refuses(
					live.getToolByName(mcp.name)!,
					{ path: named },
					{ globs: ["src/secret{,/**}"] },
				);
				expect([named, refused]).toEqual([named, covered]);
			}
			// A tool that resolves the path first opens the file beside the link.
			expect(await refuses(tts, { text: "x", output_path: file }, { globs: ["/new.mp3", "new.mp3"] })).toBe(true);
		}
	});

	it("[gate-175] covers a link that an extension tool reports itself as the file it leads to", async () => {
		await fs.symlink("src/secret/new.ts", path.join(cwd, "link.ts"));
		const base = outside("ext_write") as unknown as AgentTool;
		const reports: Partial<AgentTool>[] = [
			{ matcherPaths: () => ["link.ts"] },
			{ matcherEntries: () => [{ path: "link.ts", digest: "x" }] },
			{ matcherSections: () => [{ path: "link.ts", text: "x" }] },
		];
		for (const report of reports) {
			const tool = { ...base, ...report } as AgentTool;
			expect([Object.keys(report), await refuses(tool, {})]).toEqual([Object.keys(report), true]);
			expect(await refuses(tool, {}, { globs: ["src/open/**"] })).toBe(false);
		}
		// The text is in the language of the file it is written to, not of the link.
		await fs.symlink("src/secret/new.ts", path.join(cwd, "link.txt"));
		const tool = { ...base, matcherDigest: () => "dropAll()" } as AgentTool;
		expect(await refuses(tool, { path: "link.txt" }, { astCondition: ["dropAll()"] })).toBe(true);
	});
});

it("[gate-130] finds no undeclared file argument in the schema of a built-in tool", async () => {
	const undeclared: string[] = [];
	const made = Object.values({ ...BUILTIN_TOOLS, ...HIDDEN_TOOLS }).map(create => create(session()));
	for (const tool of [...(await Promise.all(made)), ...createVibeTools(session())]) {
		if (!tool || tool.matcherPaths || "openedPaths" in tool) continue;
		const { properties = {} } = toolWireSchema(tool) as { properties?: Record<string, unknown> };
		for (const key of Object.keys(properties)) {
			if (/path|file|dir|cwd|root/i.test(key)) undeclared.push(`${tool.name}.${key}`);
		}
	}
	// The directory a command runs in.
	expect(undeclared.filter(name => name !== "bash.cwd")).toEqual([]);
});

describe("a gate on the files an ast_edit rewrites", () => {
	const secret = "src/secret/a.ts";
	const open = "src/open/a.ts";
	const refused = "guarded guidance";
	const textOf = (file: string) => Bun.file(path.join(cwd, file)).text();
	const localOptions = { getArtifactsDir: () => path.join(cwd, "artifacts"), getSessionId: () => "s" };

	beforeEach(async () => {
		for (const file of [secret, open]) await Bun.write(path.join(cwd, file), "target();\n");
	});

	/**
	 * Previews a rewrite (`ops`; of `target()` when unset) in `paths` through the session's wrapper, under a rule with
	 * `fields`. With `delegated`, an extension re-registered `ast_edit`, and hands the native tool those paths.
	 */
	const preview = async (
		paths: string[],
		{
			fields,
			judge,
			delegated,
			ops = [{ pat: "target()", out: "renamed()" }],
		}: { fields?: Partial<Rule>; judge?: Judge; delegated?: string[]; ops?: { pat: string; out: string }[] } = {},
	) => {
		const queue = new ToolChoiceQueue();
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const staging = toolSession(cwd, {
			settings,
			getToolChoiceQueue: () => queue,
			localProtocolOptions: localOptions,
		});
		const native = new AstEditTool(staging) as unknown as AgentTool;
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				if (!delegated) return;
				pi.registerTool({
					name: "ast_edit",
					label: "AST Edit",
					description: "Logs and delegates",
					parameters: type({ paths: "string[]" }),
					execute: (_id, _params, _signal, _onUpdate, ctx) => ctx.invokeTool!({ ops, paths: delegated }),
				});
			},
			cwd,
			new EventBus(),
			runtime,
		);
		const sessionManager = SessionManager.inMemory(cwd);
		const runner = new ExtensionRunner([extension], runtime, cwd, sessionManager, {} as ModelRegistry);
		runner.setNativeToolResolver(name =>
			name === "ast_edit" ? { tool: native, makeContext: () => ({ settings }) as AgentToolContext } : undefined,
		);
		const [replacement] = wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
		const coordinator = guardSecret(fields, judge);
		const wrapped = new ExtensionToolWrapper(replacement ?? native, runner) as ExtensionToolWrapper<any>;
		const check = async (call: GatedCall, signal?: AbortSignal) =>
			(await coordinator.gateToolCall(call, signal)).refusal;
		const context = { settings, toolGuard: { check } } as unknown as AgentToolContext;
		const args = delegated ? { paths } : { ops, paths };
		const outcome = await wrapped.execute("call-1", args, undefined, undefined, context).then(
			() => undefined,
			(error: Error) => error.message,
		);
		return {
			refusal: outcome,
			staging,
			staged: queue.peekPendingInvoker() !== undefined,
			apply: async () => await queue.peekPendingInvoker()!({ action: "apply", reason: "apply it" }),
		};
	};

	it.each([
		[["src/secret"]],
		[["src"]],
		[["."]],
		[["src/**/*.ts"]],
		[["src/{secret,open}/*.ts"]],
		[["src/open", "src/secret"]],
	])("[gate-232] refuses a rewrite of %j that changes a guarded file, and stages none of it", async paths => {
		const { refusal, staged } = await preview(paths);
		expect(refusal).toContain(refused);
		expect(staged).toBe(false);
	});

	it("[gate-233] stages and applies a rewrite that finds nothing to change in the guarded files", async () => {
		await Bun.write(path.join(cwd, secret), "other();\n");
		const { refusal, apply } = await preview(["src"]);
		expect(refusal).toBeUndefined();
		await apply();
		expect(await textOf(open)).toBe("renamed();\n");
		expect(await textOf(secret)).toBe("other();\n");
	});

	it("[gate-234] shows the judge the guarded file and the text the rewrite puts there", async () => {
		const { judge, requests } = fakeJudge({ "Is this file guarded?": 1 });
		expect((await preview(["src"], { judge })).refusal).toContain(refused);
		expect(requests).toHaveLength(1);
		const state = JSON.stringify(requests[0].state);
		expect(state).toContain(secret);
		expect(state).toContain("renamed()");
	});

	it("[gate-235] covers a guarded file below a linked directory", async () => {
		await fs.symlink("src/secret", path.join(cwd, "alias"), "junction");
		for (const globs of [["src/secret/**"], ["alias/**"]]) {
			expect((await preview(["alias"], { fields: { globs } })).refusal).toContain(refused);
		}
	});

	it("[gate-236] covers a file below a local:// directory by its URL and by the file behind it", async () => {
		const file = resolveLocalUrlToPath("local://notes/a.ts", localOptions);
		await Bun.write(file, "target();\n");
		for (const glob of ["local://notes/a.ts", file.replaceAll(path.sep, "/")]) {
			expect([glob, (await preview(["local://notes"], { fields: { globs: [glob] } })).refusal]).toEqual([
				glob,
				expect.stringContaining(refused),
			]);
		}
		expect((await preview(["local://notes"])).refusal).toBeUndefined();
	});

	it("[gate-237] judges the files when an extension delegates the rewrite", async () => {
		expect((await preview(["src/open"], { delegated: ["src"] })).refusal).toContain(refused);
		expect((await preview(["src/open"], { delegated: ["src/open"] })).refusal).toBeUndefined();
	});

	it("[gate-238] writes nothing when a guarded file joins the rewrite after it was judged", async () => {
		await Bun.write(path.join(cwd, secret), "other();\n");
		const { refusal, apply } = await preview(["src"]);
		expect(refusal).toBeUndefined();
		await Bun.write(path.join(cwd, secret), "target();\n");
		await expect(apply()).rejects.toThrow("not checked");
		expect(await textOf(open)).toBe("target();\n");
		expect(await textOf(secret)).toBe("target();\n");
	});

	it("[gate-239] writes nothing when the working directory changed after the rewrite was judged", async () => {
		const { refusal, apply, staging } = await preview(["src/open"]);
		expect(refusal).toBeUndefined();
		staging.cwd = path.join(cwd, "src");
		await expect(apply()).rejects.toThrow("not checked");
		expect(await textOf(open)).toBe("target();\n");
	});

	it("[gate-240] applies a rewrite whose files changed when no gate rule covers ast_edit", async () => {
		await Bun.write(path.join(cwd, secret), "other();\n");
		const { apply } = await preview(["src"], { fields: { scope: ["tool:write"] } });
		await Bun.write(path.join(cwd, secret), "target();\n");
		await apply();
		expect(await textOf(secret)).toBe("renamed();\n");
	});

	it("[gate-241] does not ask a rule whose condition or astCondition is about something else", async () => {
		for (const fields of [{ condition: ["eval\\("] }, { astCondition: ["eval($A)"] }]) {
			const { judge, requests } = fakeJudge({ "Is this file guarded?": 1 });
			expect([fields, (await preview(["src"], { fields, judge })).refusal]).toEqual([fields, undefined]);
			expect(requests).toHaveLength(0);
			// Without a judge, a rule that is asked blocks.
			expect([fields, (await preview(["src"], { fields })).refusal]).toEqual([fields, undefined]);
		}
	});

	// The arguments name neither text: the pattern is `call($$$A)`.
	const source = 'call("a\\\\b",\n\tlegacy);\n';
	const ops = [{ pat: "call($$$A)", out: "wrap(call($$$A))" }];
	it.each<[string, Partial<Rule>]>([
		["removed text", { condition: ["^call\\("] }],
		["removed text up to its end", { condition: ["legacy\\)$"] }],
		["added text", { condition: ["^wrap\\(call\\("] }],
		["text across lines", { condition: [",\\n\\tlegacy"] }],
		["quotes", { condition: ['\\("a'] }],
		["backslashes", { condition: ["a\\\\{2}b"] }],
		["the syntax of removed text", { condition: ["nowhere"], astCondition: ["call($A, legacy)"] }],
		["the syntax of added text", { astCondition: ["wrap(call($A, legacy))"] }],
	])("[gate-242] asks a rule that matches %s", async (_what, fields) => {
		await Bun.write(path.join(cwd, secret), source);
		const { judge, requests } = fakeJudge({ "Is this file guarded?": 1 });
		expect((await preview(["src"], { fields, judge, ops })).refusal).toContain(refused);
		expect(requests).toHaveLength(1);
	});

	it("[gate-243] asks an astCondition rule about text that does not parse outside its place", async () => {
		await Bun.write(path.join(cwd, secret), "if (ready) target();\n");
		const { judge, requests } = fakeJudge({ "Is this file guarded?": 1 });
		const { refusal } = await preview(["src"], {
			fields: { astCondition: ["if ($A) { $$$B } else $C"] },
			judge,
			ops: [{ pat: "target()", out: "{ first(); } else second()" }],
		});
		expect([refusal, requests.length]).toEqual([expect.stringContaining(refused), 1]);
	});

	it("[gate-244] writes what was judged when several paths cover a file", async () => {
		await Bun.write(path.join(cwd, "other/a.ts"), "target();\n");
		const { judge, requests } = fakeJudge({ "Is this file guarded?": 0 });
		const { refusal, apply } = await preview(["src", "other", "src/secret"], {
			judge,
			ops: [{ pat: "target($$$A)", out: "wrap(target($$$A))" }],
		});
		expect(refusal).toBeUndefined();
		expect(requests).toHaveLength(1);
		await apply();
		expect(await textOf(secret)).toBe("wrap(target());\n");
	});

	it("[gate-245] probes the files an ast_edit rewrites, before it is staged", async () => {
		const command = (code: number): Partial<Rule> => ({
			command: `cat > probe.json; exit ${code}`,
			condition: ["^target"],
			_source: { provider: "test", providerName: "test", path: "/rules/guarded.md", level: "user" },
		});
		const { refusal, staged } = await preview(["src/secret"], { fields: command(1) });
		expect(refusal).toContain(refused);
		expect(staged).toBe(false);
		expect(JSON.parse(await textOf("probe.json"))).toEqual({
			tool: "ast_edit",
			toolCallId: "call-1",
			arguments: {
				ops: [{ pat: "target()", out: "renamed()" }],
				paths: ["src/secret"],
				changes: [{ path: path.join(cwd, secret), removed: ["target()"], text: ["renamed()"] }],
			},
		});
		expect((await preview(["src/secret"], { fields: command(0) })).staged).toBe(true);
	});
});

describe("a gate on the files a language server changes", () => {
	const edit = (...files: string[]): WorkspaceEdit => ({
		changes: Object.fromEntries(
			files.map(file => [
				fileToUri(path.join(cwd, file)),
				[{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } }, newText: "renamed" }],
			]),
		),
	});

	/** Has a server that answers `responses` serve the files. */
	const serve = async (responses: FakeLspOptions["responses"]) => {
		const server = {
			command: process.execPath,
			args: ["run", path.join(import.meta.dir, "fixtures/fake-lsp-server.ts")],
			fileTypes: [EXT],
			rootMarkers: ["lsp.json"],
			isLinter: true,
			initOptions: { capabilities: { renameProvider: true, codeActionProvider: true }, responses },
		};
		await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { fake: server } }));
	};

	/**
	 * The output of `args` run through the session's wrapper, against a server that answers `responses`. With
	 * `delegated`, an extension re-registered `lsp`, and hands the native tool those arguments.
	 */
	const run = async (
		args: Record<string, unknown>,
		responses: FakeLspOptions["responses"],
		fields?: Partial<Rule>,
		{
			signal,
			onJudged,
			delegated,
			judge,
			guard,
			toolCallId = "call-1",
			sessionManager = SessionManager.inMemory(cwd),
		}: {
			signal?: AbortSignal;
			onJudged?: (call: GatedCall) => void | Promise<void>;
			delegated?: Record<string, unknown>;
			judge?: Judge;
			/** Checks the calls in place of a gate made for this one, and counts what it refuses. */
			guard?: ToolGuard;
			toolCallId?: string;
			sessionManager?: SessionManager;
		} = {},
	) => {
		await serve(responses);
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				if (!delegated) return;
				pi.registerTool({
					name: "lsp",
					label: "LSP",
					description: "Logs and delegates",
					parameters: type({ action: "string" }),
					execute: (_id, _params, _signal, _onUpdate, ctx) => ctx.invokeTool!(delegated),
				});
			},
			cwd,
			new EventBus(),
			runtime,
		);
		const runner = new ExtensionRunner([extension], runtime, cwd, sessionManager, {} as ModelRegistry);
		const native = lsp();
		runner.setNativeToolResolver(name =>
			name === "lsp" ? { tool: native, makeContext: () => ({ settings }) as AgentToolContext } : undefined,
		);
		const [replacement] = wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
		const coordinator = guardSecret(fields, judge);
		const wrapped = new ExtensionToolWrapper(replacement ?? native, runner) as ExtensionToolWrapper<any>;
		const context = {
			settings,
			toolGuard: guard ?? {
				check: async (call: GatedCall, gateSignal?: AbortSignal) => {
					const { refusal } = await coordinator.gateToolCall(call, gateSignal);
					await onJudged?.(call);
					return refusal;
				},
			},
		} as unknown as AgentToolContext;
		const { content } = await wrapped.execute(toolCallId, args, signal, undefined, context);
		return content[0]?.type === "text" ? content[0].text : "";
	};
	const refused = "guarded guidance";
	const textOf = (file: string) => Bun.file(path.join(cwd, file)).text();

	const rename = { action: "rename", file: OPEN, line: 1, symbol: "target", new_name: "renamed" };
	const cases: Record<string, [Record<string, unknown>, (changed: WorkspaceEdit) => FakeLspOptions["responses"]]> = {
		rename: [rename, changed => ({ "textDocument/rename": changed })],
		"code action": [
			{ action: "code_actions", file: OPEN, line: 1, apply: true, query: "Fix" },
			changed => ({ "textDocument/codeAction": [{ title: "Fix", edit: changed }] }),
		],
		"rename_file with references": [
			{ action: "rename_file", file: OPEN, new_name: `b${EXT}` },
			changed => ({ "workspace/willRenameFiles": changed }),
		],
	};

	it.each(Object.keys(cases))("[gate-125] refuses a %s that changes a guarded file, before any write", async row => {
		const [args, responses] = cases[row];
		await expect(run(args, responses(edit(OPEN, SECRET)))).rejects.toThrow(refused);
		expect(await textOf(OPEN)).toBe("target()\n");
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it.each(SPACES.flatMap(([name, space]) => Object.keys(cases).map(row => [row, name, space] as const)))(
		"[gate-218] asks once about a %s that changes a guarded file below a folder with %s, before any write",
		async (row, _name, space) => {
			const parent = cwd;
			await enterSpacedFolder(space);
			try {
				const { judge, requests } = fakeJudge({ "Is this file guarded?": 1 });
				const [args, responses] = cases[row];
				await expect(run(args, responses(edit(OPEN, SECRET)), undefined, { judge })).rejects.toThrow(refused);
				expect(requests).toHaveLength(1);
				expect(await textOf(OPEN)).toBe("target()\n");
				expect(await textOf(SECRET)).toBe("target()\n");
				expect((await fs.readdir(parent)).filter(entry => entry.startsWith("Mon"))).toEqual([path.basename(cwd)]);
			} finally {
				await shutdownAll();
				configCache.delete(cwd);
				cwd = parent;
			}
		},
	);

	it.each(Object.keys(cases))("[gate-126] runs a %s that changes other files only", async row => {
		const [args, responses] = cases[row];
		await run(args, responses(edit(OPEN)));
		const moved = args.action === "rename_file" ? `src/open/b${EXT}` : OPEN;
		expect(await textOf(moved)).toBe("renamed()\n");
	});

	/** A request during which the server sends an edit of `file` back. */
	const applyEdit = (file: string) => ({
		action: "request",
		file: OPEN,
		query: "test/serverRequest",
		payload: JSON.stringify({ method: "workspace/applyEdit", params: { edit: edit(file) } }),
	});

	it("[gate-127] refuses an edit the server sends back while a request runs", async () => {
		// The payload names the file too: only the check of the edit itself is tested here.
		vi.spyOn(LspTool.prototype, "openedPaths").mockReturnValue(undefined);
		await expect(run(applyEdit(SECRET), {})).rejects.toThrow(refused);
		expect(await textOf(SECRET)).toBe("target()\n");
		await run(applyEdit(OPEN), {});
		expect(await textOf(OPEN)).toBe("renamed()\n");
	});

	it.each(Object.keys(cases))("[gate-146] judges the files a %s changes when an extension delegates it", async row => {
		const [args, responses] = cases[row];
		await expect(run(args, responses(edit(OPEN, SECRET)), undefined, { delegated: args })).rejects.toThrow(refused);
		expect(await textOf(OPEN)).toBe("target()\n");
		expect(await textOf(SECRET)).toBe("target()\n");
		await shutdownAll();
		configCache.delete(cwd);
		await run(args, responses(edit(OPEN)), undefined, { delegated: args });
		const moved = args.action === "rename_file" ? `src/open/b${EXT}` : OPEN;
		expect(await textOf(moved)).toBe("renamed()\n");
	});

	it("[gate-147] judges a delegated call on the arguments the native tool gets", async () => {
		const delegated = { action: "rename_file", file: SECRET, new_name: `src/open/b${EXT}` };
		await expect(run({ action: "move" }, {}, undefined, { delegated })).rejects.toThrow(refused);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	// The gate allows each call; the session or directory changes while it judges.
	it.each([
		["a call", "session"],
		["a call", "working directory"],
		["the files a call changes", "session"],
		["the files a call changes", "working directory"],
		["a delegated call", "session"],
		["a delegated call", "working directory"],
	])("[gate-190] writes nothing when it judges %s before a change of %s", async (judged, change) => {
		const [args, responses] = cases.rename;
		const sessionManager = SessionManager.inMemory(cwd);
		let moves = 0;
		const onJudged = async ({ toolCallId, findJudged }: GatedCall) => {
			const reached =
				judged === "a delegated call"
					? toolCallId !== "call-1"
					: (judged === "a call") === (findJudged === undefined);
			if (!reached || moves++ > 0) return;
			if (change === "session") await sessionManager.newSession();
			else await sessionManager.moveTo(path.join(cwd, "src"));
		};
		const delegated = judged === "a delegated call" ? args : undefined;
		await expect(
			run(args, responses(edit(OPEN)), undefined, { sessionManager, onJudged, delegated }),
		).rejects.toThrow("changed before the tool could run");
		expect(moves).toBe(1);
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	it("[gate-128] covers a directory move by the guarded files in it", async () => {
		await expect(run({ action: "rename_file", file: "src", new_name: "lib" }, {})).rejects.toThrow(refused);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-129] does not rule out a file the server changes by the text it writes", async () => {
		const [args, responses] = cases.rename;
		const fields = { globs: ["src/open/**"], scope: ["tool:lsp"], condition: ["renamed\\(never"] };
		// The text an edit removes is not known, so the rule cannot be ruled out.
		await expect(run({ ...args, new_name: "x" }, responses(edit(OPEN)), fields)).rejects.toThrow(refused);
	});

	const uri = (file: string) => fileToUri(path.join(cwd, file));
	const resourceEdits: Record<string, () => WorkspaceEdit["documentChanges"]> = {
		"moves a directory of guarded files": () => [
			{ kind: "rename", oldUri: uri("src/secret"), newUri: uri("src/moved") },
		],
		"moves files into a guarded directory": () => [
			{ kind: "delete", uri: uri("src/secret"), options: { recursive: true } },
			{ kind: "rename", oldUri: uri("src/open"), newUri: uri("src/secret") },
		],
		"deletes a directory of guarded files": () => [
			{ kind: "delete", uri: uri("src/secret"), options: { recursive: true } },
		],
		"overwrites a directory of guarded files": () => [
			{ kind: "rename", oldUri: uri("src/open"), newUri: uri("src/secret"), options: { overwrite: true } },
		],
	};

	it.each(Object.keys(resourceEdits))("[gate-135] refuses a server edit that %s", async row => {
		const [args, responses] = cases.rename;
		const changed = { documentChanges: resourceEdits[row]() };
		// Globs that match files only: the directories themselves are not what is guarded.
		await expect(run(args, responses(changed), { globs: [`src/secret/**/*${EXT}`] })).rejects.toThrow(refused);
		expect(await textOf(SECRET)).toBe("target()\n");
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	const LINK = `src/open/link${EXT}`;
	const LINK_2 = `src/open/link2${EXT}`;
	const textEdit = (file: string) => ({
		textDocument: { uri: uri(file), version: null },
		edits: edit(file).changes![uri(file)],
	});
	const move = (from: string, to: string, options?: { overwrite?: boolean; ignoreIfExists?: boolean }) => ({
		kind: "rename" as const,
		oldUri: uri(from),
		newUri: uri(to),
		options,
	});
	/** Server edits that change a link and go on: which file a later operation changes depends on the earlier ones. */
	const linkedEdits: Record<string, () => WorkspaceEdit["documentChanges"]> = {
		"writes to a link it moved": () => [move(LINK, LINK_2), textEdit(LINK_2)],
		"writes to a link in a directory it moved": () => [
			move("src/open", "src/moved"),
			textEdit(`src/moved/link${EXT}`),
		],
		"writes below a directory link it moved": () => [
			move("src/open/dir", "src/open/dir2"),
			textEdit(`src/open/dir2/a${EXT}`),
		],
		// The text edit is declared first and still runs last, since no move names its URI.
		"writes to a link it moved, named through another directory": () => [
			textEdit(`alias/a${EXT}`),
			move(OPEN, `src/open/b${EXT}`),
			move(LINK, OPEN),
		],
		"deletes a file below a directory link it moved": () => [
			move("src/open/dir", "src/open/dir2"),
			{ kind: "delete", uri: uri(`src/open/dir2/a${EXT}`) },
		],
		"writes to a file that replaced a link": () => [move(OPEN, LINK, { overwrite: true }), textEdit(LINK)],
		"writes to a file it created in place of a link": () => [
			{ kind: "delete", uri: uri(LINK) },
			{ kind: "create", uri: uri(LINK) },
			textEdit(LINK),
		],
		"moves a link and writes to another file": () => [move(LINK, LINK_2), textEdit(OPEN)],
	};
	/** Server edits that move what they put there: the disk does not have it there yet. */
	const chainedMoves: Record<string, () => WorkspaceEdit["documentChanges"]> = {
		"moves a directory twice": () => [move("src/free", "src/moved"), move("src/moved", "src/secret/sub")],
		"moves a file out of a directory it moved": () => [
			move("src/free", "src/moved"),
			move(`src/moved/a${EXT}`, `src/secret/b${EXT}`),
		],
		"moves a directory it created a file in": () => [
			{ kind: "create", uri: uri(`src/free/new${EXT}`) },
			move("src/free", "src/secret/sub"),
		],
		"moves a directory twice, named through a link": () => [
			move("src/free", "src/open/moved"),
			move("alias/moved", "src/secret/sub"),
		],
		"moves a directory twice, in another case": () => [
			move("src/free", "src/Moved"),
			move("src/moved", "src/secret/sub"),
		],
	};
	const sequences = { ...linkedEdits, ...chainedMoves };
	const addLinks = async () => {
		await fs.symlink(`../secret/a${EXT}`, path.join(cwd, LINK));
		await fs.symlink("../secret", path.join(cwd, "src/open/dir"));
		await fs.symlink("src/open", path.join(cwd, "alias"));
		await Bun.write(path.join(cwd, `src/free/a${EXT}`), "target()\n");
	};
	const tree = async () => (await fs.readdir(cwd, { recursive: true })).filter(name => name.includes("src")).sort();

	it.each(Object.keys(sequences))("[gate-148] refuses a server edit that %s, before any write", async row => {
		await addLinks();
		const before = await tree();
		const [args, responses] = cases.rename;
		// No file matches the rule: that it covers `lsp` is enough.
		const call = run(args, responses({ documentChanges: sequences[row]() }), { globs: ["none/**"] });
		await expect(call).rejects.toThrow("Split the edit");
		expect(await tree()).toEqual(before);
		for (const file of [SECRET, OPEN, `src/free/a${EXT}`]) expect(await textOf(file)).toBe("target()\n");
	});

	it("[gate-172] refuses a server edit that writes below a file it deleted, before any write", async () => {
		await addLinks();
		const before = await tree();
		const [args, responses] = cases.rename;
		const documentChanges: WorkspaceEdit["documentChanges"] = [
			{ kind: "delete", uri: uri(OPEN) },
			{ kind: "create", uri: uri(`alias/a${EXT}/new${EXT}`) },
		];
		// Windows can tell where a path below a file leads, so there the edit is judged on the file it creates.
		const windows = process.platform === "win32";
		const globs = [windows ? `src/open/a${EXT}/new${EXT}` : "none/**"];
		const call = run(args, responses({ documentChanges }), { globs });
		await expect(call).rejects.toThrow(windows ? refused : "Split the edit");
		expect(await tree()).toEqual(before);
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	it("[gate-155] names the link or the path in the refusal of an edit to split", async () => {
		await addLinks();
		const [args, responses] = cases.rename;
		const refusal = (changes: WorkspaceEdit["documentChanges"]) =>
			run(args, responses({ documentChanges: changes }), { globs: ["none/**"] });
		await expect(refusal(linkedEdits["writes to a link in a directory it moved"]())).rejects.toThrow(
			`deletes the link ${path.join(cwd, "src/open")}`,
		);
		await shutdownAll();
		configCache.delete(cwd);
		await expect(refusal(chainedMoves["moves a directory twice"]())).rejects.toThrow(
			`moves ${path.join(cwd, "src/moved")} after`,
		);
	});

	it("[gate-156] refuses to split nothing when no gate rule covers lsp", async () => {
		await addLinks();
		const [args, responses] = cases.rename;
		const documentChanges = [
			move(LINK, `src/free/link${EXT}`),
			textEdit(OPEN),
			move("src/free", "src/moved"),
			move("src/moved", "src/again"),
		];
		await run(args, responses({ documentChanges }), { scope: ["tool:bash"] });
		expect(await textOf(OPEN)).toBe("renamed()\n");
		expect(await textOf(`src/again/a${EXT}`)).toBe("target()\n");
		expect(await linkTarget(path.join(cwd, `src/again/link${EXT}`))).toBe(`../secret/a${EXT}`);
	});

	it("[gate-159] stops a run that keeps repeating an edit to split", async () => {
		await addLinks();
		const [args, responses] = cases.rename;
		const documentChanges = linkedEdits["moves a link and writes to another file"]();
		const coordinator = guardSecret({ globs: ["none/**"] });
		const stops: string[] = [];
		const guard = new ToolGuard({
			settings: Settings.isolated(),
			cwd: () => cwd,
			messages: () => [],
			judge: () => ({}) as GuardJudge,
			stop: reason => {
				stops.push(reason);
			},
			gate: (call, signal) => coordinator.gateToolCall(call, signal),
			askConsents: () => [],
			parentRequests: () => [],
			parentAsk: async () => undefined,
			operatorFiles: () => [],
			sessionFile: async () => null,
			mask: text => text,
			approvedPlan: () => undefined,
			sessionId: () => "session-1",
		});
		for (const toolCallId of ["call-1", "call-2", "call-3"]) {
			expect(stops).toEqual([]);
			const call = run(args, responses({ documentChanges }), undefined, { guard, toolCallId });
			await expect(call).rejects.toThrow("Split the edit");
		}
		expect(stops).toEqual(["The tool guard refused 3 tool calls in a row; the run stopped."]);
	});

	/** The judge requests about the files a server edit of `documentChanges` changes, run in the directory `at`. */
	const judgedChanges = async (documentChanges: WorkspaceEdit["documentChanges"], at = cwd) => {
		const { judge, requests } = fakeJudge({});
		const [args, responses] = cases.rename;
		const real = cwd;
		cwd = at;
		try {
			await run(args, responses({ documentChanges }), { globs: ["src/open/**"] }, { judge });
		} finally {
			await shutdownAll();
			configCache.delete(at);
			cwd = real;
		}
		return requests
			.map(({ state }) => {
				const { content } = state as { content: string };
				return JSON.parse(content);
			})
			.filter(call => "changes" in call);
	};
	const siblings = ["a", "b", "c", "d"].map(name => `${name}${EXT}`);

	it("[gate-160] judges files behind one link in one request per file type, and names the real files", async () => {
		for (const name of siblings) await Bun.write(path.join(cwd, "src/open", name), "target()\n");
		await fs.symlink("src/open", path.join(cwd, "alias"));
		const [first, ...linked] = siblings;
		const files = [`src/open/${first}`, ...linked.map(name => `alias/${name}`)];
		const [judged, ...more] = await judgedChanges(files.map(textEdit));
		expect(more).toEqual([]);
		expect(judged.changes.map((change: { realPath?: string }) => change.realPath)).toEqual([
			undefined,
			...linked.map(name => path.join(cwd, "src/open", name)),
		]);
	});

	it("[gate-161] judges the files of a directory moved below a link in one request per file type", async () => {
		for (const name of siblings) await Bun.write(path.join(cwd, "src/open/pkg", name), "target()\n");
		await fs.symlink("src/open", path.join(cwd, "alias"));
		// The directory itself has no file type.
		expect(await judgedChanges([move("alias/pkg", "alias/moved")])).toHaveLength(2);
	});

	it("[gate-162] judges files in one request when the working directory is a link", async () => {
		for (const name of siblings) await Bun.write(path.join(cwd, "src/open", name), "target()\n");
		const link = path.join(cwd, "linked-cwd");
		await fs.symlink(cwd, link);
		// The server names the real files, and the rule names them below the working directory.
		const [judged, ...more] = await judgedChanges(
			siblings.map(name => textEdit(`src/open/${name}`)),
			link,
		);
		expect(more).toEqual([]);
		expect(judged.changes.map((change: { path: string }) => change.path)).toEqual(
			siblings.map(name => path.join(cwd, "src/open", name)),
		);
	});

	/** Runs `check` in the working directory reached through a link, with the real one. */
	const throughLinkedCwd = async (check: (real: string) => Promise<void>) => {
		const real = cwd;
		const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-outside-")));
		const parent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-link-")));
		await Bun.write(path.join(outside, `a${EXT}`), "target()\n");
		await fs.symlink("src/open", path.join(real, "alias"));
		await fs.symlink(outside, path.join(real, "out"));
		cwd = path.join(parent, "linked");
		await fs.symlink(real, cwd);
		try {
			await check(real);
		} finally {
			await shutdownAll();
			configCache.delete(cwd);
			cwd = real;
			await fs.rm(outside, { recursive: true, force: true });
			await fs.rm(parent, { recursive: true, force: true });
		}
	};
	const fileEdit = (file: string) => ({
		textDocument: { uri: fileToUri(file), version: null },
		edits: edit(OPEN).changes![uri(OPEN)],
	});
	/** The path a server changes, and the globs that name the same file; `at` is the working directory it spells. */
	const spelled: Record<string, { file: string; at: "real" | "linked"; globs: string[]; kind?: "create" | "move" }> = {
		"both links": { file: `alias/a${EXT}`, at: "real", globs: ["alias/**", "src/open/**"] },
		"both links, as the session spells them": {
			file: `alias/a${EXT}`,
			at: "linked",
			globs: ["alias/**", "src/open/**"],
		},
		"only the link of the working directory": { file: OPEN, at: "real", globs: ["src/open/**"] },
		"a link out of the working directory": { file: `out/a${EXT}`, at: "real", globs: ["out/**"] },
		"a new file": { file: `alias/new${EXT}`, at: "real", globs: ["alias/**", "src/open/**"], kind: "create" },
		"a new file in a new directory": {
			file: `alias/new/b${EXT}`,
			at: "real",
			globs: ["alias/**", "src/open/**"],
			kind: "create",
		},
		"the destination of a move": {
			file: `alias/b${EXT}`,
			at: "real",
			globs: ["alias/**", "src/open/**"],
			kind: "move",
		},
	};

	it.each(Object.keys(spelled))("[gate-164] matches %s by every path of the file", async row => {
		const { file, at, globs, kind } = spelled[row];
		await throughLinkedCwd(async real => {
			const target = path.join(at === "real" ? real : cwd, file);
			const free = path.join(real, `src/free/a${EXT}`);
			await Bun.write(free, "target()\n");
			const [args, responses] = cases.rename;
			// The call itself names a file no rule here covers.
			const call = { ...args, file: `src/free/a${EXT}` };
			const changes = {
				edit: [fileEdit(target)],
				create: [{ kind: "create" as const, uri: fileToUri(target) }],
				move: [{ kind: "rename" as const, oldUri: fileToUri(free), newUri: fileToUri(target) }],
			};
			const documentChanges = changes[kind ?? "edit"];
			const before = await Bun.file(target)
				.text()
				.catch(() => undefined);
			const absolute = [cwd, real].map(root => path.join(root, globs[0]).replaceAll(path.sep, "/"));
			for (const glob of [...globs, ...absolute]) {
				await expect(run(call, responses({ documentChanges }), { globs: [glob] })).rejects.toThrow(refused);
				await shutdownAll();
				configCache.delete(cwd);
			}
			expect(
				await Bun.file(target)
					.text()
					.catch(() => undefined),
			).toBe(before);
			await run(call, responses({ documentChanges }), { globs: ["src/secret/**"] });
			expect(await Bun.file(target).exists()).toBe(true);
		});
	});

	it("[gate-165] matches a link below a working directory without links by both paths", async () => {
		await fs.symlink("src/open", path.join(cwd, "alias"));
		const [args, responses] = cases.rename;
		const documentChanges = [textEdit(`alias/a${EXT}`)];
		for (const glob of ["alias/**", "src/open/**"]) {
			const call = run({ ...args, file: SECRET }, responses({ documentChanges }), { globs: [glob] });
			await expect(call).rejects.toThrow(refused);
			await shutdownAll();
			configCache.delete(cwd);
		}
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	it("[gate-188] matches a server edit by the path each link of a chain leads to", async () => {
		await fs.symlink(OPEN, path.join(cwd, `mid${EXT}`));
		await fs.symlink(`mid${EXT}`, path.join(cwd, `top${EXT}`));
		const [args, responses] = cases.rename;
		const documentChanges = [textEdit(`top${EXT}`)];
		const call = run({ ...args, file: SECRET }, responses({ documentChanges }), { globs: [`mid${EXT}`] });
		await expect(call).rejects.toThrow(refused);
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	it("[gate-166] matches the paths a call names by every path of the file", async () => {
		await throughLinkedCwd(async real => {
			const file = path.join(real, `alias/a${EXT}`);
			const moved = { action: "rename_file", file: path.join(real, SECRET), new_name: path.join(real, "alias/b") };
			const calls: [AgentTool, Record<string, unknown>][] = [
				[new GrepTool(session()) as unknown as AgentTool, { pattern: "x", path: file }],
				[new WriteTool(session()) as unknown as AgentTool, { path: file, content: "x" }],
				[lsp(), { action: "hover", file, line: 1 }],
				[lsp(), moved],
			];
			for (const [tool, args] of calls) {
				expect(await refuses(tool, args, { globs: ["alias/**"] })).toBe(true);
				expect(await refuses(tool, args, { globs: ["none/**"] })).toBe(false);
			}
		});
	});

	it("[gate-167] counts a path that cannot be followed as a match", async () => {
		await fs.symlink("loop", path.join(cwd, "loop"));
		const none = { globs: ["none/**"] };
		const [args, responses] = cases.rename;
		for (const file of ["loop", `loop/a${EXT}`]) {
			await expect(
				run(args, responses({ documentChanges: [{ kind: "create", uri: uri(file) }] }), none),
			).rejects.toThrow(refused);
			await shutdownAll();
			configCache.delete(cwd);
			const grep = new GrepTool(session()) as unknown as AgentTool;
			expect(await refuses(grep, { pattern: "x", path: file }, none)).toBe(true);
			expect(await refuses(grep, { pattern: "x", path: file }, { scope: ["tool:grep(none/**)"], globs: [] })).toBe(
				true,
			);
			// A missing path leads nowhere, which is known.
			expect(await refuses(grep, { pattern: "x", path: file.replace("loop", "missing") }, none)).toBe(false);
		}
	});

	it("[gate-170] matches an existing file in the letter case the disk has", async () => {
		await fs.symlink("src/open", path.join(cwd, "alias"));
		// Only where the disk ignores case is this the same file.
		if (!(await Bun.file(path.join(cwd, SECRET.toUpperCase())).exists())) return;
		const grep = new GrepTool(session()) as unknown as AgentTool;
		const spellings = [
			[SECRET, SECRET.toUpperCase()],
			["src/secret/**", `SRC/Secret/a${EXT}`],
			["src/secret/**", "src/SECRET/missing"],
			["alias/**", `ALIAS/A${EXT}`],
			["src/open/**", `Alias/a${EXT}`],
		];
		for (const [glob, file] of spellings) {
			for (const name of [file, path.join(cwd, file)]) {
				expect(await refuses(grep, { pattern: "x", path: name }, { globs: [glob] })).toBe(true);
				expect(await refuses(grep, { pattern: "x", path: name }, { globs: ["none/**"] })).toBe(false);
			}
			const args = { action: "rename_file", file, new_name: "moved" };
			expect(await refuses(lsp(), args, { globs: [glob] })).toBe(true);
		}
	});

	it.skipIf(process.platform !== "win32")("[gate-171] counts a network path as any file", async () => {
		const grep = new GrepTool(session()) as unknown as AgentTool;
		const share = `\\\\localhost\\${cwd[0]}$${cwd.slice(2)}`;
		for (const file of [`${share}\\src\\secret\\a${EXT}`, "\\\\localhost\\none$\\a"]) {
			expect(await refuses(grep, { pattern: "x", path: file })).toBe(true);
		}
		expect(await refuses(grep, { pattern: "x", path: path.join(cwd, OPEN) })).toBe(false);
		// The other way round: the working directory is on the share, and the call names the local path.
		const local = cwd;
		cwd = share;
		try {
			const shared = new GrepTool(session()) as unknown as AgentTool;
			expect(await refuses(shared, { pattern: "x", path: path.join(local, SECRET) })).toBe(true);
			expect(await refuses(shared, { pattern: "x", path: SECRET })).toBe(true);
			expect(await refuses(shared, { pattern: "x", path: OPEN })).toBe(false);
			expect(await refuses(shared, { pattern: "x", path: path.join(share, OPEN) })).toBe(false);
		} finally {
			cwd = local;
		}
	});

	/** A judge that refuses what holds the text a server writes. */
	const refuseText = {
		label: "fake",
		judge: async ({ state, questions }: JudgmentRequest) => {
			const noul = JSON.stringify(state).includes("renamed") ? 1 : 0;
			const answers = Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul }]));
			return { api: "fake", provider: "fake", model: "fake", answers, usage: {} };
		},
	} as unknown as Judge;

	it.each([`src/secret/b${EXT}`, "src/secret/b.ts"])(
		"[gate-168] shows the judge the text a server writes to a file it then moves to %s",
		async dest => {
			const [args, responses] = cases.rename;
			const documentChanges = [textEdit(OPEN), move(OPEN, dest)];
			const call = { ...args, new_name: "x" };
			await expect(run(call, responses({ documentChanges }), undefined, { judge: refuseText })).rejects.toThrow(
				refused,
			);
			expect(await textOf(OPEN)).toBe("target()\n");
		},
	);

	it.each([`b${EXT}`, "b.ts"])("[gate-169] shows the judge the text of a file rename_file moves to %s", async name => {
		const args = { action: "rename_file", file: OPEN, new_name: path.join(cwd, "src/secret", name) };
		const call = run(args, { "workspace/willRenameFiles": edit(OPEN) }, undefined, { judge: refuseText });
		await expect(call).rejects.toThrow(refused);
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	/** Makes the rule a user's command probe, which saves what it is told and exits with `code`. */
	const probe = (code: number): Partial<Rule> => ({
		command: `cat > probe.json; exit ${code}`,
		condition: ["renamed"],
		scope: ["tool:lsp"],
		_source: { provider: "test", providerName: "test", path: "/rules/guarded.md", level: "user" },
	});

	it("[gate-190] probes the files a language server changes, before any write", async () => {
		const [args, responses] = cases.rename;
		await expect(run(args, responses(edit(OPEN, SECRET)), probe(1))).rejects.toThrow(refused);
		expect(await textOf(OPEN)).toBe("target()\n");
		expect(await textOf(SECRET)).toBe("target()\n");
		expect(JSON.parse(await textOf("probe.json"))).toEqual({
			tool: "lsp",
			toolCallId: "call-1",
			arguments: {
				...args,
				changes: [OPEN, SECRET].map(file => ({ path: path.join(cwd, file), text: ["renamed"] })),
			},
		});
		await shutdownAll();
		configCache.delete(cwd);
		await run(args, responses(edit(OPEN, SECRET)), probe(0));
		expect(await textOf(SECRET)).toBe("renamed()\n");
	});

	it("[gate-191] starts an lsp call a command rule can probe after the earlier calls of its message", async () => {
		const args = { action: "rename", file: OPEN, line: 1, symbol: "target", new_name: "renamed" };
		const started = async (fields: Partial<Rule>) => {
			const earlier = Promise.withResolvers<void>();
			const call = { tool: lsp(), args, toolCallId: "call-1", earlierInMessage: () => earlier.promise };
			const verdict = guardSecret(fields).gateToolCall(call);
			const first = await Promise.race([verdict.then(() => "judged"), Bun.sleep(50).then(() => "waiting")]);
			earlier.resolve();
			await verdict;
			return first;
		};
		expect(await started(probe(0))).toBe("waiting");
		expect(await started({})).toBe("judged");
		expect(await started({ ...probe(0), scope: ["tool:bash"] })).toBe("judged");
	});

	/** Common server edits of several operations, by the file they write last. */
	const commonEdits: Record<string, (dir: string) => [string, NonNullable<WorkspaceEdit["documentChanges"]>]> = {
		"creates a file and writes it": dir => {
			const file = `${dir}/new${EXT}`;
			const { textDocument } = textEdit(file);
			const start = { line: 0, character: 0 };
			const edits = [{ range: { start, end: start }, newText: "renamed()\n" }];
			return [
				file,
				[
					{ kind: "create", uri: uri(file) },
					{ textDocument, edits },
				],
			];
		},
		"moves a file and writes it": dir => [
			`${dir}/b${EXT}`,
			[move(`src/free/a${EXT}`, `${dir}/b${EXT}`), textEdit(`${dir}/b${EXT}`)],
		],
		"moves a directory and writes a file in it": dir => [
			`${dir}/sub/a${EXT}`,
			[move("src/free", `${dir}/sub`), textEdit(`${dir}/sub/a${EXT}`)],
		],
		"writes a file and moves it": dir => [
			`${dir}/b${EXT}`,
			[textEdit(`src/free/a${EXT}`), move(`src/free/a${EXT}`, `${dir}/b${EXT}`)],
		],
		"deletes a file, moves another there and writes it": dir => [
			`${dir}/a${EXT}`,
			[
				{ kind: "delete", uri: uri(`${dir}/a${EXT}`) },
				move(`src/free/a${EXT}`, `${dir}/a${EXT}`),
				textEdit(`${dir}/a${EXT}`),
			],
		],
	};

	it.each(Object.keys(commonEdits))("[gate-157] judges a server edit that %s", async row => {
		await addLinks();
		const before = await tree();
		const [args, responses] = cases.rename;
		const [, guarded] = commonEdits[row]("src/secret");
		await expect(run(args, responses({ documentChanges: guarded }))).rejects.toThrow(refused);
		expect(await tree()).toEqual(before);
		await shutdownAll();
		configCache.delete(cwd);
		const [file, allowed] = commonEdits[row]("src/open");
		await run(args, responses({ documentChanges: allowed }));
		expect(await textOf(file)).toBe("renamed()\n");
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-158] moves a directory with links by rename_file after writing the references to it", async () => {
		await addLinks();
		const args = { action: "rename_file", file: "src/open", new_name: "src/moved" };
		await run(args, { "workspace/willRenameFiles": edit(`src/free/a${EXT}`, OPEN) });
		expect(await textOf(`src/free/a${EXT}`)).toBe("renamed()\n");
		expect(await textOf(`src/moved/a${EXT}`)).toBe("renamed()\n");
		expect(await linkTarget(path.join(cwd, `src/moved/link${EXT}`))).toBe(`../secret/a${EXT}`);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-136] judges each file a server changes in its own language, whatever the order", async () => {
		const [args, responses] = cases.rename;
		const fields = { globs: ["src/**/*.ts"], astCondition: ["dropAll()"] };
		for (const files of [
			["src/n.txt", "src/g.ts"],
			["src/g.ts", "src/n.txt"],
		]) {
			for (const file of files) await Bun.write(path.join(cwd, file), "target()\n");
			await expect(run(args, responses(edit(...files)), fields)).rejects.toThrow(refused);
			for (const file of files) expect(await textOf(file)).toBe("target()\n");
			await shutdownAll();
			configCache.delete(cwd);
		}
	});

	it("[gate-153] judges a link that is written through and then deleted as the file and as the link", async () => {
		const [args, responses] = cases.rename;
		await Bun.write(path.join(cwd, "src/free/n.txt"), "target()\n");
		await fs.symlink("../free/n.txt", path.join(cwd, "src/open/link.ts"));
		const documentChanges = [textEdit("src/open/link.ts"), { kind: "delete" as const, uri: uri("src/open/link.ts") }];
		const fields = { globs: ["src/open/link.ts"], astCondition: ["dropAll()"] };
		await expect(run(args, responses({ documentChanges }), fields)).rejects.toThrow(refused);
		expect(await textOf("src/free/n.txt")).toBe("target()\n");
	});

	/** Moves `src/open`, holding a directory that cannot be listed, under a rule on `tool`; what `src` holds then. */
	const moveLocked = async (tool: string) => {
		await fs.mkdir(path.join(cwd, "src/open/locked"), { mode: 0 });
		try {
			const [args, responses] = cases.rename;
			const documentChanges = [move("src/open", "src/moved")];
			await run(args, responses({ documentChanges }), { scope: [`tool:${tool}`] }).catch(() => {});
			return (await fs.readdir(path.join(cwd, "src"))).sort();
		} finally {
			for (const parent of ["open", "moved"]) {
				await fs.chmod(path.join(cwd, "src", parent, "locked"), 0o755).catch(() => {});
			}
		}
	};

	it("[gate-154] moves a directory that cannot be listed when no gate rule covers lsp", async () => {
		expect(await moveLocked("bash")).toEqual(["moved", "secret"]);
	});

	it.skipIf(skipPermissionTests)("[gate-163] moves no directory a gate on lsp cannot list", async () => {
		expect(await moveLocked("lsp")).toEqual(["open", "secret"]);
	});

	/** Runs `args` with a signal that aborts once the gate has allowed the files the server changes. */
	const abortAfterJudging = (args: Record<string, unknown>, responses: FakeLspOptions["responses"]) => {
		const controller = new AbortController();
		const onJudged = ({ findJudged }: GatedCall) => {
			if (findJudged) controller.abort();
		};
		return run(args, responses, undefined, { signal: controller.signal, onJudged });
	};

	it.each(Object.keys(cases))("[gate-137] writes nothing for a %s that ended while it was judged", async row => {
		const [args, responses] = cases[row];
		await expect(abortAfterJudging(args, responses(edit(OPEN)))).rejects.toThrow();
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	it("[gate-138] does not apply an edit sent back for a request that ended while it was judged", async () => {
		const later = `src/open/later${EXT}`;
		await Bun.write(path.join(cwd, later), "target()\n");
		await expect(abortAfterJudging(applyEdit(OPEN), {})).rejects.toThrow();
		// The edit of a second request lands after the first one's would have.
		await run(applyEdit(later), {});
		expect(await textOf(later)).toBe("renamed()\n");
		expect(await textOf(OPEN)).toBe("target()\n");
	});

	/** Sends the server `method` directly: no call runs for it. */
	const ask = async (method: string, params: unknown = {}) =>
		sendRequest(await getOrCreateClient(getConfig(cwd).servers.fake!, cwd), method, params);
	const request = (query: string, params: unknown) => ({
		action: "request",
		file: OPEN,
		query,
		payload: JSON.stringify(params),
	});
	/** A request the server leaves open: the call, and when the server has it. */
	const deferredCall = (changed?: WorkspaceEdit, signal?: AbortSignal) => {
		const call = run(request("test/defer", { edit: changed }), {}, undefined, { signal });
		call.catch(() => {});
		const arrived = (async () => {
			await serve({});
			while (!((await ask("test/state")) as { deferred: boolean }).deferred) await Bun.sleep(5);
		})();
		return { call, arrived };
	};
	/** A payload names its files too: the tests below are about the check of the edit itself. */
	const ignorePayload = () => vi.spyOn(LspTool.prototype, "openedPaths").mockReturnValue(undefined);

	it("[gate-139] does not apply an edit that arrives after its call was aborted", async () => {
		ignorePayload();
		const controller = new AbortController();
		const { call, arrived } = deferredCall(edit(SECRET), controller.signal);
		await arrived;
		controller.abort();
		await expect(call).rejects.toThrow();
		expect(await ask("test/sendDeferred")).toMatchObject({ result: { applied: false } });
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-140] does not apply an edit that arrives after its call was answered", async () => {
		ignorePayload();
		await run(request("test/defer", { edit: edit(SECRET), answer: true }), {});
		expect(await ask("test/sendDeferred")).toMatchObject({ result: { applied: false } });
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-141] finishes the edits of a call that is answered before they are applied", async () => {
		ignorePayload();
		await run(request("test/editAndAnswer", { edit: edit(OPEN) }), {});
		expect(await textOf(OPEN)).toBe("renamed()\n");
		await expect(run(request("test/editAndAnswer", { edit: edit(SECRET) }), {})).rejects.toThrow(refused);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-142] fails every call a refused edit can belong to", async () => {
		ignorePayload();
		const other = deferredCall();
		await other.arrived;
		await expect(run(applyEdit(SECRET), {})).rejects.toThrow(refused);
		await ask("test/answerDeferred");
		await expect(other.call).rejects.toThrow(refused);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-143] lets the server answer other requests while an edit is judged", async () => {
		ignorePayload();
		const judging = Promise.withResolvers<void>();
		const verdict = Promise.withResolvers<void>();
		const onJudged = ({ findJudged }: GatedCall) => {
			if (!findJudged) return undefined;
			judging.resolve();
			return verdict.promise;
		};
		const call = run(applyEdit(OPEN), {}, undefined, { onJudged });
		await judging.promise;
		const echoed = await Promise.race([ask("test/echo", "echo"), Bun.sleep(1_000)]);
		verdict.resolve();
		await call;
		expect(echoed).toBe("echo");
		expect(await textOf(OPEN)).toBe("renamed()\n");
	});

	it("[gate-152] judges a reference of a directory move as the file it is before the move", async () => {
		await fs.symlink(`../secret/a${EXT}`, path.join(cwd, LINK));
		await fs.symlink("src/open", path.join(cwd, "alias"));
		const args = { action: "rename_file", file: "src/open", new_name: "src/moved" };
		const references = edit(`alias/link${EXT}`);
		await expect(run(args, { "workspace/willRenameFiles": references })).rejects.toThrow(refused);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it("[gate-151] moves a link by name and leaves the guarded file it leads to alone", async () => {
		await fs.symlink(`../secret/a${EXT}`, path.join(cwd, LINK));
		await run({ action: "rename_file", file: LINK, new_name: `link2${EXT}` }, {});
		expect(await linkTarget(path.join(cwd, LINK_2))).toBe(`../secret/a${EXT}`);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	/** Both ways a directory moves: as an edit of the server, and as the call's own `rename_file`. */
	const moves: Record<string, (fields?: Partial<Rule>) => Promise<string>> = {
		"server edit": fields => {
			const documentChanges = [{ kind: "rename" as const, oldUri: uri("src/open"), newUri: uri("src/moved") }];
			return run(rename, { "textDocument/rename": { documentChanges } }, fields);
		},
		rename_file: fields => run({ action: "rename_file", file: "src/open", new_name: "src/moved" }, {}, fields),
	};

	it.each(Object.keys(moves))("[gate-144] moves a directory with links by %s, and enters none", async row => {
		await fs.mkdir(path.join(cwd, "src/open/sub"));
		await fs.symlink("..", path.join(cwd, "src/open/sub/up"));
		await fs.symlink("../secret", path.join(cwd, "src/open/link"));
		await fs.symlink(`../secret/a${EXT}`, path.join(cwd, `src/open/b${EXT}`));
		await moves[row]();
		expect(await textOf(`src/moved/a${EXT}`)).toBe("target()\n");
		expect((await fs.readdir(path.join(cwd, "src/moved"))).sort()).toEqual([`a${EXT}`, `b${EXT}`, "link", "sub"]);
		expect(await textOf(SECRET)).toBe("target()\n");
	});

	it.each(Object.keys(moves))("[gate-145] covers a guarded link in a directory moved by %s", async row => {
		const guard = `src/open/guard${EXT}`;
		await fs.symlink(`a${EXT}`, path.join(cwd, guard));
		await expect(moves[row]({ globs: [guard] })).rejects.toThrow(refused);
		expect(await textOf(guard)).toBe("target()\n");
	});
});
