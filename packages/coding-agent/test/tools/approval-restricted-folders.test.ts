/**
 * `tools.restrictedFolders` — folders where every action needs an explicit approval, whatever the
 * approval mode, a remembered grant, or a session approval.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, ToolTier } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	approvalDirectoryKey,
	approvalTargetKey,
	approvalTreeSearchKey,
	buildToolPermissionRequest,
	permissionService,
} from "../../src/permissions";
import { getAgentDir, isRecord, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const executed = async () => ({ content: [{ type: "text" as const, text: "executed" }] });

/** Tool whose targets come from `args.path`, like read/write/edit. */
function pathTool(name: string, tier: ToolTier): AgentTool {
	return {
		name,
		label: name,
		description: `${name} test tool`,
		parameters: {} as never,
		approval: tier,
		approvalCacheTargets: (args: unknown) =>
			isRecord(args) && typeof args.path === "string" ? [approvalTargetKey(cwd, args.path)!] : undefined,
		execute: executed,
	};
}

/** Exec tool that names no path, like bash: matched by the directory it runs in. */
const bash: AgentTool = {
	name: "bash",
	label: "Bash",
	description: "command tool",
	parameters: {} as never,
	approval: "exec",
	execute: executed,
};

let temp: TempDir;
let cwd: string;
let agentDir: string;
let restricted: string;

beforeEach(() => {
	temp = TempDir.createSync("omp-restricted-folders-");
	cwd = temp.path();
	agentDir = path.join(cwd, "agent");
	restricted = path.join(cwd, "restricted");
	fs.mkdirSync(path.join(restricted, "nested"), { recursive: true });
	fs.mkdirSync(path.join(cwd, "plain"));
	fs.writeFileSync(path.join(restricted, "secret.txt"), "secret\n");
});
afterEach(() => temp.removeSync());

interface RestrictedEvalOptions {
	mode?: "yolo" | "always-ask-cached";
	restrictedFolders?: string[];
	evalCwd?: string;
	toolsApproval?: Record<string, string>;
	sessionId?: string;
}

function evaluate(tool: AgentTool, args: object, opts: RestrictedEvalOptions = {}) {
	const evalCwd = opts.evalCwd ?? cwd;
	const settings = Settings.isolated({
		"tools.approvalMode": opts.mode ?? "yolo",
		...(opts.restrictedFolders !== undefined ? { "tools.restrictedFolders": opts.restrictedFolders } : {}),
		...(opts.toolsApproval ? { "tools.approval": opts.toolsApproval } : {}),
	});
	const req = buildToolPermissionRequest({
		sessionId: opts.sessionId ?? "restricted-test",
		tool,
		args,
		cwd: evalCwd,
	});
	return permissionService.evaluateSync(req, { settings, cwd: evalCwd, agentDir });
}

const yolo = (
	tool: AgentTool,
	args: object,
	r: { restrictedFolders: string[]; cwd: string } = { restrictedFolders: [restricted], cwd },
) => evaluate(tool, args, { mode: "yolo", restrictedFolders: r.restrictedFolders, evalCwd: r.cwd });
const secret = { path: "restricted/secret.txt" };

describe("restricted folder resolution", () => {
	it("prompts for a restricted target even in yolo, with a per-call reason", () => {
		const read = pathTool("read", "read");
		const resolved = yolo(read, secret);
		expect(resolved).toMatchObject({ action: "prompt", source: "restriction", override: true });
		expect(resolved.reason).toStartWith("Restricted folder: ");
		// Neither a session approval nor a remembered grant can be offered for it.
		expect(resolved.prompt?.cacheable).toBe(false);
		expect(resolved.prompt?.options ?? []).toEqual([]);
		// The folder itself is restricted, not only what it holds.
		expect(yolo(read, { path: "restricted" }).action).toBe("prompt");
	});

	it("is not silenced by remembered grants or a user allow policy, but keeps deny denied", () => {
		const read = pathTool("read", "read");
		const secretKey = approvalTargetKey(cwd, secret.path)!;
		permissionService.recordGrants(
			"s1",
			[
				{
					scope: "session",
					key: `read\0${secretKey}`,
					fact: { kind: "path_tier", tier: "read", target: secretKey },
				},
				{
					scope: "session",
					key: `exec\0${approvalDirectoryKey(restricted)}`,
					fact: { kind: "path_tier", tier: "exec", target: approvalDirectoryKey(restricted) },
				},
			],
			undefined,
			agentDir,
		);
		// Without the restriction the grants allow the call; with it they do not.
		expect(evaluate(read, secret, { mode: "always-ask-cached", sessionId: "s1" }).action).toBe("approve");
		expect(
			evaluate(read, secret, { mode: "always-ask-cached", restrictedFolders: [restricted], sessionId: "s1" }).action,
		).toBe("prompt");
		expect(
			evaluate(read, secret, { mode: "yolo", toolsApproval: { read: "allow" }, restrictedFolders: [restricted] })
				.action,
		).toBe("prompt");
		expect(
			evaluate(read, secret, { mode: "yolo", toolsApproval: { read: "deny" }, restrictedFolders: [restricted] }),
		).toMatchObject({
			action: "deny",
			source: "user",
		});
	});

	it("never restricts a sibling that only shares the folder's name prefix", () => {
		const read = pathTool("read", "read");
		fs.mkdirSync(path.join(cwd, "restricted-other"));
		expect(yolo(read, { path: "restricted-other/file.txt" }).action).toBe("approve");
		expect(yolo(read, { path: "plain/open.txt" }).action).toBe("approve");
	});

	it("matches a tool that names no path by its working directory or its cwd argument", () => {
		const inside = { restrictedFolders: [restricted], cwd: path.join(restricted, "nested") };
		expect(yolo(bash, {}, inside)).toMatchObject({ action: "prompt", source: "restriction" });
		expect(yolo(bash, {}).action).toBe("approve");
		// A command run from outside, pointed into the folder by its own `cwd`, asks too.
		expect(yolo(bash, { cwd: "restricted" }).action).toBe("prompt");
	});

	it("prompts for a recursive search rooted above a restricted folder, not a one-level listing", () => {
		const search = (key: string): AgentTool => ({
			...bash,
			name: "grep",
			approval: "read",
			approvalCacheTargets: () => [key],
		});
		expect(yolo(search(approvalTreeSearchKey(approvalDirectoryKey(cwd))), {}).action).toBe("prompt");
		expect(yolo(search(approvalDirectoryKey(cwd)), {}).action).toBe("approve");
	});

	it("names a folder through ~, a symlink, or (on Windows) different case", () => {
		const read = pathTool("read", "read");
		const home = path.join(os.homedir(), ".omp-restricted-probe", "file.txt");
		const probe: AgentTool = { ...read, approvalCacheTargets: () => [approvalTargetKey(cwd, home)!] };
		expect(yolo(probe, {}, { restrictedFolders: ["~/.omp-restricted-probe"], cwd }).action).toBe("prompt");

		if (process.platform === "win32") {
			expect(yolo(read, secret, { restrictedFolders: [restricted.toUpperCase()], cwd }).action).toBe("prompt");
		}

		try {
			fs.symlinkSync(restricted, path.join(cwd, "link"), "junction");
		} catch {
			return; // Symlinks unavailable on this host.
		}
		expect(yolo(read, { path: "link/secret.txt" }).action).toBe("prompt");
	});
});

describe("restricted folder wrapper gate", () => {
	let originalAgentDir: string;
	beforeEach(() => {
		originalAgentDir = getAgentDir();
		setAgentDir(path.join(cwd, "agent"));
	});
	afterEach(() => setAgentDir(originalAgentDir));

	it("asks with only Approve/Deny on every call in yolo mode", async () => {
		const authStorage = await AuthStorage.create(path.join(cwd, "testauth.db"));
		try {
			const modelRegistry = new ModelRegistry(authStorage);
			const session = SessionManager.inMemory(cwd);
			const select = vi.fn(async () => "Approve");
			const runner = new ExtensionRunner([], new ExtensionRuntime(), getAgentDir(), session, modelRegistry);
			runner.initialize(
				{} as Parameters<ExtensionRunner["initialize"]>[0],
				{} as Parameters<ExtensionRunner["initialize"]>[1],
				undefined,
				{ select } as unknown as ExtensionUIContext,
			);
			const wrapper = new ExtensionToolWrapper(pathTool("read", "read"), runner);
			const context = {
				sessionManager: session,
				modelRegistry,
				settings: Settings.isolated({ "tools.approvalMode": "yolo", "tools.restrictedFolders": [restricted] }),
			} as unknown as AgentToolContext;

			for (const [id, p] of [
				["r1", secret.path],
				["r2", secret.path],
				["r3", "plain/open.txt"],
			]) {
				await wrapper.execute(id, { path: p }, undefined, undefined, context);
			}

			expect(select).toHaveBeenCalledTimes(2);
			const [title, options] = select.mock.calls[0]! as unknown as [string, string[]];
			expect(title).toContain("Reason: Restricted folder: ");
			expect(options).toEqual(["Approve", "Deny"]);
		} finally {
			authStorage.close();
		}
	});
});
