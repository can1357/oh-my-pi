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
	ExtensionApprovalGrant,
	ExtensionApprovalPrompt,
	ExtensionContextActions,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	approvalRestrictions,
	recordApprovalGrant,
	requestApproval,
	resolveApproval,
	restrictedFolderReason,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import {
	APPROVAL_CACHE_FILENAME,
	type ApprovalGrants,
	approvalDirectoryKey,
	approvalGrantKey,
	clearApprovalGrants,
	getApprovalGrants,
} from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { approvalTargetKey, approvalTreeSearchKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { toolSession } from "../helpers/ucodingagen7";
import { getAgentDir, isRecord, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { shortenPath } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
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

const cached = (tool: AgentTool, args: Record<string, unknown>, grants?: ApprovalGrants) =>
	resolveApproval(tool, args, "always-ask-cached", {}, grants);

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
		const grants = getApprovalGrants(agentDir, "s1");
		const notes = approvalTargetKey(cwd, "notes.txt")!;

		expect(cached(read, { path: "notes.txt" }, grants)).toMatchObject({
			policy: "prompt",
			reason: "target not yet approved",
		});
		grants.record(approvalGrantKey("read", notes), "read", "session");
		expect(cached(read, { path: "notes.txt" }, grants).policy).toBe("allow");
		// A read grant never lets a write through; a write grant covers reads.
		expect(cached(write, { path: "notes.txt" }, grants).policy).toBe("prompt");
		grants.record(approvalGrantKey("write", approvalTargetKey(cwd, "other.txt")!), "write", "session");
		expect(cached(read, { path: "other.txt" }, grants).policy).toBe("allow");
		// Without a store nothing counts as remembered.
		expect(cached(read, { path: "notes.txt" }).policy).toBe("prompt");
	});

	it("covers a folder grant's own files, never a subfolder or what lies below it", () => {
		const agentDir = freshAgentDir();
		const cwd = path.join(agentDir, "work");
		fs.mkdirSync(path.join(cwd, "dir", "sub"), { recursive: true });
		const read = pathTool("read", "read", cwd);
		const grants = getApprovalGrants(agentDir, "s1");
		grants.record(approvalGrantKey("read", approvalDirectoryKey(path.join(cwd, "dir"))), "read", "session");

		expect(cached(read, { path: "dir/a.ts" }, grants).policy).toBe("allow");
		expect(cached(read, { path: "dir/sub/a.ts" }, grants).policy).toBe("prompt");
		const subDir: AgentTool = {
			...read,
			approvalCacheTargets: () => [approvalDirectoryKey(path.join(cwd, "dir", "sub"))],
		};
		expect(cached(subDir, {}, grants).policy).toBe("prompt");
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
		expect(cached(glob, {}).policy).toBe("allow");
		expect(cached(evalTool, {})).toMatchObject({
			policy: "prompt",
			source: "mode",
		});
	});

	it("keeps tool and user policies authoritative over remembered grants", () => {
		const agentDir = freshAgentDir();
		const write = pathTool("write", "write", agentDir);
		const grants = getApprovalGrants(agentDir, "s1");
		grants.record(approvalGrantKey("write", approvalTargetKey(agentDir, "notes.txt")!), "write", "session");
		expect(
			resolveApproval(write, { path: "notes.txt" }, "always-ask-cached", { write: "prompt" }, grants),
		).toMatchObject({ policy: "prompt", source: "user" });
		const guarded: AgentTool = { ...write, approval: () => ({ tier: "write", override: true, reason: "guarded" }) };
		expect(cached(guarded, { path: "notes.txt" }, grants)).toMatchObject({
			policy: "prompt",
			source: "tool",
		});
	});
});

describe("approval grant store", () => {
	it("scopes session and global grants, persists lazily, honors deletion, and clears both tiers", () => {
		const agentDir = freshAgentDir();
		const file = path.join(agentDir, APPROVAL_CACHE_FILENAME);
		const key = approvalGrantKey("read", "/x");
		const has = (session?: string) => getApprovalGrants(agentDir, session).present([key]).has(key);
		expect(has()).toBe(false);
		expect(fs.existsSync(file)).toBe(false);
		getApprovalGrants(agentDir, "one").record(key, "read", "session");
		expect([has("one"), has("two"), has()]).toEqual([true, false, false]);
		getApprovalGrants(agentDir, "one").record(key, "read", "global");
		expect([has("two"), has()]).toEqual([true, true]);
		fs.rmSync(file);
		expect(has("three")).toBe(false);

		const sessionKey = approvalGrantKey("read", "/session");
		const globalKey = approvalGrantKey("read", "/global");
		getApprovalGrants(agentDir, "one").record(sessionKey, "read", "session");
		getApprovalGrants(agentDir, "two").record(globalKey, "read", "global");
		clearApprovalGrants(agentDir);
		for (const session of ["one", "two"]) {
			expect(getApprovalGrants(agentDir, session).present([sessionKey, globalKey]).size).toBe(0);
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
				return "once" as const;
			},
		};
		return { ui, prompts };
	}

	it.each<[string, (dir: string) => string[], ExtensionApprovalGrant["scope"][]]>([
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
		// A call naming just a directory gets only the directory answer.
		["only that directory", (dir: string) => [approvalDirectoryKey(dir)], ["folder"]],
	])("offers grant scopes for %s that cover every target", async (_, targets, scopes) => {
		const dir = path.join(freshAgentDir(), "work");
		fs.mkdirSync(dir);
		const tool: AgentTool = { ...pathTool("read", "read", dir), approvalCacheTargets: () => targets(dir) };
		const { ui, prompts } = recordingUi();
		await requestApproval(ui, tool, {}, { grants: true, broker: null });
		expect(prompts[0]!.grants?.map(grant => grant.scope)).toEqual(scopes);
	});

	it("offers the folder and the file, and names and lists the folder a grant would cover", async () => {
		const agentDir = freshAgentDir();
		const desktop = path.join(agentDir, "Desktop");
		fs.mkdirSync(path.join(desktop, "TestFolder"), { recursive: true });
		fs.writeFileSync(path.join(desktop, "notes.txt"), "x");
		fs.writeFileSync(path.join(desktop, "alpha.txt"), "x");
		const { ui, prompts } = recordingUi();
		await requestApproval(
			ui,
			pathTool("read", "read", desktop),
			{ path: "notes.txt" },
			{ grants: true, broker: null },
		);
		const label = shortenPath(approvalDirectoryKey(desktop).replace(/[\\/]+$/, ""));
		expect(prompts[0]!.grants).toEqual([
			{ scope: "folder", label: `Approve Directory: ${label}`, alwaysLabel: `Always Approve Directory: ${label}` },
			{ scope: "target", label: "Approve File", alwaysLabel: "Always Approve File" },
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
		await requestApproval(
			ui,
			pathTool("write", "write", huge),
			{ path: "entry-000.txt" },
			{ grants: true, broker: null },
		);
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
		expect(listedNames).toEqual([...new Set(listedNames)].sort());
		for (const [i, name] of listedNames.entries()) {
			expect(names.indexOf(name)).toBeGreaterThanOrEqual(i);
			expect(names.indexOf(name)).toBeLessThanOrEqual(i + 5);
		}
	});

	it("names the pattern and the searched folder for a grep, whose tree target has no folder answer", async () => {
		const cwd = path.join(freshAgentDir(), "work");
		fs.mkdirSync(path.join(cwd, "src"), { recursive: true });
		const grep = new GrepTool(toolSession(cwd));
		const { ui, prompts } = recordingUi();
		for (const args of [{ pattern: "secret", path: "src" }, { pattern: "token" }]) {
			const { reason } = resolveApproval(grep, args, "always-ask-cached");
			await requestApproval(ui, grep, args, { reason, grants: true, broker: null });
		}
		expect(prompts.map(prompt => prompt.compact)).toEqual([
			"Allow tool: grep\nReason: target not yet approved\nPattern: secret · Path: src",
			`Allow tool: grep\nReason: target not yet approved\nPattern: token · Path: ${shortenPath(cwd)}`,
		]);
	});

	it("shows the arguments of a tool without its own approval details, collapsed onto the compact row", async () => {
		const { ui, prompts } = recordingUi();
		const tool = { ...pathTool("probe", "write", freshAgentDir()), formatApprovalDetails: undefined };
		await requestApproval(ui, tool, { repo: "acme/app" }, { broker: null });
		await requestApproval(ui, tool, { body: "x".repeat(300) }, { broker: null });
		expect(prompts[0]!.full).toBe('Allow tool: probe\nArguments:\n{\n  "repo": "acme/app"\n}');
		expect(prompts[0]!.compact).toBe('Allow tool: probe\nArguments: { "repo": "acme/app" }');
		// A long payload keeps its opening values and marks the cut.
		expect(prompts[1]!.compact).toMatch(/^Allow tool: probe\nArguments: \{ "body": "x{140,} …$/);
	});

	it("names the query of a web_search", async () => {
		const { ui, prompts } = recordingUi();
		const search = new WebSearchTool({ cwd: freshAgentDir() } as ToolSession);
		await requestApproval(ui, search, { query: "bun 1.4 release notes" }, { broker: null });
		expect(prompts[0]!.compact).toBe("Allow tool: web_search\nQuery: bun 1.4 release notes");
	});

	it("keeps plain Approve/Deny without grants, and denies a grant the prompt never offered", async () => {
		const agentDir = freshAgentDir();
		const write = pathTool("write", "write", agentDir);
		const options: string[][] = [];
		const select = { select: async (_title: string, choices: string[]) => (options.push(choices), choices[0]) };
		expect((await requestApproval(select, write, { path: "a.txt" }, { broker: null })).answer).toBe("once");
		expect(options[0]).toEqual(["Approve", "Deny"]);

		const { answer } = await requestApproval(
			{ select: async () => undefined, approve: async () => ({ grant: "folder", always: true }) as const },
			write,
			{ path: "a.txt" },
			{ broker: null },
		);
		expect(answer).toBe("deny");
	});

	it("maps select labels back to grants for hosts without a dialog", async () => {
		const agentDir = freshAgentDir();
		const write = pathTool("write", "write", agentDir);
		const pick = (label: string) => ({
			select: async (_title: string, choices: string[]) => choices.find(c => c.startsWith(label)),
		});
		const pickAnswer = async (label: string) =>
			(await requestApproval(pick(label), write, { path: "a.txt" }, { grants: true, broker: null })).answer;
		expect(await pickAnswer("Always Approve File")).toEqual({ grant: "target", always: true });
		expect(await pickAnswer("Approve Directory")).toEqual({ grant: "folder", always: false });
		expect(await pickAnswer("Approve Once")).toBe("once");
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

	function context(sessionManager: SessionManager, settings: Record<string, unknown> = {}): AgentToolContext {
		return {
			sessionManager,
			modelRegistry,
			model: undefined,
			isIdle: () => true,
			hasQueuedMessages: () => false,
			abort: () => {},
			settings: Settings.isolated({ "tools.approvalMode": "always-ask-cached", ...settings }),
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

	it("lists a folder on the share the session runs on, and looks no other host up while the guard is on, on Windows", async () => {
		const share = path.join(agentDir, "share");
		fs.mkdirSync(share);
		fs.writeFileSync(path.join(share, "a.ts"), "x");
		const session = SessionManager.inMemory(agentDir);
		vi.spyOn(session, "getCwd").mockReturnValue("//srv/team/proj");
		const looked: string[] = [];
		/** Where a lookup of `file` lands: the share's `src` folder is `share` here. */
		const onDisk = (file: fs.PathLike): fs.PathLike => {
			if (!/^[\\/]{2}/.test(String(file))) return file;
			looked.push(String(file));
			return String(file).replace(/^\/\/srv\/team\/proj\/src/, share);
		};
		const { statSync } = fs;
		const { opendir } = fs.promises;
		const spies = [
			vi
				.spyOn(fs, "statSync")
				.mockImplementation(((file: fs.PathLike, options?: fs.StatSyncOptions) =>
					statSync(onDisk(file), options)) as typeof fs.statSync),
			vi.spyOn(fs.promises, "opendir").mockImplementation((file, options) => opendir(String(onDisk(file)), options)),
		];
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		try {
			const promptFor = async (target: string) => {
				const select = picking("Approve Once");
				const tool: AgentTool = { ...pathTool("write", "write", agentDir), approvalCacheTargets: () => [target] };
				await new ExtensionToolWrapper(tool, runnerWith(session, select)).execute(
					"call",
					{ path: target },
					undefined,
					undefined,
					context(session, { "tools.guard.enabled": true }),
				);
				return select.mock.calls[0]!;
			};
			const [own, ownChoices] = await promptFor("//srv/team/proj/src/a.ts");
			expect(own).toContain("1 entry (0 folders, 1 file)\n  - a.ts");
			expect(ownChoices).toContain("Approve File");

			looked.length = 0;
			const [, otherChoices] = await promptFor("//other/team/a.ts");
			expect(otherChoices).toContain("Approve");
			expect(otherChoices).not.toContain("Approve File");
			expect(looked).toEqual([]);
		} finally {
			Object.defineProperty(process, "platform", platform);
			for (const spy of spies) spy.mockRestore();
		}
	});

	/**
	 * Runs `run` as on Windows against a share's root folder holding `a.ts`, `b.ts` and `sub/c.ts`, with a folder grant
	 * recorded for a write to its `a.ts`.
	 */
	function onShare(
		guard: boolean,
		run: (on: {
			share: string;
			tools: { reader: AgentTool; writer: AgentTool };
			spellings: (target: string) => string[];
			policy: (tool: AgentTool, target: string) => string;
			restricted: (tool: AgentTool, folder: string, target: string) => boolean;
		}) => void,
	): void {
		// A host to the simulated Windows, a local folder on disk, so main's lookups find it.
		const share = `//tmp/pi-unc-${process.pid}-${guard}`;
		fs.mkdirSync(path.join(share, "sub"), { recursive: true });
		for (const file of ["a.ts", "b.ts", "sub/c.ts"]) fs.writeFileSync(path.join(share, file), "x");
		const session = toolSession(agentDir, { settings: Settings.isolated({ "tools.guard.enabled": guard }) });
		const reader = new ReadTool(session) as AgentTool;
		const writer = new WriteTool(session) as AgentTool;
		const grants = getApprovalGrants(agentDir, "conversation");
		const { isAbsolute, dirname, resolve } = path;
		const spies = [
			vi.spyOn(path, "isAbsolute").mockImplementation(file => file.startsWith("\\\\") || isAbsolute(file)),
			vi
				.spyOn(path, "dirname")
				.mockImplementation(file => (file.startsWith("\\\\") ? path.win32.dirname(file) : dirname(file))),
			// Windows keeps the host; with lookups allowed, the folder on disk must stay reachable.
			vi.spyOn(path, "resolve").mockImplementation((...parts) => {
				const last = parts.at(-1) ?? "";
				return guard && /^[\\/]{2}/.test(last) ? path.win32.resolve(last) : resolve(...parts);
			}),
		];
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		try {
			const policy = (tool: AgentTool, target: string) =>
				cached(tool, { path: target, content: "x" }, grants).policy;
			// Without a lookup only the guard's own spelling rules apply, so both slashes are tried there.
			const spellings = (target: string) => (guard ? [target, target.replaceAll("/", "\\")] : [target]);
			recordApprovalGrant(writer, { path: `${share}/a.ts`, content: "x" }, grants, "write", {
				grant: "folder",
				always: false,
			});
			const restricted = (tool: AgentTool, folder: string, target: string) =>
				restrictedFolderReason(
					tool,
					{ path: target, content: "x" },
					approvalRestrictions(
						Settings.isolated({ "tools.guard.enabled": guard, "tools.restrictedFolders": [folder] }),
						agentDir,
					),
				) !== undefined;
			run({ share, tools: { reader, writer }, spellings, policy, restricted });
		} finally {
			Object.defineProperty(process, "platform", platform);
			for (const spy of spies) spy.mockRestore();
			fs.rmSync(share, { recursive: true, force: true });
		}
	}

	it.each([false, true])("covers UNC reads by a folder's write grant only when it may look, guard on: %p", guard => {
		onShare(guard, ({ share, tools: { reader, writer }, spellings, policy, restricted }) => {
			for (const file of spellings(`${share}/b.ts`)) {
				expect(policy(writer, file)).toBe("allow");
				expect(policy(reader, file)).toBe(guard ? "prompt" : "allow");
			}
			// The grant never reaches below its folder, whatever a subfolder is called.
			for (const below of ["sub", "sub/", "sub/c.ts"]) {
				for (const target of spellings(`${share}/${below}`)) expect(policy(reader, target)).toBe("prompt");
			}
			for (const target of spellings(`${share}/sub/c.ts`)) expect(policy(writer, target)).toBe("prompt");

			for (const inside of ["sub", "sub/", "sub/c.ts"]) {
				for (const target of spellings(`${share}/${inside}`)) {
					expect(restricted(reader, `${share}/sub`, target)).toBe(true);
				}
			}
			// Unresolved, a path beside the folder could be a link into it.
			for (const target of spellings(`${share}/b.ts`)) {
				expect(restricted(reader, `${share}/sub`, target)).toBe(guard);
			}
		});
	});

	it.each([false, true])("treats a share's root as a folder of its own, guard on: %p", guard => {
		onShare(guard, ({ share, tools, spellings, policy, restricted }) => {
			const { reader, writer } = tools;
			// The grant is on the root: it covers writes directly in it and listing it, however the root is spelled.
			for (const file of spellings(`${share}/b.ts`)) expect(policy(writer, file)).toBe("allow");
			for (const root of [share, `${share}/`]) {
				for (const target of spellings(root)) expect(policy(reader, target)).toBe("allow");
			}
			// Another share of that host whose name begins the same is another folder.
			for (const target of spellings(`${share}-2/b.ts`)) {
				expect(policy(reader, target)).toBe("prompt");
				expect(policy(writer, target)).toBe("prompt");
			}
			for (const tool of [reader, writer]) {
				for (const inside of ["", "/", "/b.ts", "/sub/c.ts"]) {
					for (const target of spellings(share + inside)) expect(restricted(tool, share, target)).toBe(true);
				}
				for (const target of spellings(`${share}-2/b.ts`)) {
					expect(restricted(tool, share, target)).toBe(guard);
				}
			}
		});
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
