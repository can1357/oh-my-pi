import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake } from "@oh-my-pi/pi-utils";

// Exercises the real per-tool approval gate (ExtensionToolWrapper) for read/grep/glob/write,
// proving an `ssh://` target is exec-tier (prompts / is denied without a UI) while the
// equivalent local-path call runs. ssh:// calls are rejected at the approval gate before any
// connection, so this suite needs no live ssh.
const BASE_SETTINGS = {
	"bashInterceptor.enabled": false,
} as const;

const APPROVAL_RE = /requires approval but no interactive UI available/;

describe("ssh:// tools are exec-gated through the production approval wrapper", () => {
	let tempDir: string;
	let session: AgentSession;
	let authStorage: AuthStorage;

	beforeAll(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-ssh-approval-${Snowflake.next()}-`));
		const cwd = path.join(tempDir, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(path.join(cwd, "local.txt"), "hello-local\n");
		const sessionManager = SessionManager.create(cwd, path.join(tempDir, "sessions"));
		authStorage = await AuthStorage.create(":memory:");
		const settings = Settings.isolated(BASE_SETTINGS);
		const created = await createAgentSession({
			cwd,
			agentDir: tempDir,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
				settings,
				cacheDbPath: ":memory:",
			}),
			sessionManager,
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] },
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["read", "grep", "glob", "write"],
		});
		session = created.session;
	});

	afterAll(async () => {
		await session.dispose();
		authStorage.close();
		try {
			fs.rmSync(tempDir, { recursive: true, force: true });
		} catch {
			// best-effort cleanup; the OS reclaims the temp dir
		}
	});

	function tool(name: "read" | "grep" | "glob" | "write") {
		const found = session.getToolByName(name);
		if (!found) throw new Error(`Expected ${name} tool`);
		return found;
	}

	function ctx(approvalMode: "always-ask" | "write"): AgentToolContext {
		return {
			settings: Settings.isolated({ ...BASE_SETTINGS, "tools.approvalMode": approvalMode }),
		} as AgentToolContext;
	}

	it.each([
		["read", "always-ask", { path: "ssh://localhost/etc/hostname" }, { path: "local.txt" }, "hello-local"],
		[
			"grep",
			"always-ask",
			{ pattern: "x", path: "local.txt,ssh://localhost/etc/hosts" },
			{ pattern: "hello", path: "." },
			"hello-local",
		],
		["glob", "always-ask", { path: "ssh://localhost/etc" }, { path: "*.txt" }, "local.txt"],
		[
			"write",
			"write",
			{ path: "ssh://localhost/tmp/x", content: "x" },
			{ path: "out.txt", content: "data\n" },
			"out.txt",
		],
	] as const)(
		"%s requires approval for SSH before dispatch, but permits local paths",
		async (name, mode, remote, local, marker) => {
			const wrapped = tool(name);
			const run = (id: string, args: object) => wrapped.execute(id, args, undefined, undefined, ctx(mode));
			await expect(run("remote", remote)).rejects.toThrow(APPROVAL_RE);
			expect(JSON.stringify((await run("local", local)).content)).toContain(marker);
		},
	);
});
