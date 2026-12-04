import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgBashEnabled } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgGithubEnabled, cfgFindEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

// Tool-gating settings (`find.enabled`, `*.enabled`, ...) must reconcile a live
// session's tools and prompt instead of waiting for the next session.
describe("settings-gated tools in a live session", () => {
	const registryDir = path.join(os.tmpdir(), `pi-settings-gated-tools-${Snowflake.next()}`);
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		fs.mkdirSync(registryDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(registryDir, "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(registryDir, "models.yml"));
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose().catch(() => {});
	});

	afterAll(() => {
		authStorage.close();
		if (fs.existsSync(registryDir)) removeSyncWithRetries(registryDir);
	});

	async function startSession(settings: Settings, toolNames?: string[]): Promise<AgentSession> {
		const { session } = await createAgentSession({
			cwd: registryDir,
			agentDir: registryDir,
			modelRegistry,
			sessionManager: SessionManager.inMemory(),
			settings,
			model: getBundledModel("openai", "gpt-4o-mini"),
			disableExtensionDiscovery: true,
			enableMCP: false,
			enableLsp: false,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			workspaceTree: { rootPath: registryDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			toolNames,
		});
		sessions.push(session);
		return session;
	}

	/** Lets the coalesced watch fire, then waits for the reconcile it queued on the registry lock. */
	async function settle(session: AgentSession): Promise<void> {
		await Promise.resolve();
		await session.runToolRegistryMutation(async () => {});
	}

	/** Tool names on the system prompt's `# Tool Inventory` line. */
	function promptToolNames(session: AgentSession): string[] {
		const prompt = session.systemPrompt.join("\n");
		return (
			prompt
				.split("\n# Tool Inventory\n")[1]
				?.split("\n")
				.find(line => line.trim() !== "")
				?.split(", ") ?? []
		);
	}

	it("removes and restores find in the request tools and system prompt", async () => {
		// Set through the setter, not `isolated` overrides: an override outranks later `set` calls, so the live toggle would never apply.
		const settings = Settings.isolated({});
		cfgFindEnabled.set(settings, "on");
		const session = await startSession(settings);
		expect(session.getActiveToolNames()).toContain("find");
		expect(promptToolNames(session)).toContain("find");

		cfgFindEnabled.set(settings, "off");
		await settle(session);
		expect(session.getActiveToolNames()).not.toContain("find");
		expect(session.getToolByName("find")).toBeUndefined();
		expect(promptToolNames(session)).not.toContain("find");
		expect(promptToolNames(session)).toContain("read");
		expect(session.getActiveToolNames()).toContain("read");
		expect(promptToolNames(session)).toContain("read");

		cfgFindEnabled.set(settings, "on");
		await settle(session);
		expect(session.getActiveToolNames()).toContain("find");
		expect(promptToolNames(session)).toContain("find");
	});

	it("edit.mode none swaps edit out and keeps bash despite bash.enabled", async () => {
		const settings = Settings.isolated({ "bash.enabled": false });
		const session = await startSession(settings);
		expect(session.getActiveToolNames()).toContain("edit");
		expect(session.getActiveToolNames()).not.toContain("bash");

		cfgEditMode.set(settings, "none");
		await settle(session);
		expect(session.getToolByName("edit")).toBeUndefined();
		expect(session.getActiveToolNames()).not.toContain("edit");
		expect(session.getActiveToolNames()).toContain("bash");

		cfgEditMode.set(settings, "replace");
		await settle(session);
		expect(session.getActiveToolNames()).toContain("edit");
		expect(session.getToolByName("bash")).toBeUndefined();
	});

	it("never widens an explicit tool list", async () => {
		const settings = Settings.isolated({ "github.enabled": false });
		cfgFindEnabled.set(settings, "off");
		const session = await startSession(settings, ["read", "bash"]);
		const before = session.getActiveToolNames();
		expect(before).not.toContain("find");

		cfgFindEnabled.set(settings, "on");
		cfgGithubEnabled.set(settings, true);
		await settle(session);
		expect(session.getActiveToolNames()).toEqual(before);
		expect(session.getToolByName("find")).toBeUndefined();

		cfgBashEnabled.set(settings, false);
		await settle(session);
		expect(session.getActiveToolNames()).not.toContain("bash");
		expect(session.getActiveToolNames()).toContain("read");
	});
});
