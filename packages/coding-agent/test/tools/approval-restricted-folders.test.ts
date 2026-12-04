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
	type ApprovalRestrictions,
	resolveApproval,
	sessionApprovalScope,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import {
	approvalDirectoryKey,
	approvalGrantKey,
	getApprovalGrants,
} from "@oh-my-pi/pi-coding-agent/tools/approval-cache";
import { approvalTargetKey, approvalTreeSearchKey } from "@oh-my-pi/pi-coding-agent/tools/approval-targets";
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
let restricted: string;

beforeEach(() => {
	temp = TempDir.createSync("@omp-restricted-folders-");
	cwd = temp.path();
	restricted = path.join(cwd, "restricted");
	fs.mkdirSync(path.join(restricted, "nested"), { recursive: true });
	fs.mkdirSync(path.join(cwd, "plain"));
	fs.writeFileSync(path.join(restricted, "secret.txt"), "secret\n");
});
afterEach(() => temp.removeSync());

const restrictions = (): ApprovalRestrictions => ({ restrictedFolders: [restricted], cwd });
const yolo = (tool: AgentTool, args: object, r: ApprovalRestrictions = restrictions()) =>
	resolveApproval(tool, args, "yolo", {}, undefined, r);
const secret = { path: "restricted/secret.txt" };

describe("restricted folder resolution", () => {
	it("prompts for a restricted target even in yolo, with a per-call reason", () => {
		const read = pathTool("read", "read");
		const resolved = yolo(read, secret);
		expect(resolved).toMatchObject({ policy: "prompt", source: "restriction", override: true });
		expect(resolved.reason).toStartWith("Restricted folder: ");
		// Neither a session approval nor a remembered grant can be offered for it.
		expect(sessionApprovalScope(resolved, "read")).toBeUndefined();
		// The folder itself is restricted, not only what it holds.
		expect(yolo(read, { path: "restricted" }).policy).toBe("prompt");
	});

	it("is not silenced by remembered grants or a user allow policy, but keeps deny denied", () => {
		const read = pathTool("read", "read");
		const grants = getApprovalGrants(path.join(cwd, "agent"), "s1");
		grants.record(approvalGrantKey("read", approvalTargetKey(cwd, secret.path)!), "read", "session");
		grants.record(approvalGrantKey("exec", approvalDirectoryKey(restricted)), "read", "session");
		// Without the restriction the grants allow the call; with it they do not.
		expect(resolveApproval(read, secret, "always-ask-cached", {}, grants).policy).toBe("allow");
		expect(resolveApproval(read, secret, "always-ask-cached", {}, grants, restrictions()).policy).toBe("prompt");
		expect(resolveApproval(read, secret, "yolo", { read: "allow" }, undefined, restrictions()).policy).toBe("prompt");
		expect(resolveApproval(read, secret, "yolo", { read: "deny" }, undefined, restrictions())).toMatchObject({
			policy: "deny",
			source: "user",
		});
	});

	it("never restricts a sibling that only shares the folder's name prefix", () => {
		const read = pathTool("read", "read");
		fs.mkdirSync(path.join(cwd, "restricted-other"));
		expect(yolo(read, { path: "restricted-other/file.txt" }).policy).toBe("allow");
		expect(yolo(read, { path: "plain/open.txt" }).policy).toBe("allow");
	});

	it("matches a tool that names no path by its working directory or its cwd argument", () => {
		const inside = { restrictedFolders: [restricted], cwd: path.join(restricted, "nested") };
		expect(yolo(bash, {}, inside)).toMatchObject({ policy: "prompt", source: "restriction" });
		expect(yolo(bash, {}).policy).toBe("allow");
		// A command run from outside, pointed into the folder by its own `cwd`, asks too.
		expect(yolo(bash, { cwd: "restricted" }).policy).toBe("prompt");
	});

	it("prompts for a recursive search rooted above a restricted folder, not a one-level listing", () => {
		const search = (key: string): AgentTool => ({
			...bash,
			name: "grep",
			approval: "read",
			approvalCacheTargets: () => [key],
		});
		expect(yolo(search(approvalTreeSearchKey(approvalDirectoryKey(cwd))), {}).policy).toBe("prompt");
		expect(yolo(search(approvalDirectoryKey(cwd)), {}).policy).toBe("allow");
	});

	it("names a folder through ~, a symlink, or (on Windows) different case", () => {
		const read = pathTool("read", "read");
		const home = path.join(os.homedir(), ".omp-restricted-probe", "file.txt");
		const probe: AgentTool = { ...read, approvalCacheTargets: () => [approvalTargetKey(cwd, home)!] };
		expect(yolo(probe, {}, { restrictedFolders: ["~/.omp-restricted-probe"], cwd }).policy).toBe("prompt");

		if (process.platform === "win32") {
			expect(yolo(read, secret, { restrictedFolders: [restricted.toUpperCase()], cwd }).policy).toBe("prompt");
		}

		try {
			fs.symlinkSync(restricted, path.join(cwd, "link"), "junction");
		} catch {
			return; // Symlinks unavailable on this host.
		}
		expect(yolo(read, { path: "link/secret.txt" }).policy).toBe("prompt");
	});

	it("prompts for a dangling symlink whose target a write would create inside the folder", () => {
		const read = pathTool("read", "read");
		const out = path.join(cwd, "out");
		try {
			// `restricted/new.txt` does not exist. `realpath` stops at the link, but the write follows it.
			fs.symlinkSync(path.join(restricted, "new.txt"), out);
		} catch {
			return; // Symlinks unavailable on this host.
		}
		const key = approvalTargetKey(cwd, out)!;
		expect(key.startsWith(approvalDirectoryKey(restricted))).toBe(true);
		expect(key).not.toBe(path.resolve(out));
		// A plain not-yet-existing file (no symlink) is keyed the same way, under its real parent.
		expect(approvalTargetKey(cwd, path.join(restricted, "new.txt"))).toBe(key);
		expect(yolo(read, { path: out }).policy).toBe("prompt");
		expect(yolo(read, { path: "out" }).reason).toStartWith("Restricted folder: ");
		// The sibling outside the folder is still not restricted.
		expect(yolo(read, { path: path.join(cwd, "plain", "new.txt") }).policy).toBe("allow");
	});

	it("does not treat a symlink cycle as a path outside the restricted folder", () => {
		const read = pathTool("read", "read");
		const a = path.join(cwd, "cycle-a");
		const b = path.join(cwd, "cycle-b");
		try {
			fs.symlinkSync("cycle-b", a);
			fs.symlinkSync("cycle-a", b);
		} catch {
			return;
		}
		const key = approvalTargetKey(cwd, a)!;
		expect(key).not.toBe(path.resolve(a));
		expect(key).not.toBe(path.resolve(b));
		// No physical destination, so it matches no folder — including the restricted one — and the
		// key is not one a grant for the link's own path could have recorded.
		expect(key.startsWith(approvalDirectoryKey(restricted))).toBe(false);
		expect(key.startsWith(approvalDirectoryKey(cwd))).toBe(false);
		// A cycle has no physical destination, so it cannot be judged as outside the folder. Yolo prompts
		// rather than allowing it.
		expect(yolo(read, { path: a }).policy).toBe("prompt");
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
