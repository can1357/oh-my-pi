import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, ToolTier } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionApprovalPrompt,
	ExtensionContextActions,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getAgentDir, isRecord, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { shortenPath } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import {
	approvalDirectoryKey,
	approvalFolderCandidate,
	approvalGrantKey,
	approvalTargetKey,
	approvalTreeSearchKey,
	buildToolApprovalPromptText,
	buildToolPermissionRequest,
	type PermissionGrantSpec,
	type PromptToolSubject,
	permissionService,
	requestPermissionPrompt,
} from "../../src/permissions";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";

/** Tool that keys and names `args.path` like read/write/edit do. */
function pathTool(name: string, tier: ToolTier, cwd: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} test tool`,
		parameters: {} as never,
		approval: tier,
		approvalCacheTargets: (args: unknown) =>
			isRecord(args) && typeof args.path === "string" ? [approvalTargetKey(cwd, args.path)!] : undefined,
		formatApprovalDetails: (args: unknown) => [`Path: ${isRecord(args) ? args.path : ""}`],
		execute: async () => ({ content: [{ type: "text" as const, text: "executed" }] }),
	};
}

let root: TempDir;
beforeAll(() => {
	root = TempDir.createSync("pi-approval-cached-");
});
afterAll(() => {
	root.removeSync();
});

function evalCached(
	tool: PromptToolSubject,
	args: Record<string, unknown>,
	options: { agentDir?: string; sessionId?: string; cwd?: string; userPolicies?: Record<string, unknown> } = {},
) {
	const agentDir = options.agentDir ?? freshAgentDir();
	const cwd = options.cwd ?? agentDir;
	const settings = Settings.isolated({
		"tools.approvalMode": "always-ask-cached",
		...(options.userPolicies ? { "tools.approval": options.userPolicies } : {}),
	});
	const req = buildToolPermissionRequest({
		sessionId: options.sessionId ?? "s1",
		tool,
		args,
		cwd,
		hasUI: true,
	});
	return permissionService.evaluateSync(req, { settings, cwd, agentDir });
}

function pathTierGrant(tier: ToolTier, target: string, scope: "session" | "persistent"): PermissionGrantSpec {
	return {
		scope,
		key: approvalGrantKey(tier, target),
		fact: { kind: "path_tier", tier, target },
	};
}

/** A fresh agent directory per case, so grants never leak between cases. */
function freshAgentDir(): string {
	return fs.mkdtempSync(path.join(root.path(), "agent-"));
}

describe("always-ask-cached resolution", () => {
	it("allows a call only once every target is granted at its tier or above", () => {
		const agentDir = freshAgentDir();
		const cwd = path.join(agentDir, "work");
		const read = pathTool("read", "read", cwd);
		const write = pathTool("write", "write", cwd);
		const notes = approvalTargetKey(cwd, "notes.txt")!;

		expect(evalCached(read, { path: "notes.txt" }, { agentDir, sessionId: "s1", cwd })).toMatchObject({
			action: "prompt",
			reason: "target not yet approved",
		});
		permissionService.recordGrants("s1", [pathTierGrant("read", notes, "session")], undefined, agentDir);
		expect(evalCached(read, { path: "notes.txt" }, { agentDir, sessionId: "s1", cwd }).action).toBe("approve");
		// A read grant never lets a write through; a write grant covers reads.
		expect(evalCached(write, { path: "notes.txt" }, { agentDir, sessionId: "s1", cwd }).action).toBe("prompt");
		permissionService.recordGrants(
			"s1",
			[pathTierGrant("write", approvalTargetKey(cwd, "other.txt")!, "session")],
			undefined,
			agentDir,
		);
		expect(evalCached(read, { path: "other.txt" }, { agentDir, sessionId: "s1", cwd }).action).toBe("approve");
		// Without a grant in another session nothing counts as remembered.
		expect(evalCached(read, { path: "notes.txt" }, { agentDir, sessionId: "s2", cwd }).action).toBe("prompt");
	});

	it("covers a folder grant's own files, never a subfolder or what lies below it", () => {
		const agentDir = freshAgentDir();
		const cwd = path.join(agentDir, "work");
		fs.mkdirSync(path.join(cwd, "dir", "sub"), { recursive: true });
		const read = pathTool("read", "read", cwd);
		permissionService.recordGrants(
			"s1",
			[pathTierGrant("read", approvalDirectoryKey(path.join(cwd, "dir")), "session")],
			undefined,
			agentDir,
		);

		expect(evalCached(read, { path: "dir/a.ts" }, { agentDir, sessionId: "s1", cwd }).action).toBe("approve");
		expect(evalCached(read, { path: "dir/sub/a.ts" }, { agentDir, sessionId: "s1", cwd }).action).toBe("prompt");
		const subDir: AgentTool = {
			...read,
			approvalCacheTargets: () => [approvalDirectoryKey(path.join(cwd, "dir", "sub"))],
		};
		expect(evalCached(subDir, {}, { agentDir, sessionId: "s1", cwd }).action).toBe("prompt");
	});

	it("keys a new file under a symlinked folder by where it will land", () => {
		const agentDir = freshAgentDir();
		const real = path.join(agentDir, "real");
		const link = path.join(agentDir, "link");
		fs.mkdirSync(real);
		try {
			fs.symlinkSync(real, link, "junction");
		} catch {
			return; // Symlinks unavailable on this host.
		}
		// The target does not exist yet: its key still resolves the link, so a folder grant on the
		// link's own parent never covers a file that lands elsewhere.
		expect(approvalTargetKey(agentDir, "link/new.ts")).toBe(approvalTargetKey(agentDir, "real/new.ts"));
	});

	it("leaves read-tier calls without targets auto-approved and prompts write/exec ones", () => {
		const glob = { name: "lsp", approval: "read" as const } as AgentTool;
		const evalTool = { name: "eval", approval: "exec" as const } as AgentTool;
		expect(evalCached(glob, {}).action).toBe("approve");
		expect(evalCached(evalTool, {})).toMatchObject({
			action: "prompt",
			source: "mode",
		});
	});

	it("keeps tool and user policies authoritative over remembered grants", () => {
		const agentDir = freshAgentDir();
		const write = pathTool("write", "write", agentDir);
		permissionService.recordGrants(
			"s1",
			[pathTierGrant("write", approvalTargetKey(agentDir, "notes.txt")!, "session")],
			undefined,
			agentDir,
		);
		expect(
			evalCached(write, { path: "notes.txt" }, { agentDir, sessionId: "s1", userPolicies: { write: "prompt" } }),
		).toMatchObject({ action: "prompt", source: "user" });
		const guarded: AgentTool = { ...write, approval: () => ({ tier: "write", override: true, reason: "guarded" }) };
		expect(evalCached(guarded, { path: "notes.txt" }, { agentDir, sessionId: "s1" })).toMatchObject({
			action: "prompt",
			source: "tool",
		});
	});
});

describe("approval grant store", () => {
	it("scopes session and persistent grants, persists lazily in redb, honors deletion, and clears both tiers", () => {
		const agentDir = freshAgentDir();
		const file = path.join(agentDir, "permissions.redb");
		const key = approvalGrantKey("read", "/x");
		const has = (session = "__anon__") =>
			permissionService.listGrants(session, undefined, agentDir).some(g => g.key === key);
		expect(has()).toBe(false);
		expect(fs.existsSync(file)).toBe(false);
		permissionService.recordGrants("one", [pathTierGrant("read", "/x", "session")], undefined, agentDir);
		expect([has("one"), has("two"), has()]).toEqual([true, false, false]);
		permissionService.recordGrants("one", [pathTierGrant("read", "/x", "persistent")], undefined, agentDir);
		expect(fs.existsSync(file)).toBe(true);
		expect([has("two"), has()]).toEqual([true, true]);
		fs.rmSync(file);
		expect(has("three")).toBe(false);

		const sessionKey = approvalGrantKey("read", "/session");
		const globalKey = approvalGrantKey("read", "/global");
		permissionService.recordGrants("one", [pathTierGrant("read", "/session", "session")], undefined, agentDir);
		permissionService.recordGrants("two", [pathTierGrant("read", "/global", "persistent")], undefined, agentDir);
		permissionService.clearAllGrants(agentDir);
		for (const session of ["one", "two"]) {
			const keys = new Set(permissionService.listGrants(session, undefined, agentDir).map(g => g.key));
			expect(keys.has(sessionKey)).toBe(false);
			expect(keys.has(globalKey)).toBe(false);
		}
	});
});

describe("grant choices in the prompt", () => {
	function recordingUi() {
		const prompts: ExtensionApprovalPrompt[] = [];
		const ui = {
			select: async () => undefined,
			approve: async (prompt: ExtensionApprovalPrompt) => {
				prompts.push(prompt);
				return { kind: "once" } as const;
			},
		};
		return { ui, prompts };
	}

	async function promptForTool(
		ui: Pick<ExtensionUIContext, "select" | "approve">,
		tool: PromptToolSubject,
		args: Record<string, unknown>,
		cwd: string,
		grants: boolean,
	) {
		const decision = grants ? evalCached(tool, args, { cwd }) : undefined;
		const promptSpec = grants ? decision?.prompt : undefined;
		const hasFolderOption = promptSpec?.options?.some(opt => opt.id === "folder") ?? false;
		const text = await buildToolApprovalPromptText(tool, args, {
			folder: hasFolderOption ? approvalFolderCandidate(tool, args) : undefined,
		});
		return requestPermissionPrompt(ui, promptSpec, text);
	}

	it.each<[string, (dir: string) => string[], string[]]>([
		[
			"a directory and a file in another directory",
			(dir: string) => [approvalDirectoryKey(dir), approvalTargetKey(path.dirname(dir), "a.md")!],
			["target"],
		],
		[
			"a file and a recursive search of its directory",
			(dir: string) => [approvalTargetKey(dir, "a.md")!, approvalTreeSearchKey(approvalDirectoryKey(dir))],
			["target"],
		],
		["a file and an internal URL", (dir: string) => [approvalTargetKey(dir, "a.md")!, "local://a.md"], ["target"]],
		// A call naming a directory offers only the directory grant (it is already its own covering folder).
		["only that directory", (dir: string) => [approvalDirectoryKey(dir)], ["folder"]],
	])("offers grant scopes for %s that cover every target", async (_, targets, scopes) => {
		const dir = path.join(freshAgentDir(), "work");
		fs.mkdirSync(dir);
		const tool: AgentTool = { ...pathTool("read", "read", dir), approvalCacheTargets: () => targets(dir) };
		const { ui, prompts } = recordingUi();
		await promptForTool(ui, tool, {}, dir, true);
		expect(prompts[0]!.options?.map(opt => opt.id)).toEqual(scopes);
	});

	it("offers the folder and the file, and names and lists the folder a grant would cover", async () => {
		const agentDir = freshAgentDir();
		const desktop = path.join(agentDir, "Desktop");
		fs.mkdirSync(path.join(desktop, "TestFolder"), { recursive: true });
		fs.writeFileSync(path.join(desktop, "notes.txt"), "x");
		fs.writeFileSync(path.join(desktop, "alpha.txt"), "x");
		const { ui, prompts } = recordingUi();
		await promptForTool(ui, pathTool("read", "read", desktop), { path: "notes.txt" }, desktop, true);
		const label = shortenPath(approvalDirectoryKey(desktop).replace(/[\\/]+$/, ""));
		expect(prompts[0]!.options).toEqual([
			{ id: "folder", label: `Approve Directory: ${label}`, alwaysLabel: `Always Approve Directory: ${label}` },
			{ id: "target", label: "Approve File", alwaysLabel: "Always Approve File" },
		]);
		expect(prompts[0]!.full.split("\n")).toEqual([
			"Allow tool: read",
			"Path: notes.txt",
			`Folder: ${label} — 3 entries (1 folder, 2 files)`,
			"  - TestFolder/",
			"  - alpha.txt",
			"  - notes.txt",
		]);
	});

	it("caps the compact listing and bounds the folder scan", async () => {
		const agentDir = freshAgentDir();
		const huge = path.join(agentDir, "Huge");
		fs.mkdirSync(huge);
		const names: string[] = [];
		for (let index = 0; index < 205; index += 1) {
			const name = `entry-${String(index).padStart(3, "0")}.txt`;
			fs.writeFileSync(path.join(huge, name), "x");
			names.push(name);
		}
		const { ui, prompts } = recordingUi();
		await promptForTool(ui, pathTool("write", "write", huge), { path: "entry-000.txt" }, huge, true);
		const compact = prompts[0]!.compact.split("\n");
		expect(compact[1]).toBe("Path: entry-000.txt");
		expect(compact[2]).toContain("200+ entries");
		expect(compact.at(-1)).toBe("  … 196 more");
		// The scan stops after 200 of the 205 entries, in the order the directory returns them:
		// creation order on some filesystems, name-hash order on others (ext4), so which five go
		// unread depends on the machine. The prompt names the first four in sort order of those it
		// read; with five unread at most, the i-th of them lies between the i-th and the (i+5)-th name.
		const listed = compact.slice(3, -1);
		expect(listed).toHaveLength(4);
		const listedNames = listed.map(line => line.replace(/^ {2}- /, ""));
		expect(listed).toEqual(listedNames.map(name => `  - ${name}`));
		expect(new Set(listedNames).size).toBe(4);
		for (const name of listedNames) {
			expect(names).toContain(name);
		}
	});

	it("names the pattern and the searched folder for a grep, whose tree target has no folder answer", async () => {
		const cwd = path.join(freshAgentDir(), "work");
		fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
		const grep = new GrepTool({ cwd } as ToolSession);
		const { ui, prompts } = recordingUi();
		for (const args of [{ pattern: "secret", path: "src" }, { pattern: "token" }]) {
			const decision = evalCached(grep, args, { cwd });
			const text = await buildToolApprovalPromptText(grep, args, { reason: decision.reason });
			await requestPermissionPrompt(ui, decision.prompt, text);
		}
		expect(prompts.map(prompt => prompt.compact)).toEqual([
			"Allow tool: grep\nReason: target not yet approved\nPattern: secret · Path: src",
			`Allow tool: grep\nReason: target not yet approved\nPattern: token · Path: ${shortenPath(cwd)}`,
		]);
	});

	it("shows the arguments of a tool without its own approval details, collapsed onto the compact row", async () => {
		const cwd = freshAgentDir();
		const { ui, prompts } = recordingUi();
		const tool = { ...pathTool("probe", "write", cwd), formatApprovalDetails: undefined };
		await promptForTool(ui, tool, { repo: "acme/app" }, cwd, false);
		await promptForTool(ui, tool, { body: "x".repeat(300) }, cwd, false);
		expect(prompts[0]!.full).toBe('Allow tool: probe\nArguments:\n{\n  "repo": "acme/app"\n}');
		expect(prompts[0]!.compact).toBe('Allow tool: probe\nArguments: { "repo": "acme/app" }');
		// A long payload keeps its opening values and marks the cut.
		expect(prompts[1]!.compact).toMatch(/^Allow tool: probe\nArguments: \{ "body": "x{140,} …$/);
	});

	it("names the query of a web_search", async () => {
		const cwd = freshAgentDir();
		const { ui, prompts } = recordingUi();
		const search = new WebSearchTool({ cwd } as ToolSession);
		await promptForTool(ui, search, { query: "bun 1.4 release notes" }, cwd, false);
		expect(prompts[0]!.compact).toBe("Allow tool: web_search\nQuery: bun 1.4 release notes");
	});

	it("keeps plain Approve/Deny without grants, and records no grants for an unoffered option", async () => {
		const agentDir = freshAgentDir();
		const write = pathTool("write", "write", agentDir);
		const options: string[][] = [];
		const select = { select: async (_title: string, choices: string[]) => (options.push(choices), choices[0]) };
		expect(await promptForTool(select, write, { path: "a.txt" }, agentDir, false)).toMatchObject({
			approved: true,
			grantsToRecord: [],
		});
		expect(options[0]).toEqual(["Approve", "Deny"]);

		const answer = await promptForTool(
			{
				select: async () => undefined,
				approve: async () => ({ kind: "option", id: "folder", always: true }) as const,
			},
			write,
			{ path: "a.txt" },
			agentDir,
			false,
		);
		expect(answer).toMatchObject({ approved: false, grantsToRecord: [] });
	});

	it("maps select labels back to grants for hosts without a dialog", async () => {
		const agentDir = freshAgentDir();
		const write = pathTool("write", "write", agentDir);
		const pick = (label: string) => ({
			select: async (_title: string, choices: string[]) => choices.find(c => c.startsWith(label)),
		});
		const alwaysFile = await promptForTool(pick("Always Approve File"), write, { path: "a.txt" }, agentDir, true);
		expect(alwaysFile).toMatchObject({ approved: true, chosenOptionId: "target" });
		expect(alwaysFile.grantsToRecord.every(g => g.scope === "persistent")).toBe(true);

		const sessionDir = await promptForTool(pick("Approve Directory"), write, { path: "a.txt" }, agentDir, true);
		expect(sessionDir).toMatchObject({ approved: true, chosenOptionId: "folder" });
		expect(sessionDir.grantsToRecord.every(g => g.scope === "session")).toBe(true);

		const once = await promptForTool(pick("Approve Once"), write, { path: "a.txt" }, agentDir, true);
		expect(once).toEqual({ approved: true, timedOut: false, grantsToRecord: [] });
	});
});

describe("always-ask-cached wrapper cycle", () => {
	let agentDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let originalAgentDir: string;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(path.join(root.path(), "testauth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});
	afterAll(() => {
		authStorage.close();
	});
	beforeEach(() => {
		originalAgentDir = getAgentDir();
		agentDir = freshAgentDir();
		setAgentDir(agentDir);
	});
	afterEach(() => {
		setAgentDir(originalAgentDir);
	});

	function runnerWith(sessionManager: SessionManager, select: ExtensionUIContext["select"]): ExtensionRunner {
		const runner = new ExtensionRunner([], new ExtensionRuntime(), agentDir, sessionManager, modelRegistry);
		const contextActions = { isIdle: () => true, getModel: () => undefined } as unknown as ExtensionContextActions;
		runner.initialize({} as ExtensionActions, contextActions, undefined, { select } as unknown as ExtensionUIContext);
		return runner;
	}

	function context(sessionManager: SessionManager): AgentToolContext {
		return {
			sessionManager,
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			settings: Settings.isolated({ "tools.approvalMode": "always-ask-cached" }),
		} as AgentToolContext;
	}

	function run(sessionManager: SessionManager, select: ExtensionUIContext["select"], tool: AgentTool, args = {}) {
		return new ExtensionToolWrapper(tool, runnerWith(sessionManager, select)).execute(
			"call",
			args,
			undefined,
			undefined,
			context(sessionManager),
		);
	}
	const picking = (label: string) =>
		vi.fn(async (_title: string, options: string[]) => options.find(o => o === label));

	it("remembers a session grant for its conversation only, and an Always grant for every one", async () => {
		const cwd = path.join(agentDir, "work");
		const tool = pathTool("write", "write", cwd);
		const first = SessionManager.inMemory(cwd);
		const select = picking("Approve File");
		await run(first, select, tool, { path: "a.txt" });
		await run(first, select, tool, { path: "a.txt" });
		expect(select).toHaveBeenCalledTimes(1);
		// Another conversation in the same process asks again; its Always grant reaches a third without a prompt.
		const always = picking("Always Approve File");
		await run(SessionManager.inMemory(cwd), always, tool, { path: "a.txt" });
		expect(always).toHaveBeenCalledTimes(1);
		const never = vi.fn(async () => "Deny");
		await run(SessionManager.inMemory(cwd), never, tool, { path: "a.txt" });
		expect(never).not.toHaveBeenCalled();
	});

	it("records nothing for Approve Once or Deny", async () => {
		const cwd = path.join(agentDir, "work");
		const tool = pathTool("write", "write", cwd);
		const session = SessionManager.inMemory(cwd);
		const answers = ["Approve Once", "Deny", "Approve Once"];
		const select = vi.fn(async () => answers.shift());
		await run(session, select, tool, { path: "a.txt" });
		await expect(run(session, select, tool, { path: "a.txt" })).rejects.toThrow("denied by user");
		await run(session, select, tool, { path: "a.txt" });
		expect(select).toHaveBeenCalledTimes(3);
	});

	it("offers an exec call without targets the session answer, not grants", async () => {
		const session = SessionManager.inMemory(path.join(agentDir, "work"));
		const select = picking("Approve probe_exec for this session");
		const tool: AgentTool = { ...pathTool("probe_exec", "exec", agentDir), approvalCacheTargets: undefined };
		const wrapper = new ExtensionToolWrapper(tool, runnerWith(session, select));
		await wrapper.execute("e1", {}, undefined, undefined, context(session));
		expect(select.mock.calls[0]![1]).toEqual(["Approve", "Approve probe_exec for this session", "Deny"]);
		await wrapper.execute("e2", {}, undefined, undefined, context(session));
		expect(select).toHaveBeenCalledTimes(1);
	});
});
