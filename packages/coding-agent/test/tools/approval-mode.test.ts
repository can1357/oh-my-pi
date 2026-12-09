import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { resultText } from "../helpers/Ucodingagen5";

const BASE_SETTINGS = {
	"async.enabled": false,
	"bash.autoBackground.enabled": false,
	"bashInterceptor.enabled": false,
	"bash.patterns": [{ match: "rm -rf *", approval: "deny" }],
} as const;

function emptyWorkspaceTree(cwd: string) {
	return { rootPath: cwd, rendered: ".\n", truncated: false, totalLines: 1, agentsMdFiles: [] };
}

describe("tools.approvalMode setting", () => {
	let tempDir: string;
	let session: AgentSession;
	let authStorage: AuthStorage;

	beforeAll(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-approval-mode-${Snowflake.next()}-`));
		const cwd = path.join(tempDir, "cwd");
		fs.mkdirSync(cwd, { recursive: true });
		const sessionManager = SessionManager.create(cwd, path.join(tempDir, "sessions"));
		authStorage = await AuthStorage.create(":memory:");
		const created = await createAgentSession({
			cwd,
			agentDir: tempDir,
			authStorage,
			sessionManager,
			settings: Settings.isolated(BASE_SETTINGS),
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: emptyWorkspaceTree(cwd),
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["bash"],
		});
		session = created.session;
	});

	afterAll(async () => {
		await session.dispose();
		authStorage.close();
		// The session opened `<agentDir>/agent.db` and `models.db`; Windows cannot delete open databases.
		AgentStorage.close();
		closeModelCache();
		removeSyncWithRetries(tempDir);
	});

	function run(command: string, settings?: Record<string, unknown> | null, override: object = {}) {
		const bash = session.getToolByName("bash");
		if (!bash) throw new Error("Expected bash tool");
		const args = { command };
		if (settings === undefined) return bash.execute("approval", args);
		const context =
			settings === null ? override : { settings: Settings.isolated({ ...BASE_SETTINGS, ...settings }), ...override };
		return bash.execute("approval", args, undefined, undefined, context as AgentToolContext);
	}

	const command = "echo allowed";
	const critical = "rm -f ./absent.txt";
	const denied = "rm -rf absent-dir";
	const ask = { "tools.approvalMode": "always-ask" };
	const write = { "tools.approvalMode": "write" };
	const allow = { "tools.approval": { bash: "allow" } };
	const prompt = { "tools.approval": { bash: "prompt" } };
	const deny = { "tools.approval": { bash: "deny" } };
	const auto = { autoApprove: true };
	const acp = (command: string) => ({ acpApprovedArgs: { command } });

	it.each([
		{ label: "yolo by default", settings: {} },
		{ label: "omitted context inherits session settings" },
		{ label: "explicit allow overrides always-ask", settings: { ...ask, ...allow } },
		{ label: "--auto-approve overrides always-ask", settings: ask, override: auto },
		{ label: "ACP approval satisfies an explicit prompt", settings: { ...ask, ...prompt }, override: acp(command) },
	])("executes a normal command when $label", async ({ settings, override }) => {
		expect(resultText(await run(command, settings, override))).toContain("allowed");
	});

	it.each([
		{ label: "yolo with bash allowed", settings: allow },
		{ label: "--auto-approve", settings: ask, override: auto },
		{ label: "ACP approval", settings: ask, override: acp(critical) },
	])("executes a critical-pattern command with $label", async ({ settings, override }) => {
		expect(resultText(await run(critical, settings, override))).toContain("(no output, exit code 0)");
	});

	it.each([
		["empty context", null],
		["always-ask", ask],
		["write mode", write],
		["explicit prompt in yolo", prompt],
	])("fails closed without a UI in %s", async (_, settings) => {
		await expect(run(command, settings)).rejects.toThrow(/requires approval but no interactive UI available/);
	});

	it("keeps explicit denies and attributes pattern denies to tool policy, even with ACP approval", async () => {
		await expect(run(command, { ...ask, ...deny })).rejects.toThrow(/blocked by user policy/);
		await expect(run(denied, allow)).rejects.toThrow(
			'Tool "bash" is blocked by tool policy.\nReason: Blocked by bash pattern: rm -rf *',
		);
		await expect(run(denied, ask, acp(denied))).rejects.toThrow(/blocked by tool policy/);
	});

	it("ACP approval still requires provider safety checks", async () => {
		await expect(
			run(command, ask, {
				...acp(command),
				toolCall: {
					batchId: "safety-batch",
					index: 0,
					total: 1,
					toolCalls: [],
					providerMetadata: {
						type: "computer",
						providerItemId: "computer-call",
						actions: [],
						pendingSafetyChecks: [{ id: "safety-check" }],
					},
				},
			}),
		).rejects.toThrow(/pending provider safety checks but no interactive UI/);
	});
});

describe("an execute-time context without settings", () => {
	it("never inherits the session's tools.approval allow for an exec tool without a UI", async () => {
		let executed = false;
		const tool = {
			name: "probe",
			label: "probe",
			description: "Exec-tier probe",
			parameters: {},
			approval: "exec",
			async execute() {
				executed = true;
				return { content: [{ type: "text" as const, text: "ran" }] };
			},
		} as unknown as AgentTool;
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => false,
			sessionSettings: Settings.isolated({ "tools.approval": { probe: "allow" } }),
			sessionId: "context-without-settings",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		await expect(
			new ExtensionToolWrapper(tool, runner).execute("probe-call", {}, undefined, undefined, {} as AgentToolContext),
		).rejects.toThrow(/requires approval but no interactive UI available/);
		expect(executed).toBe(false);
	});
});
